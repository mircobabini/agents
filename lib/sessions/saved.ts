/**
 * Saved harness sessions (Claude Code, Codex, pi) for the browser's resume
 * picker: the session logs a workspace's folder has on disk, matched to the
 * chats that ran them. Only file heads are read, never whole logs.
 */
import { open, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createThread, deleteThread, getDb, getThread, updateThread } from "@/lib/db";
import { publishInboxChange } from "@/lib/inbox-events";
import { sessionTitleFrom } from "@/lib/session-titles";
import type { DbWorkspace } from "@/lib/workspaces";
import * as herdr from "./herdr.js";
import { resumeIdFromFile, sessionFileHead } from "./transcript.js";
import { callerMayRunHarness, callerPicksRun } from "./guard";
import { SessionError, dirOnServer, getSession, workspaceRoot, paneMatches, promptSession, startSession, storedServer, type AgentSession } from "./service";
import { CHAT_HARNESS, type CatalogHarness, type WorkspaceHarness, readSessionsConfig, workspaceCanRunHarness, workspaceHarnesses, workspaceHerdrServer } from "./workspace-config";

export const RESUMABLE_KINDS = ["claude", "codex", "pi", "agy"] as const;
const UUID_FILE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Claude and pi files stat'ed per listing (they're already per folder), newest first. */
const MAX_SCAN = 400;
/** Codex keeps every folder's sessions together: day folders walked, and head bytes read, per listing. */
const CODEX_MAX_DAYS = 120;
const CODEX_MAX_HEAD_BYTES = 64 * 1024 * 1024;

export type SavedFile = { source: string; path: string; id: string; cwd: string; prompt: string | null; last_activity_at: string; bytes: number };

export type SavedSession = {
  /** What the harness resumes by: the uuid (Claude, Codex) or the file path (pi). */
  id: string;
  harness: string;
  kind: string;
  cwd: string;
  /** The session log; sent back when opening a Codex session, so it isn't searched for. */
  path: string;
  title: string | null;
  last_activity_at: string;
  bytes: number;
  /** The caller's chat that ran this session, if any. */
  thread_id: string | null;
  /** Open in a chat (any user's) or running in a herdr pane no chat tracks. */
  live: boolean;
  live_in: "chat" | "terminal" | null;
};

/** Where a harness keeps its session logs on a herdr server (null: that server doesn't set one). */
export function sessionRoot(kind: string, server: string | null = null): string | null {
  return (herdr.herdrServer(server).roots as Record<string, string | null>)[kind] ?? null;
}

// The file's real path when it is inside the server's root for its harness, else null.
function inRoot(source: string, path: string, server: string | null): string | null {
  return herdr.insideRoots({ source, path }, server);
}

// Claude Code's project folder name for a cwd (and the older dots-only variant).
function claudeDirs(root: string, cwd: string): string[] {
  return Array.from(new Set([cwd.replace(/[^a-zA-Z0-9]/g, "-"), cwd.replace(/[/.]/g, "-")])).map((d) => join(root, d));
}

