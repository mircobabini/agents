/**
 * The workspace Terminal view as a herdr shell pane instead of the app's own PTY.
 * Used for a workspace on another herdr server (the shell then runs as that
 * server's unix user, not the service user) and for every non-admin. One pane
 * per user and workspace, started in the workspace folder and reused while alive.
 */
import { statSync } from "node:fs";
import { getDb } from "@/lib/db";
import type { DbWorkspace } from "@/lib/workspaces";
import * as herdr from "./herdr.js";
import { SessionError, herdrWorkspacesFor, storedServer, workspaceRoot } from "./service";
import { workspaceHerdrServer } from "./workspace-config";

type Row = { workspace_id: string; user_id: number; herdr_server: string | null; pane_id: string; terminal_id: string | null };

/** "pty": the app's own shell (admins, default-server workspaces); "pane": a herdr shell pane. */
export function terminalMode(ws: Pick<DbWorkspace, "kind" | "root_path" | "meta">, isAdmin: boolean): "pty" | "pane" {
  return isAdmin && !workspaceHerdrServer(ws) ? "pty" : "pane";
}

const ensuring = new Map<string, Promise<{ paneId: string; server: string | null }>>();

/** The caller's live shell pane for this workspace, started on its herdr server when missing. */
export function ensureWorkspaceTerminal(ws: DbWorkspace, userId: number): Promise<{ paneId: string; server: string | null }> {
  const key = `${ws.id}|${userId}`;
  const prev = ensuring.get(key) ?? Promise.resolve(null);
  const job = prev.catch(() => null).then(() => ensureOnce(ws, userId));
  ensuring.set(key, job);
  job.finally(() => { if (ensuring.get(key) === job) ensuring.delete(key); }).catch(() => {});
  return job;
}

async function ensureOnce(ws: DbWorkspace, userId: number): Promise<{ paneId: string; server: string | null }> {
  const server = workspaceHerdrServer(ws);
  if (server && !herdr.herdrServers().has(server)) throw new SessionError(`${ws.name} runs on herdr server "${server}", which isn't configured`, 409, "unknown_server");
  const db = getDb();
  const row = db.prepare("SELECT * FROM workspace_terminals WHERE workspace_id = ? AND user_id = ?").get(ws.id, userId) as Row | undefined;
  if (row && storedServer(row.herdr_server) === storedServer(server) && row.terminal_id) {
    // Found by terminal id: pane ids change on a move and are reused after a close.
    const { panes } = await viaHerdr(() => herdr.listPanes({ enrich: false, server }));
    const live = panes.find((p) => p.terminal_id === row.terminal_id);
    if (live) {
      if (live.pane_id !== row.pane_id) db.prepare("UPDATE workspace_terminals SET pane_id = ? WHERE workspace_id = ? AND user_id = ?").run(live.pane_id, ws.id, userId);
      return { paneId: live.pane_id, server };
    }
  }
  const cwd = workspaceRoot(ws, server);
  if (!cwd) throw new SessionError(`${ws.name}'s folder is missing`, 409, "invalid_cwd");
  if (!herdr.isRemoteServer(server) && !statSync(cwd).isDirectory()) throw new SessionError(`${ws.name}'s folder is not a folder`, 409, "invalid_cwd");
  const created = await viaHerdr(() => herdr.createShellPane({
    cwd,
    label: `Terminal u${userId}`,
    workspaceLabel: ws.name,
    workspaceIds: herdrWorkspacesFor(ws.id, server),
    server,
  }));
  db.prepare(
    `INSERT INTO workspace_terminals (workspace_id, user_id, herdr_server, pane_id, terminal_id) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id, user_id) DO UPDATE SET herdr_server = excluded.herdr_server, pane_id = excluded.pane_id,
       terminal_id = excluded.terminal_id, created_at = strftime('%Y-%m-%d %H:%M:%f', 'now')`,
  ).run(ws.id, userId, storedServer(server), created.pane_id, created.terminal_id ?? null);
  console.log(`[sessions] user ${userId} terminal for workspace ${ws.id} → ${created.pane_id}${server ? ` on ${server}` : ""}`);
  return { paneId: created.pane_id, server };
}

async function viaHerdr<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof SessionError) throw err;
    const e = err as { message?: string; status?: number; code?: string };
    throw new SessionError(e?.message || "herdr failed", e?.status || 502, e?.code || "herdr_failed");
  }
}

/** The terminal's screen as text. */
export async function readWorkspaceTerminal(ws: DbWorkspace, userId: number, lines = 200): Promise<{ text: string }> {
  const { paneId, server } = await ensureWorkspaceTerminal(ws, userId);
  const screen = await viaHerdr(() => herdr.readPane(paneId, lines, false, server));
  return { text: String(screen.text ?? "") };
}

/** Typed input (key names and text runs, as the session terminal sends). */
export async function sendWorkspaceTerminalInput(ws: DbWorkspace, userId: number, items: herdr.InputItem[]): Promise<void> {
  const { paneId, server } = await ensureWorkspaceTerminal(ws, userId);
  await viaHerdr(() => herdr.sendInput(paneId, items, server));
}

/** Close these users' Terminal panes for a workspace (taken off its list) and forget them. Best effort per pane. */
/** Non-admins who have a Terminal shell open on this workspace. */
export function workspaceTerminalNonAdminIds(workspaceId: string): number[] {
  return (getDb().prepare("SELECT DISTINCT t.user_id FROM workspace_terminals t LEFT JOIN users u ON u.id = t.user_id WHERE t.workspace_id = ? AND u.role IS NOT 'admin'")
    .all(workspaceId) as Array<{ user_id: number }>).map((r) => r.user_id);
}

export async function closeWorkspaceTerminals(workspaceId: string, userIds: number[]): Promise<string[]> {
  const db = getDb();
  const closed: string[] = [];
  for (const userId of userIds) {
    const row = db.prepare("SELECT * FROM workspace_terminals WHERE workspace_id = ? AND user_id = ?").get(workspaceId, userId) as Row | undefined;
    if (!row) continue;
    const server = storedServer(row.herdr_server);
    try {
      if (row.terminal_id && (!server || herdr.herdrServers().has(server))) {
        const { panes } = await herdr.listPanes({ enrich: false, server });
        const live = panes.find((p) => p.terminal_id === row.terminal_id);
        if (live) { await herdr.closePane(live.pane_id, server); closed.push(live.pane_id); }
      }
      db.prepare("DELETE FROM workspace_terminals WHERE workspace_id = ? AND user_id = ?").run(workspaceId, userId);
    } catch (err) {
      console.error(`[sessions] couldn't close user ${userId}'s terminal for workspace ${workspaceId}:`, err);
    }
  }
  return closed;
}
