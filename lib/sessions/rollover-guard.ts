/**
 * Is a new harness session id on a pane really that pane's rollover (/clear, /new, /resume)?
 *
 * herdr learns a pane's session id from the harness's own hooks (Claude Code's SessionStart hook
 * reports `session_id` for $HERDR_PANE_ID). A `claude`, `codex`, or `pi` started as a child of the
 * pane's agent inherits that pane id, so its session is reported as the pane's too, even though the
 * pane's own session is still running. A real rollover keeps the session's folder; a child started
 * elsewhere doesn't. So the new session's log must sit with the old one (Claude Code and pi keep one
 * log folder per working directory) or say it ran in the pane's folder (Codex, Antigravity).
 */
import { dirname, resolve, sep } from "node:path";
import * as herdr from "./herdr.js";
import { sessionFileHead } from "./transcript.js";

export type RolloverVerdict = "rollover" | "foreign" | "wait";

/**
 * How long a new id waits before it splits the chat. A real /clear stops the old session, so its log
 * goes quiet; a child process started in the pane's own folder looks like a rollover by folder, but
 * the pane's own session keeps writing its log once the child returns.
 */
export const ROLLOVER_WAIT_MS = 60_000;
/** Writes to the old log this soon after the new id showed up are the old session winding down. */
export const OLD_LOG_SETTLE_MS = 5_000;
/** Tests set `waitMs` to 0 to split at once. */
export const rolloverGuardOptions = { waitMs: ROLLOVER_WAIT_MS };

/** Harnesses that keep one log folder per working directory. */
const PER_FOLDER_LOGS = new Set(["claude", "pi"]);

const MAX_FOREIGN_THREADS = 500;
const MAX_FOREIGN_PER_THREAD = 50;

const firstSeen = new Map<string, number>(); // `${threadId}:${liveId}` → ms
/** threadId → foreign session ids herdr reported for its pane (child processes). */
const foreign = new Map<string, Set<string>>();

function inside(child: string, root: string): boolean {
  const c = resolve(child);
  const r = resolve(root);
  return c === r || c.startsWith(r.endsWith(sep) ? r : r + sep);
}

/**
 * Decide from the new session's log. `file` is its log as herdr resolves it (null when not found);
 * `headCwd` the folder its log says it ran in (null when unknown).
 */
export function judgeRollover(opts: {
  source: string | null;
  oldPath: string | null;
  paneCwd: string | null;
  file: { source: string; path: string | null } | null;
  headCwd: string | null;
  subagent?: boolean;
}): RolloverVerdict | "unknown" {
  if (opts.subagent) return "foreign";
  const { file } = opts;
  if (!file?.path) return "unknown";
  const source = file.source || opts.source;
  if (source && PER_FOLDER_LOGS.has(source) && opts.oldPath && (opts.source === source)) {
    return dirname(file.path) === dirname(opts.oldPath) ? "rollover" : "foreign";
  }
  if (opts.headCwd && opts.paneCwd) return inside(opts.headCwd, opts.paneCwd) ? "rollover" : "foreign";
  return "unknown";
}

/** True when this id was already judged foreign for this chat: skip the lookups. */
export function knownForeign(threadId: string, liveId: string): boolean {
  return foreign.get(threadId)?.has(liveId) ?? false;
}

function markForeign(threadId: string, liveId: string, why: string): RolloverVerdict {
  let set = foreign.get(threadId);
  if (!set) {
    if (foreign.size >= MAX_FOREIGN_THREADS) foreign.delete(foreign.keys().next().value!);
    set = new Set();
    foreign.set(threadId, set);
  }
  if (!set.has(liveId)) {
    console.warn(`[sessions] ${threadId}: pane reports session ${liveId} (${why}); a child process, not a rollover`);
    if (set.size >= MAX_FOREIGN_PER_THREAD) set.delete(set.keys().next().value!);
    set.add(liveId);
  }
  firstSeen.delete(`${threadId}:${liveId}`);
  return "foreign";
}

/** When the old log was last written (ms), or null when it can't be read. */
async function oldLogMtime(path: string | null, server: string | null): Promise<number | null> {
  if (!path) return null;
  try {
    const st = await herdr.sessionFileStat(path, server);
    return st ? Math.floor(st.mtimeMs) : null;
  } catch {
    return null;
  }
}

/**
 * The verdict for a session id herdr now reports for this chat's pane: "foreign" when its log
 * is from another folder or the chat's own log keeps growing after it appeared; "rollover" once
 * the old log has stayed quiet for the wait; "wait" until then.
 */
export async function rolloverVerdict(
  s: { thread_id: string; cwd: string | null; transcript_source: string | null; transcript_path: string | null; herdr_server: string | null },
  liveId: string,
  file: { source: string; path: string | null } | null,
  now = Date.now(),
): Promise<RolloverVerdict> {
  if (knownForeign(s.thread_id, liveId)) return "foreign";
  let headCwd: string | null = null;
  let subagent = false;
  const source = file?.source || s.transcript_source;
  if (file?.path && !(source && PER_FOLDER_LOGS.has(source) && s.transcript_path)) {
    try {
      const head = await sessionFileHead({ source: file.source, path: file.path, fs: herdr.serverFs(s.herdr_server) } as never, { cwd: s.cwd } as never) as { cwd?: string | null; subagent?: boolean } | null;
      headCwd = head?.cwd ?? null;
      subagent = !!head?.subagent;
    } catch { /* unreadable yet */ }
  }
  if (judgeRollover({ source: s.transcript_source, oldPath: s.transcript_path, paneCwd: s.cwd, file, headCwd, subagent }) === "foreign") {
    return markForeign(s.thread_id, liveId, subagent ? `subagent session log: ${file?.path ?? "?"}` : `log from another folder: ${file?.path ?? "?"}`);
  }
  const key = `${s.thread_id}:${liveId}`;
  const seen = firstSeen.get(key) ?? now;
  firstSeen.set(key, seen);
  if (firstSeen.size > 500) firstSeen.delete(firstSeen.keys().next().value!);
  // The chat's own session is still writing: the new id belongs to something it started.
  const mtime = await oldLogMtime(s.transcript_path, s.herdr_server);
  if (mtime !== null && mtime > seen + OLD_LOG_SETTLE_MS) return markForeign(s.thread_id, liveId, "the chat's own log is still growing");
  if (now - seen < rolloverGuardOptions.waitMs) return "wait";
  firstSeen.delete(key);
  return "rollover";
}

/** Forget remembered foreign child sessions and pending rollover timers for a chat. */
export function clearForeignSession(threadId: string): void {
  foreign.delete(threadId);
  const prefix = `${threadId}:`;
  for (const key of firstSeen.keys()) {
    if (key.startsWith(prefix)) firstSeen.delete(key);
  }
}

/** Forget everything (tests). */
export function resetRolloverGuard(): void {
  firstSeen.clear();
  foreign.clear();
  rolloverGuardOptions.waitMs = ROLLOVER_WAIT_MS;
}
