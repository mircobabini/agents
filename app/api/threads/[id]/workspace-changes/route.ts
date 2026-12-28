/**
 * GET /api/threads/[id]/workspace-changes — what changed in the thread's disk
 * workspace: uncommitted git changes for a repo, else files this chat wrote.
 * Readable by anyone who can read the thread; non-admins only see artifacts/.
 *
 * `?only=projects` answers { projects }: the project folders this chat itself is
 * working in (lib/project-focus), for the Files view to follow. Only for callers
 * who can browse the workspace's files (admins, and members its sessions list);
 * everyone else gets an empty list.
 */
import { compressedJson } from "@/lib/json-response";
import { requireThreadAccess } from "@/lib/thread-auth";
import { teamReaderMayUseWorkspace } from "@/lib/chat-read-access";
import { getWorkspace } from "@/lib/workspaces";
import { listWorkspaceChanges } from "@/lib/workspace-changes";
import { chatProjectDirs } from "@/lib/project-focus";
import { isFeatureEnabled } from "@/lib/features";
import { canUseSessions } from "@/lib/sessions/guard";
import { workspaceLocalDiskBlock } from "@/lib/workspace-locality";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const auth = await requireThreadAccess(id, false, request);
  if (!auth.ok) return auth.response;
  const workspaceId = (auth.thread as { workspace_id?: string | null }).workspace_id;
  if (!workspaceId) return Response.json({ error: "Thread has no workspace" }, { status: 404 });
  // Reading someone's chat under chat.team_read doesn't open their workspace's files.
  if (auth.memberRead === "team" && !teamReaderMayUseWorkspace(workspaceId, auth.userId)) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }
  const ws = getWorkspace(workspaceId);
  if (!ws || ws.status === "archived") return Response.json({ error: "Workspace unavailable" }, { status: 409 });
  const block = workspaceLocalDiskBlock(ws);
  if (block) return Response.json({ error: block.message, code: block.code }, { status: 409 });
  if (new URL(request.url).searchParams.get("only") === "projects") {
    if (!isFeatureEnabled("workspace.project_focus")) return compressedJson(request, { projects: [] });
    const canBrowse = auth.isAdmin || (isFeatureEnabled("sessions") && canUseSessions(ws, { userId: auth.userId, isAdmin: false }));
    if (!canBrowse) return compressedJson(request, { projects: [] });
    try {
      return compressedJson(request, { projects: await chatProjectDirs(ws, id) });
    } catch {
      return compressedJson(request, { projects: [] });
    }
  }
  try {
    return compressedJson(request, await listWorkspaceChanges(ws, id, { artifactsOnly: !auth.isAdmin }));
  } catch (err) {
    // lib/workspace-changes logs the detail and throws a path-free message.
    return Response.json({ error: err instanceof Error ? err.message : "Couldn't list changes" }, { status: 500 });
  }
}
