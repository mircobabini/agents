import {
  updateThread,
  deleteThread,
  getMessagesForThread,
  threadHasMessages,
  listArtifactsForThread,
  listAttachmentsForThread,
  deleteAttachmentsForThread,
} from "@/lib/db";
import { storedMessageText } from "@/lib/message-text";
import { keepSmartTitle } from "@/lib/smart-titles";
import { requireThreadAccess } from "@/lib/thread-auth";
import { threadDirIn } from "@/lib/thread-id";
import { nonAdminMayUseWorkspace } from "@/lib/sessions/guard";
import { closeSession, getSession } from "@/lib/sessions/service";
import { compressedJson } from "@/lib/json-response";
import { isFeatureEnabled } from "@/lib/features";
import { chatOwnerName, nonAdminReadHold, privateState } from "@/lib/chat-read-access";
import { unlink, rmdir } from "fs/promises";
import { deleteRecordingArtifacts } from "@/lib/recordings";
import { UPLOADS_DIR } from "@/lib/attachments";

function hasStepStart(partsJson: string): boolean {
  try {
    const parts = JSON.parse(partsJson) as Array<{ type?: string }>;
    return parts.some((part) => part.type === "step-start");
  } catch {
    return false;
  }
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const auth = await requireThreadAccess(id, false, request);
  if (!auth.ok) return auth.response;

  const rawMessages = getMessagesForThread(id);
  const messages = rawMessages.filter((message, index) => {
    if (message.role !== "assistant" || message.usage) return true;
    const previous = rawMessages[index - 1];
    if (!previous || previous.role !== "assistant") return true;
    const previousText = storedMessageText(previous.parts);
    const currentText = storedMessageText(message.parts);
    if (!previousText || !currentText || previousText !== currentText) return true;
    return !(hasStepStart(previous.parts) || hasStepStart(message.parts));
  });
  const artifacts = listArtifactsForThread(id);
  const attachments = listAttachmentsForThread(id);
  return compressedJson(request, {
    thread: auth.thread,
    messages,
    artifacts,
    attachments,
    // Lets a reader who doesn't have this chat in their inbox open its harness transcript.
    session: (() => { const s = getSession(id); return s ? { harness: s.harness } : null; })(),
    access: {
      isOwner: auth.isOwner,
      isAdmin: auth.isAdmin,
      canWrite: auth.canWrite,
      readOnly: !auth.canWrite,
      // For the read-only label ("<name>'s chat").
      ...(auth.isOwner ? {} : { ownerName: chatOwnerName(auth.thread.user_id) }),
      // Owner and admins: why other members can't read it ("private", "admin_workspace"), or null.
      // `private` is in effect (admin chats start private); `privateDefault` when nobody chose yet.
      ...(auth.isOwner || auth.isAdmin ? { readHold: nonAdminReadHold(auth.thread), ...privateState(auth.thread) } : {}),
    },
  });
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const auth = await requireThreadAccess(id, true, request);
  if (!auth.ok) return auth.response;

  const body = await request.json();
  const hadWorkspace = Boolean((auth.thread as { workspace_id?: string | null }).workspace_id);
  const detaching = body.workspaceId === null && hadWorkspace;
  const noOpDetach = body.workspaceId === null && !hadWorkspace;
  const mayChangeWorkspace = auth.isAdmin
    || (detaching ? !threadHasMessages(id) && !getSession(id) : body.workspaceId !== undefined && !noOpDetach && nonAdminMayUseWorkspace(auth.userId, body.workspaceId));
  // Non-admins can't detach a chat from its workspace once it has messages or a session.
  if (detaching && !mayChangeWorkspace) {
    return Response.json({ error: "Only admins can detach a chat from its workspace" }, { status: 403 });
  }
  // The client's placeholder title arriving after the smart-titles pass named the chat doesn't replace it.
  const keepSmart = keepSmartTitle(body, auth.thread.title_smart);
  // Projects off: project moves are dropped so stored filing stays as it was for when they come back.
  const projectsOn = isFeatureEnabled("projects");
  const projectId = projectsOn ? body.projectId : undefined;
  const title = keepSmart ? undefined : body.title;
  const updated = updateThread(id, {
    title,
    // A rename marks the title manual; a generated title clears the mark.
    titleManual: typeof title === "string" ? body.titleManual === true : undefined,
    // Move or Keep on the wrong-project suggestion, or any manual move, answers it for good.
    projectSuggestionDismissed: projectsOn && (body.projectSuggestionDismissed === true || (projectId !== undefined && projectId !== auth.thread.project_id)) ? true : undefined,
    // Model and reasoning are admin choices; a member's chat runs on the workspace's (Auto) settings.
    model: auth.isAdmin ? body.model : undefined,
    shared: body.shared,
    starred: body.starred,
    projectId,
    skillId: body.skillId,
    voiceId: body.voiceId,
    mode: body.mode,
    reasoningLevel: auth.isAdmin ? body.reasoningLevel : undefined,
    agentId: body.agentId,
    // Workspaces are admin-only, except binding to an allowed workspace or detaching an unused chat.
    workspaceId: mayChangeWorkspace ? body.workspaceId : undefined,
  });
  if (!updated) return keepSmart || noOpDetach ? Response.json(auth.thread) : Response.json({ error: "Not found" }, { status: 404 });
  return Response.json(updated);
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const auth = await requireThreadAccess(id, true, request);
  if (!auth.ok) return auth.response;

  // A chat with a running harness session closes its pane first, so nothing keeps running untracked.
  const session = getSession(id);
  if (session && !session.closed_at && !session.pane_id) {
    return Response.json({ error: "This chat's session is still starting. Try again in a moment." }, { status: 409 });
  }
  if (session && !session.closed_at && session.pane_id) {
    try { await closeSession(id); } catch (err) {
      return Response.json({ error: `Couldn't end this chat's session: ${err instanceof Error ? err.message : "herdr failed"}` }, { status: 409 });
    }
  }

  const atts = deleteAttachmentsForThread(id);
  for (const att of atts) {
    try { await unlink(att.storage_path); } catch {}
    if (att.thumbnail_path) { try { await unlink(att.thumbnail_path); } catch {} }
    await deleteRecordingArtifacts(att);
  }
  const dir = threadDirIn(UPLOADS_DIR, id);
  if (dir) { try { await rmdir(dir); } catch {} }
  deleteThread(id);
  return Response.json({ ok: true });
}
