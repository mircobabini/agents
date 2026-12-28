/**
 * Files a harness session edited or read, read from its own session log:
 * Claude Code (Edit/Write/MultiEdit/NotebookEdit/Read), pi (edit/write/read),
 * Codex (FileChange), and Antigravity (edit_file/write_file/read_file).
 *
 * Logs only grow, so each one is read once and then incrementally from where the
 * last read stopped, a bounded slice per call, through the same per-server fs
 * the transcript view uses (so a runAs or remote server's log reads the same way).
 */
import * as herdr from "./herdr.js";

/** An edited or read file: absolute path (as the harness wrote it), timestamp in ms, and write vs edit op. */
export type EditedFile = { path: string; at: number; op?: "write" | "edit" };

/** Most bytes read from one log per call; a long log catches up over a few calls. */
const SLICE_BYTES = 4 * 1024 * 1024;
const MAX_CACHED_LOGS = 200;
const EDIT_TOOLS = new Set(["edit", "write", "multiedit", "notebookedit"]);
const READ_TOOLS = new Set(["read", "notebookread"]);
const AGY_EDIT_TOOLS = new Set(["edit_file", "write_file"]);
const AGY_READ_TOOLS = new Set(["read_file"]);
const WRITE_TOOLS = new Set(["write", "write_file"]);

type LogFs = Pick<herdr.SessionFs, "stat" | "open">;
type EditEntry = { at: number; op: "write" | "edit" };
type LogState = { offset: number; edits: Map<string, EditEntry>; reads: Map<string, number> };
const logs = new Map<string, LogState>();

function msOf(ts: unknown): number {
  const ms = typeof ts === "string" ? Date.parse(ts) : NaN;
  return Number.isFinite(ms) ? ms : 0;
}

function unquoteAgyValue(v: unknown): string {
  if (typeof v !== "string") return "";
  if (v.length >= 2 && v[0] === '"' && v[v.length - 1] === '"') {
    try {
      const parsed = JSON.parse(v);
      return typeof parsed === "string" ? parsed : v;
    } catch {
      return v;
    }
  }
  return v;
}

function toolEntriesFromLine(o: unknown, toolSet: Set<string>, agyToolSet: Set<string>): Array<{ path: string; op: "write" | "edit" }> {
  if (!o || typeof o !== "object") return [];
  const rec = o as Record<string, unknown>;
  // Antigravity: PLANNER_RESPONSE carries tool_calls with double-JSON-encoded string args.
  if (rec.type === "PLANNER_RESPONSE" && Array.isArray(rec.tool_calls)) {
    const out: Array<{ path: string; op: "write" | "edit" }> = [];
    for (const tc of rec.tool_calls) {
      if (!tc || typeof tc !== "object") continue;
      const call = tc as { name?: string; function?: { name?: string }; args?: Record<string, unknown>; arguments?: Record<string, unknown> };
      const name = String(call.name ?? call.function?.name ?? "").toLowerCase();
      if (!agyToolSet.has(name)) continue;
      const args = call.args ?? call.arguments ?? {};
      const p = unquoteAgyValue(args.Path ?? args.path);
      if (p) out.push({ path: p, op: WRITE_TOOLS.has(name) ? "write" : "edit" });
    }
    return out;
  }
  // Claude Code (assistant tool_use) and pi (assistant toolCall).
  if ((rec as { isSidechain?: boolean }).isSidechain) return [];
  const content = (rec.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return [];
  const out: Array<{ path: string; op: "write" | "edit" }> = [];
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    const block = b as { type?: string; name?: string; input?: Record<string, unknown>; arguments?: Record<string, unknown> };
    if (block.type !== "tool_use" && block.type !== "toolCall") continue;
    const name = String(block.name ?? "").toLowerCase();
    if (!toolSet.has(name)) continue;
    const args = block.input ?? block.arguments ?? {};
    const p = args.file_path ?? args.notebook_path ?? args.path;
    if (typeof p === "string" && p) out.push({ path: p, op: WRITE_TOOLS.has(name) ? "write" : "edit" });
  }
  return out;
}

