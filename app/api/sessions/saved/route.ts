import { getThread } from "@/lib/db";
import { requireSessionsUser, sessionErrorResponse, workspaceAccessError } from "@/lib/sessions/guard";
import { sessionSkipPermissions } from "@/lib/sessions/workspace-config";
import { listSavedSessions, openSavedSession } from "@/lib/sessions/saved";
import { ensureSessionWatcher } from "@/lib/sessions/watcher";
import { getWorkspace } from "@/lib/workspaces";

/** Saved harness sessions in a workspace's folder, newest first: ?workspaceId=&harness=&cwd=&limit= */
export async function GET(request: Request) {
  const guard = await requireSessionsUser(request);
  if (guard instanceof Response) return guard;
  const url = new URL(request.url);
  const workspaceId = url.searchParams.get("workspaceId");
  if (!workspaceId) return Response.json({ error: "workspaceId is required" }, { status: 400 });
  const workspace = getWorkspace(workspaceId);
  const denied = workspaceAccessError(workspace, guard);
  if (denied) return denied;
  const limit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
  try {
    const listed = await listSavedSessions({
      userId: guard.userId,
      isAdmin: guard.isAdmin,
      workspace,
      harness: url.searchParams.get("harness") || null,
      cwd: url.searchParams.get("cwd") || null,
      limit: Number.isFinite(limit) ? limit : 30,
    });
    if (guard.isAdmin) return Response.json(listed);
    // Members don't see folders or log paths; opening resolves the log by id.
    return Response.json({ sessions: listed.sessions.map(({ cwd: _cwd, path: _path, ...rest }) => { void _cwd; void _path; return rest; }) });
  } catch (err) {
    return sessionErrorResponse(err);
  }
}

/**
 * Open a saved session picked in the browser: { workspaceId, harness, id, path?, fromThreadId?, threadId?, skipPermissions?, clientId? }.
 * Answers with what the client should do next (see OpenResult).
 */
export async function POST(request: Request) {
  const guard = await requireSessionsUser(request);
  if (guard instanceof Response) return guard;
  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  const str = (k: string) => (typeof body[k] === "string" && (body[k] as string).trim() ? (body[k] as string).trim() : null);
  const workspaceId = str("workspaceId");
  const harness = str("harness");
  const id = str("id");
  if (!workspaceId || !harness || !id) return Response.json({ error: "workspaceId, harness, and id are required" }, { status: 400 });
  const workspace = getWorkspace(workspaceId);
  const denied = workspaceAccessError(workspace, guard);
  if (denied) return denied;
  for (const k of ["fromThreadId", "threadId"]) {
    const tid = str(k);
    if (tid && getThread(tid)?.user_id !== guard.userId) return Response.json({ error: "Not found" }, { status: 404 });
  }
  ensureSessionWatcher();
  try {
    const result = await openSavedSession({
      userId: guard.userId,
      isAdmin: guard.isAdmin,
      interactive: guard.interactive,
      workspace,
      harness,
      id,
      path: str("path"),
      fromThreadId: str("fromThreadId"),
      threadId: str("threadId"),
      skipPermissions: sessionSkipPermissions(body.skipPermissions, guard.isAdmin),
      clientId: str("clientId"),
    });
    return Response.json(result, { status: result.action === "started" ? 201 : 200 });
  } catch (err) {
    return sessionErrorResponse(err);
  }
}