function piDir(root: string, cwd: string): string {
  return join(root, `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
}

// Session logs are read through the server's file access: local disk, or a remote server's host agent.
type Fs = herdr.SessionFs;

async function jsonlFiles(dir: string, fs: Fs): Promise<string[]> {
  try {
    return (await fs.readdir(dir, { withFileTypes: true })).filter((e) => e.isFile() && UUID_FILE.test(e.name)).map((e) => join(dir, e.name));
  } catch { return []; }
}

async function sortedDirs(dir: string, fs: Fs): Promise<string[]> {
  try {
    return (await fs.readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort().reverse();
  } catch { return []; }
}

// A head belongs to `cwd` when it says so; Claude logs without a cwd line are trusted to their project folder.
function headMatches(source: string, headCwd: string | null, cwd: string): boolean {
  return headCwd ? headCwd === cwd : source === "claude";
}

type Head = NonNullable<Awaited<ReturnType<typeof sessionFileHead>>>;

/** The listing entry for a file whose head was read, or null when it isn't a resumable session from `cwd`. */
function savedFile(source: string, path: string, cwd: string, head: Head | null): SavedFile | null {
  if (!head || !headMatches(source, head.cwd, cwd)) return null;
  // Nothing was ever asked: there is nothing to resume.
  if (!head.prompt && head.complete) return null;
  const id = resumeIdFromFile({ source, path });
  if (!id) return null;
  return { source, path, id, cwd, prompt: head.prompt, last_activity_at: new Date(head.mtimeMs).toISOString(), bytes: head.size };
}

// Codex: walk day folders newest first until a day ends with `limit` sessions from `cwd`, within the day and byte caps.
async function listCodex(root: string, cwd: string, limit: number, server: string | null): Promise<SavedFile[]> {
  const out: SavedFile[] = [];
  const fs = herdr.serverFs(server);
  let days = 0;
  let bytes = 0;
  for (const y of await sortedDirs(root, fs)) {
    for (const m of await sortedDirs(join(root, y), fs)) {
      for (const d of await sortedDirs(join(root, y, m), fs)) {
        if (out.length >= limit || days >= CODEX_MAX_DAYS || bytes >= CODEX_MAX_HEAD_BYTES) return out;
        days++;
        for (const listed of (await jsonlFiles(join(root, y, m, d), fs)).sort().reverse()) {
          const path = inRoot("codex", listed, server);
          if (!path) continue;
          const head = await sessionFileHead({ source: "codex", path, fs }, { cwd });
          bytes += head?.read ?? 0;
          const f = savedFile("codex", path, cwd, head);
          if (f) out.push(f);
        }
      }
    }
  }
  return out;
}

// Cap history.jsonl reads to a 4 MB tail; sessions whose last entry fell before the tail are no longer listed or resumed.
const AGY_HISTORY_TAIL_BYTES = 4 * 1024 * 1024;
const agyHistoryCache = new Map<string, { mtimeMs: number; size: number; map: Map<string, string> }>();

// Antigravity stores conversation workspaces in sibling history.jsonl (brain/..); reads a bounded tail cached by mtime+size.
// Last line per conversationId wins so a session resumed in a new workspace follows its latest workspace.
async function agyWorkspaces(root: string, server: string | null): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (herdr.isRemoteServer(server)) return map;
  const file = join(dirname(root), "history.jsonl");
  let fh;
  try {
    const st = await stat(file);
    const hit = agyHistoryCache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.map;
    fh = await open(file, "r");
    const len = Math.min(st.size, AGY_HISTORY_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fh.read(buf, 0, len, st.size - len);
    const lines = buf.subarray(0, bytesRead).toString("utf8").split("\n");
    if (st.size > len) lines.shift(); // skip partial leading line when tail-slicing
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line) as { conversationId?: unknown; workspace?: unknown };
        if (typeof o.conversationId === "string" && UUID.test(o.conversationId) && typeof o.workspace === "string" && o.workspace) {
          map.set(o.conversationId, o.workspace);
        }
      } catch { /* skip malformed line */ }
    }
    agyHistoryCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, map });
  } catch { /* fail closed: missing or unreadable history.jsonl yields an empty map */ }
  finally {
    await fh?.close();
  }
  return map;
}

async function listAgy(root: string, cwd: string, limit: number, server: string | null): Promise<SavedFile[]> {
  const fs = herdr.serverFs(server);
  const workspaces = await agyWorkspaces(root, server);
  // Fail closed: without a verified history.jsonl workspace entry, list no sessions.
  if (workspaces.size === 0) return [];
  const dirs = (await sortedDirs(root, fs)).filter((d) => UUID.test(d) && workspaces.get(d) === cwd);
  const stats = await Promise.all(dirs.map(async (id) => {
    for (const name of ["transcript.jsonl", "transcript_full.jsonl"]) {
      const candidate = inRoot("agy", join(root, id, ".system_generated", "logs", name), server);
      if (!candidate) continue;
      try {
        const st = await fs.stat(candidate);
        if (st.isFile()) return { id, path: candidate, mtimeMs: st.mtimeMs };
      } catch { /* try fallback */ }
    }
    return null;
  }));
  const newest = stats.filter((s): s is { id: string; path: string; mtimeMs: number } => !!s).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, MAX_SCAN);
  const out: SavedFile[] = [];
  for (const f of newest) {
    if (out.length >= limit) break;
    const head = await sessionFileHead({ source: "agy", path: f.path, fs }, { cwd });
    // history.jsonl is the source of truth for agy workspaces; overwrite any stray "cwd" parsed from tool args.
    const scoped = head ? { ...head, cwd: workspaces.get(f.id) ?? null } : null;
    const saved = savedFile("agy", f.path, cwd, scoped);
    if (saved) out.push(saved);
  }
  return out;
}

/**
 * Saved sessions of one harness kind that ran in `cwd`, newest first, from the
 * harness's session folder on `server`; only files inside it are read.
 */
export async function listSessionFiles(source: string, cwd: string, { server = null, limit = 30 }: { server?: string | null; limit?: number } = {}): Promise<SavedFile[]> {
  const root = sessionRoot(source, server);
  if (!root) return [];
  if (source === "codex") return (await listCodex(root, cwd, limit, server)).sort((a, b) => b.last_activity_at.localeCompare(a.last_activity_at)).slice(0, limit);
  if (source === "agy") return listAgy(root, cwd, limit, server);
  const fs = herdr.serverFs(server);
  const dirs = source === "claude" ? claudeDirs(root, cwd) : source === "pi" ? [piDir(root, cwd)] : [];
  const paths = (await Promise.all(dirs.map((d) => jsonlFiles(d, fs)))).flat().map((p) => inRoot(source, p, server)).filter((p): p is string => !!p);
  const stats = await Promise.all(paths.map(async (p) => {
    try { const st = await fs.stat(p); return { path: p, mtimeMs: st.mtimeMs }; } catch { return null; }
  }));
  const newest = stats.filter((s): s is { path: string; mtimeMs: number } => !!s).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, MAX_SCAN);
  const out: SavedFile[] = [];
  for (const f of newest) {
    if (out.length >= limit) break;
    const saved = savedFile(source, f.path, cwd, await sessionFileHead({ source, path: f.path, fs }, { cwd }));
    if (saved) out.push(saved);
  }
  return out;
}

/**
 * One saved session by its resume id, only if it ran in `cwd` and lives inside
 * the harness's folder on `server`. Codex needs the listed `path` (its files
 * aren't grouped by folder).
 */
export async function findSessionFile(source: string, cwd: string, id: string, { server = null, path: listed = null }: { server?: string | null; path?: string | null } = {}): Promise<SavedFile | null> {
  const root = sessionRoot(source, server);
  if (!root) return null;
  let paths: string[] = [];
  if (source === "pi") {
    if (id.endsWith(".jsonl") && resolve(id) === id) paths = [id];
  } else if (UUID.test(id)) {
    if (source === "claude") paths = claudeDirs(root, cwd).map((d) => join(d, `${id}.jsonl`));
    else if (source === "codex" && listed && resolve(listed) === listed && listed.endsWith(`-${id}.jsonl`)) paths = [listed];
    else if (source === "agy") {
      const workspaces = await agyWorkspaces(root, server);
      // Fail closed: require a verified workspace match in history.jsonl.
      if (workspaces.get(id) !== cwd) return null;
      paths = ["transcript.jsonl", "transcript_full.jsonl"].map((n) => join(root, id, ".system_generated", "logs", n));
    }
  }
  for (const candidate of paths) {
    const path = inRoot(source, candidate, server);
    if (!path || resumeIdFromFile({ source, path }) !== id) continue;
    const head = await sessionFileHead({ source, path, fs: herdr.serverFs(server) }, { cwd });
    const scoped = source === "agy" && head ? { ...head, cwd } : head;
    const f = savedFile(source, path, cwd, scoped);
    if (f) return f;
  }
  return null;
}

/**
 * The workspace's folder, its herdr server, and the harnesses whose sessions
 * can be listed there (one per kind). `harnessId` narrows to one; `cwd`, when
 * given, must be the workspace's folder, since a resume can only start there.
 */
export function savedSessionScope(ws: DbWorkspace | null, harnessId: string | null, cwd: string | null, catalog: CatalogHarness[]): { cwd: string; server: string | null; harnesses: WorkspaceHarness[] } {
  if (!ws || ws.status !== "ready" || !workspaceCanRunHarness(ws)) throw new SessionError("Pick a workspace that runs sessions", 400, "no_workspace");
  const server = workspaceHerdrServer(ws);
  if (server && !herdr.herdrServers().has(server)) throw new SessionError(`${ws.name} runs on herdr server "${server}", which isn't configured`, 409, "unknown_server");
  const root = workspaceRoot(ws, server);
  if (!root) throw new SessionError(`${ws.name}'s folder is missing`, 409, "invalid_cwd");
  if (cwd) {
    const asked = dirOnServer(cwd, server);
    if (asked !== root) throw new SessionError(`Only sessions from ${ws.name}'s folder can be resumed here`, 403, "cwd_outside_workspace");
  }
  // Remote host agents do not serve Antigravity's sibling history.jsonl, so hide agy from remote resume pickers.
  const remote = herdr.isRemoteServer(server);
  const offered = workspaceHarnesses(ws, catalog).filter(
    (h) => h.id !== CHAT_HARNESS && (RESUMABLE_KINDS as readonly string[]).includes(h.kind ?? "") && !(remote && h.kind === "agy"),
  );
  const picked = harnessId ? offered.filter((h) => h.id === harnessId) : offered;
  if (harnessId && !picked.length) throw new SessionError(`${ws.name} doesn't resume ${harnessId.slice(0, 30)} sessions`, 400, "harness_not_allowed");
  const seen = new Set<string>();
  return { cwd: root, server, harnesses: picked.filter((h) => !seen.has(h.kind!) && !!seen.add(h.kind!)) };
}

type Row = { thread_id: string; closed_at: string | null; user_id: number; herdr_server: string | null };

/** Chats whose sessions ran this saved session: matched by the harness's id or by the log file. */
function rowsFor(file: Pick<SavedFile, "id" | "path">): Row[] {
  const uuid = UUID_FILE.exec(file.path)?.[1] ?? file.id;
  return getDb().prepare(
    `SELECT s.thread_id, s.closed_at, t.user_id, s.herdr_server FROM agent_sessions s JOIN threads t ON t.id = s.thread_id
     WHERE s.native_session_id IN (?, ?) OR s.transcript_path = ? ORDER BY s.created_at DESC`,
  ).all(file.id, uuid, file.path) as Row[];
}

/**
 * How a saved session relates to the caller's chats and to the panes running
 * on `server`. A chat open anywhere counts as live; only an ended chat on the
 * same server can be resumed.
 */
export function sessionState(file: Pick<SavedFile, "id" | "path">, userId: number, paneSessions: Set<string>, server: string | null = null): Pick<SavedSession, "thread_id" | "live" | "live_in"> {
  const rows = rowsFor(file);
  const open = rows.find((r) => !r.closed_at);
  if (open) return { thread_id: open.user_id === userId ? open.thread_id : null, live: true, live_in: "chat" };
  const uuid = UUID_FILE.exec(file.path)?.[1];
  const inPane = paneSessions.has(file.id) || paneSessions.has(file.path) || (!!uuid && paneSessions.has(uuid));
  const mine = rows.find((r) => r.user_id === userId && storedServer(r.herdr_server) === storedServer(server));
  return { thread_id: mine?.thread_id ?? null, live: inPane, live_in: inPane ? "terminal" : null };
}

/** True when a chat of someone other than `userId` ever ran this saved session. */
export function ranByAnotherUser(file: Pick<SavedFile, "id" | "path">, userId: number): boolean {
  return rowsFor(file).some((r) => r.user_id !== userId);
}

/** Harness session ids running in a herdr server's panes right now; empty when it can't be reached. */
export async function paneSessionIds(server: string | null = null): Promise<Set<string>> {
  try { return await herdr.runningSessionIds(server); } catch { return new Set(); }
}

/**
 * `isAdmin: false` (a listed non-admin): sessions another user's chat ran are left out,
 * so they can't be read or reopened from the picker.
 */
export async function listSavedSessions(opts: { userId: number; isAdmin?: boolean; workspace: DbWorkspace | null; harness?: string | null; cwd?: string | null; limit?: number }): Promise<{ cwd: string; sessions: SavedSession[] }> {
  const limit = Math.max(1, Math.min(100, opts.limit ?? 30));
  const catalog = herdr.harnessCatalog() as CatalogHarness[];
  const member = opts.isAdmin === false;
  let harnessFilter = opts.harness ?? null;
  if (member) {
    const def = readSessionsConfig(opts.workspace).default;
    if (harnessFilter && (!def || def === CHAT_HARNESS || harnessFilter !== def)) {
      // Keep workspace/cwd validation errors ahead of the harness check.
      savedSessionScope(opts.workspace, null, opts.cwd ?? null, catalog);
      throw new SessionError("Only an admin can list saved sessions for a harness other than the workspace default", 403, "harness_not_allowed");
    }
    if (!harnessFilter) {
      const remote = herdr.isRemoteServer(workspaceHerdrServer(opts.workspace));
      const resumableDefault = !!def && def !== CHAT_HARNESS
        && workspaceHarnesses(opts.workspace, catalog).some(
          (h) => h.id === def && (RESUMABLE_KINDS as readonly string[]).includes(h.kind ?? "") && !(remote && h.kind === "agy"),
        );
      if (!resumableDefault) {
        const { cwd } = savedSessionScope(opts.workspace, null, opts.cwd ?? null, catalog);
        return { cwd, sessions: [] };
      }
      harnessFilter = def;
    }
  }
  const { cwd, server, harnesses } = savedSessionScope(opts.workspace, harnessFilter, opts.cwd ?? null, catalog);
  const lists = await Promise.all(harnesses.map(async (h) => (await listSessionFiles(h.kind!, cwd, { server, limit: opts.isAdmin === false ? 100 : limit })).map((f) => ({ f, h }))));
  const files = lists.flat().filter(({ f }) => opts.isAdmin !== false || !ranByAnotherUser(f, opts.userId)).sort((a, b) => b.f.last_activity_at.localeCompare(a.f.last_activity_at)).slice(0, limit);
  const panes = files.length ? await paneSessionIds(server) : new Set<string>();
  return {
    cwd,
    sessions: files.map(({ f, h }) => ({
      id: f.id,
      harness: h.id,
      kind: h.kind!,
      cwd: f.cwd,
      path: f.path,
      title: f.prompt ? sessionTitleFrom(f.prompt) : null,
      last_activity_at: f.last_activity_at,
      bytes: f.bytes,
      ...sessionState(f, opts.userId, panes, server),
    })),
  };
}

// Only an idle pane takes `/resume` now; one mid-turn or asking would queue it behind the turn.
async function paneIsIdle(s: AgentSession): Promise<boolean> {
  try {
    const { panes } = await herdr.listPanes({ enrich: false, paneIds: [s.pane_id], server: s.herdr_server });
    const pane = panes.find((p) => p.pane_id === s.pane_id);
    return paneMatches(s, pane) && (pane?.agent_status === "idle" || pane?.agent_status === "done");
  } catch { return false; }
}

export type OpenResult =
  /** Already open in the caller's chat, or a terminal's pane was adopted into a new one: go there. */
  | { action: "open"; threadId: string }
  /** The caller's ended chat ran it: reopen that chat with its resume route. */
  | { action: "resume"; threadId: string }
  /** Typed `/resume <id>` into the caller's live Claude pane; the watcher moves the pane to a new chat. */
  | { action: "switched"; threadId: string }
  /** Started in a new (or the given empty) chat. */
  | { action: "started"; threadId: string; harness: string };

/**
 * Open a saved session from the picker. Never starts a second harness on a
 * session that is already running, in a chat or in a terminal.
 */
export async function openSavedSession(opts: {
  userId: number;
  /** Only true is an admin; anything else is a member: `path` is ignored (looked up by id here) and others' sessions are refused. */
  isAdmin: boolean;
  workspace: DbWorkspace | null;
  harness: string;
  id: string;
  /** The session log from the listing (required for Codex). */
  path?: string | null;
  /** The live session chat the picker was opened from, if any. */
  fromThreadId?: string | null;
  /** An empty chat of the caller's to start in, instead of a new one. */
  threadId?: string | null;
  skipPermissions?: boolean;
  clientId?: string | null;
  /** Opened from a signed-in browser (see HarnessLoginCaller.interactive). */
  interactive?: boolean;
}): Promise<OpenResult> {
  const { cwd, server, harnesses } = savedSessionScope(opts.workspace, opts.harness, null, herdr.harnessCatalog() as CatalogHarness[]);
  const h = harnesses[0];
  const member = opts.isAdmin !== true;
  const caller = { userId: opts.userId, isAdmin: !member };
  const pickOk = callerPicksRun(opts.threadId ?? "", null, caller);
  if (!callerMayRunHarness(opts.workspace, h.id, opts.threadId ?? null, caller)) {
    throw new SessionError("Only an admin can resume a harness other than the workspace default", 403, "harness_not_allowed");
  }
  let file = await findSessionFile(h.kind!, cwd, opts.id, { server, path: member ? null : opts.path ?? null });
  // Codex files aren't grouped by folder: without a trusted path, find it in this folder's listing.
  if (!file && member && h.kind === "codex") file = (await listSessionFiles("codex", cwd, { server, limit: 100 })).find((f) => f.id === opts.id) ?? null;
  if (!file || (member && ranByAnotherUser(file, opts.userId))) throw new SessionError("That saved session wasn't found in this workspace", 404, "not_found");
  const state = sessionState(file, opts.userId, await paneSessionIds(server), server);
  if (state.live_in === "chat") {
    if (state.thread_id) return { action: "open", threadId: state.thread_id };
    throw new SessionError("This session is open in someone else's chat", 409, "session_open_elsewhere");
  }
  // Running in a terminal: an admin's resume adopts that pane instead of launching a second harness on it.
  if (state.live && member) throw new SessionError("This session is running in a terminal. Close it there first.", 409, "session_live");
  if (state.thread_id) {
    const existing = getSession(state.thread_id);
    if (existing && !callerMayRunHarness(opts.workspace, existing.harness, state.thread_id, caller)) {
      throw new SessionError("This session uses a harness other than the workspace default, so only an admin can resume it", 403, "harness_not_allowed");
    }
    return { action: "resume", threadId: state.thread_id };
  }

  const from = opts.fromThreadId ? getSession(opts.fromThreadId) : null;
  if (!state.live && from && getThread(from.thread_id)?.user_id === opts.userId && !from.closed_at && from.pane_id && from.cwd === cwd && storedServer(from.herdr_server) === storedServer(server)
    && (pickOk || from.harness === h.id)
    && herdr.harnessCatalog().find((x) => x.id === from.harness)?.kind === "claude" && h.kind === "claude" && await paneIsIdle(from)) {
    await promptSession(from.thread_id, `/resume ${file.id}`);
    return { action: "switched", threadId: from.thread_id };
  }

  const ws = opts.workspace!;
  let threadId = opts.threadId ?? null;
  let created = false;
  if (threadId) {
    const t = getThread(threadId);
    if (!t || t.user_id !== opts.userId) throw new SessionError("Chat not found", 404, "not_found");
    if (t.workspace_id && t.workspace_id !== ws.id) throw new SessionError("That chat belongs to another workspace", 400, "workspace_mismatch");
    if (member && !t.workspace_id) {
      // A member's session chat always carries its workspace, so Files and Terminal follow it.
      updateThread(threadId, { workspaceId: ws.id });
    }
    if (getSession(threadId)) throw new SessionError("This chat already has a session", 409, "session_exists");
    if (getDb().prepare("SELECT 1 FROM messages WHERE thread_id = ? LIMIT 1").get(threadId)) throw new SessionError("This chat already has messages", 409, "thread_not_empty");
  } else {
    threadId = createThread({ userId: opts.userId, agentId: ws.agent_id, workspaceId: ws.id }).id;
    created = true;
  }
  let adopted = false;
  try {
    adopted = !!(await startSession({
      threadId,
      harness: h.id,
      workspace: ws,
      agentSlug: ws.agent_id,
      resume: file.id,
      resumeCwd: cwd,
      resumeFile: { source: file.source, path: file.path },
      skipPermissions: opts.skipPermissions ?? true,
      clientId: opts.clientId ?? null,
      adoptLivePane: !member,
      caller: { userId: opts.userId, interactive: opts.interactive === true },
    })).adopted;
  } catch (err) {
    if (created) { try { deleteThread(threadId); } catch { /* leave the empty chat */ } }
    throw err;
  }
  const title = file.prompt ? sessionTitleFrom(file.prompt) : null;
  if (title) {
    try { updateThread(threadId, { title, titleManual: false }); publishInboxChange(threadId); } catch { /* the session is running */ }
  }
  // An adopted pane is already running: the client just goes there.
  return adopted ? { action: "open", threadId } : { action: "started", threadId, harness: h.id };
}