function editEntriesInLine(o: unknown): Array<{ path: string; op: "write" | "edit" }> {
  if (!o || typeof o !== "object") return [];
  const rec = o as Record<string, unknown>;
  // Codex: a completed FileChange item lists the files it touched.
  const payload = rec.payload as { type?: string; item?: { type?: string; changes?: Record<string, unknown> } } | undefined;
  if (rec.type === "event_msg" && payload?.type === "item_completed" && payload.item?.type === "FileChange") {
    return Object.keys(payload.item.changes ?? {}).map((path) => ({ path, op: "edit" as const }));
  }
  return toolEntriesFromLine(o, EDIT_TOOLS, AGY_EDIT_TOOLS);
}

/** Edited paths in one parsed log line (any supported harness). Exported for tests. */
export function editsInLine(o: unknown): string[] {
  return editEntriesInLine(o).map((e) => e.path);
}

/** Read paths in one parsed log line (any supported harness). Exported for tests. */
export function readsInLine(o: unknown): string[] {
  return toolEntriesFromLine(o, READ_TOOLS, AGY_READ_TOOLS).map((e) => e.path);
}

// Lines worth parsing: anything else (prompts, results, huge attachments) skips JSON.parse.
const MAYBE_ACTIVITY = /"(tool_use|toolCall|tool_calls|FileChange)"/;

/** Read what's new in one log and fold its edits and reads into the cached state. */
async function catchUp(key: string, path: string, fs: LogFs): Promise<LogState> {
  let state = logs.get(key);
  const { size } = await fs.stat(path);
  if (!state || size < state.offset) state = { offset: 0, edits: new Map(), reads: new Map() }; // new or rewritten log
  const start = state.offset;
  if (size > start) {
    const n = Math.min(size - start, SLICE_BYTES);
    const fh = await fs.open(path, "r");
    let chunk: Buffer;
    try {
      const buf = Buffer.alloc(n);
      const { bytesRead } = await fh.read(buf, 0, n, start);
      chunk = buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
    // Only whole lines: a line still being written is read next time. A single line bigger than
    // the slice is skipped whole (it's an attachment or a pasted blob, never a tool call worth having).
    let end = chunk.lastIndexOf(0x0a) + 1;
    if (end === 0 && chunk.length === SLICE_BYTES) end = chunk.length;
    for (const line of chunk.subarray(0, end).toString("utf8").split("\n")) {
      if (!line || !MAYBE_ACTIVITY.test(line)) continue;
      let o: unknown;
      try { o = JSON.parse(line); } catch { continue; }
      const rec = o as { timestamp?: unknown; created_at?: unknown };
      const at = msOf(rec.timestamp ?? rec.created_at);
      for (const e of editEntriesInLine(o)) {
        const prev = state.edits.get(e.path);
        if (!prev) state.edits.set(e.path, { at, op: e.op });
        else state.edits.set(e.path, { at: Math.max(prev.at, at), op: prev.op });
      }
      for (const p of readsInLine(o)) state.reads.set(p, Math.max(state.reads.get(p) ?? 0, at));
    }
    state.offset = Math.max(state.offset, start + end);
  }
  logs.delete(key);
  logs.set(key, state);
  if (logs.size > MAX_CACHED_LOGS) logs.delete(logs.keys().next().value as string);
  return state;
}

/**
 * Files a session's log says it edited and read. Empty when there's no log yet,
 * it isn't inside the server's harness roots, or it can't be read.
 */
export async function sessionActivityFiles(log: { source: string | null; path: string | null; server: string | null }): Promise<{ edits: EditedFile[]; reads: EditedFile[] }> {
  if (!log.source || !log.path) return { edits: [], reads: [] };
  const target = herdr.insideRoots({ source: log.source, path: log.path }, log.server);
  if (!target) return { edits: [], reads: [] };
  try {
    const state = await catchUp(`${log.server ?? ""}\n${target}`, target, herdr.serverFs(log.server));
    return {
      edits: [...state.edits].map(([path, entry]) => ({ path, at: entry.at, op: entry.op })),
      reads: [...state.reads].map(([path, at]) => ({ path, at })),
    };
  } catch {
    return { edits: [], reads: [] };
  }
}

/**
 * Files a session's log says it edited. Empty when there's no log yet, it isn't
 * inside the server's harness roots, or it can't be read.
 */
export async function sessionEditedFiles(log: { source: string | null; path: string | null; server: string | null }): Promise<EditedFile[]> {
  return (await sessionActivityFiles(log)).edits;
}

export function _resetEditedFilesCache(): void {
  logs.clear();
}
