/**
 * POST /api/threads/[id]/checkpoint — /checkpoint and /end commands.
 *
 * Body: { kind: "checkpoint" | "end", note?: string }
 * Summarizes the session with a cheap model, stores it to AutoMem scoped to
 * the thread's agent. /end tags `completed` as well. Admin only (memory
 * writes are an admin capability, matching the memory tool gating).
 */
import { requireThreadAccess } from "@/lib/thread-auth";
import { upsertMessage, createId } from "@/lib/db";
import { runSessionCheckpoint } from "@/lib/session-commands";
import { getWorkspace } from "@/lib/workspaces";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const auth = await requireThreadAccess(id, true, request);
  if (!auth.ok) return auth.response;
  if (!auth.isAdmin) return Response.json({ error: "Admin required" }, { status: 403 });

  const body = (await request.json().catch(() => ({}))) as {
    kind?: string;
    note?: string;
  };
  const kind = body.kind === "end" ? "end" : "checkpoint";

  try {
    const workspace = auth.thread.workspace_id ? getWorkspace(auth.thread.workspace_id) : null;
    const { summary, memoryId } = await runSessionCheckpoint({
      threadId: id,
      kind,
      note: body.note || null,
      agentSlug: auth.thread.agent_id,
      workspaceName: workspace?.name || null,
    });

    // Drop a context message into the transcript so the session itself
    // records that a checkpoint happened (and what was stored).
    const msgId = createId();
    const label = kind === "end" ? "Session ended" : "Checkpoint";
    upsertMessage({
      id: msgId,
      threadId: id,
      role: "user",
      parts: [{
        type: "text",
        text: `[Context: ${label}${memoryId ? " — stored to memory" : " — memory store FAILED"}]\n\n${summary}`,
      }],
    });

    return Response.json({ ok: true, kind, summary, memoryId, messageId: msgId });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Checkpoint failed" },
      { status: 500 },
    );
  }
}
