/**
 * Workspace Terminal view backend.
 *
 * GET  /api/workspaces/[id]/terminal  — { mode: "pty" } (admin, default-server workspace: use the /api/pty
 *                                        WebSocket) or { mode: "pane", text } (a herdr shell pane's screen)
 * POST /api/workspaces/[id]/terminal  — { input: [key names | { text }] } typed into the pane
 *
 * Pane mode runs on the workspace's herdr server, so on a server with its own unix
 * user the shell is that user's. Non-admins get pane mode, only for workspaces
 * whose `sessions.users` lists them, and only with `sessions` on.
 */
import { getApiSession } from "@/lib/api-auth";
import { requireSessionsUser, sessionErrorResponse, workspaceAccessError } from "@/lib/sessions/guard";
import { readWorkspaceTerminal, sendWorkspaceTerminalInput, terminalMode } from "@/lib/sessions/terminal";
import type { InputItem } from "@/lib/sessions/herdr.js";
import { type DbWorkspace, getWorkspace, touchWorkspace } from "@/lib/workspaces";

async function requirePaneTerminal(request: Request, id: string): Promise<{ ws: DbWorkspace; userId: number } | Response> {
  const caller = await requireSessionsUser(request);
  if (caller instanceof Response) return caller;
  const ws = getWorkspace(id);
  const denied = workspaceAccessError(ws, caller);
  if (denied) return denied;
  if (ws!.status !== "ready") return Response.json({ error: "Workspace unavailable" }, { status: 409 });
  if (terminalMode(ws!, caller.isAdmin) !== "pane") return Response.json({ error: "This workspace uses the shell terminal", mode: "pty" }, { status: 409 });
  return { ws: ws!, userId: caller.userId };
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const ws = getWorkspace(id);
  // Admins on a default-server workspace keep the app's own shell; that needs no sessions flag.
  if (session.role === "admin" && ws && terminalMode(ws, true) === "pty") return Response.json({ mode: "pty" });
  const auth = await requirePaneTerminal(request, id);
  if (auth instanceof Response) return auth;
  const lines = Number.parseInt(new URL(request.url).searchParams.get("lines") ?? "", 10);
  try {
    const screen = await readWorkspaceTerminal(auth.ws, auth.userId, Number.isFinite(lines) ? Math.min(Math.max(lines, 20), 1000) : 200);
    return Response.json({ mode: "pane", ...screen });
  } catch (err) {
    return sessionErrorResponse(err);
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const auth = await requirePaneTerminal(request, id);
  if (auth instanceof Response) return auth;
  let body: { input?: unknown };
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  const ok = Array.isArray(body.input) && body.input.every((i) => typeof i === "string" || (!!i && typeof i === "object" && typeof (i as { text?: unknown }).text === "string"));
  if (!ok) return Response.json({ error: "input must be an array of key names or { text }" }, { status: 400 });
  try {
    await sendWorkspaceTerminalInput(auth.ws, auth.userId, body.input as InputItem[]);
    touchWorkspace(auth.ws.id);
    return Response.json({ ok: true });
  } catch (err) {
    return sessionErrorResponse(err);
  }
}
