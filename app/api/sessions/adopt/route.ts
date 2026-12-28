import { requireSessionsAdmin, sessionErrorResponse } from "@/lib/sessions/guard";
import { adoptPane } from "@/lib/sessions/service";
import { ensureSessionWatcher } from "@/lib/sessions/watcher";
import { getWorkspace } from "@/lib/workspaces";

/**
 * Adopt a harness already running in a herdr pane (started from the phone or a
 * terminal) as a session chat. Body: { paneId | terminalId, workspaceId?, model?,
 * title?, move?, server? }. Without workspaceId, the caller's workspace
 * whose folder is the pane's folder (and whose herdr server is the pane's) is used.
 * `server` names the herdr server the pane runs on; it defaults to the
 * workspace's, else the default server. A key with the `sessions:adopt`
 * scope can call this and nothing else.
 */
export async function POST(request: Request) {
  const guard = await requireSessionsAdmin(request, { scope: "sessions:adopt" });
  if (guard instanceof Response) return guard;
  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  const str = (k: string) => (typeof body[k] === "string" && (body[k] as string).trim() ? (body[k] as string).trim() : null);
  const paneId = str("paneId");
  const terminalId = str("terminalId");
  if (paneId && !/^[\w:.-]{1,64}$/.test(paneId)) return Response.json({ error: "Invalid paneId" }, { status: 400 });
  if (terminalId && !/^[\w.-]{1,80}$/.test(terminalId)) return Response.json({ error: "Invalid terminalId" }, { status: 400 });
  if (!paneId && !terminalId) return Response.json({ error: "paneId or terminalId is required" }, { status: 400 });
  const server = str("server");
  if (server && !/^[\w.-]{1,40}$/.test(server)) return Response.json({ error: "Invalid server" }, { status: 400 });
  const workspaceId = str("workspaceId");
  const workspace = workspaceId ? getWorkspace(workspaceId) : null;
  if (workspaceId && !workspace) return Response.json({ error: "Workspace not found" }, { status: 404 });
  ensureSessionWatcher();
  try {
    const session = await adoptPane({
      userId: guard.userId,
      paneId,
      terminalId,
      workspace,
      model: str("model"),
      title: str("title"),
      move: body.move !== false,
      server: server ?? undefined,
    });
    return Response.json(session, { status: session.adopted ? 201 : 200 });
  } catch (err) {
    return sessionErrorResponse(err);
  }
}
