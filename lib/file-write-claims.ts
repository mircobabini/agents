/**
 * Fake-write guard. Chat history shows past file writes as app-generated
 * records; some models imitate that format (or just say "Saved to x.txt")
 * without calling a write tool. These helpers render the history records and
 * detect replies that claim a workspace write no tool actually performed.
 * Kept free of "@/" imports so node:test can load it directly.
 */

export const WRITE_TOOL_NAMES = ["writeFile", "editFile", "updateArtifact", "patchFile", "patchArtifact"] as const;

const WRITE_TOOLS = new Set<string>(WRITE_TOOL_NAMES);
const WRITE_ACTIONS = new Set(["file_write", "artifact_update", "file_patch", "artifact_patch"]);
const FULL_WRITE_ACTIONS = new Set(["file_write", "artifact_update"]);

/** Header for the user-role message that carries a prior turn's tool records. */
export const TOOL_RECORD_HEADER =
  "[App context, not written by the user: records of write tools the assistant actually called in its previous reply. The app adds these only when a tool runs. To change a file, call a write tool. Typing a record like this saves nothing.]";

const RECORD_PREFIX = "[Tool result recorded by the app:";

type ToolOutput = Record<string, unknown>;

function toolNameFromPartType(type: string): string {
  return type.startsWith("tool-") ? type.slice(5) : type;
}

/** History record for one persisted tool part, or null when it isn't a file write. */
export function formatToolRecord(part: { type?: string; output?: unknown }): string | null {
  if (!part.type?.startsWith("tool-") || !part.output || typeof part.output !== "object") return null;
  const out = part.output as ToolOutput;
  const tool = toolNameFromPartType(part.type);
  const path = typeof out.path === "string" && out.path ? out.path : "document";
  if (FULL_WRITE_ACTIONS.has(out.action as string) && out.content) {
    return `${RECORD_PREFIX} ${tool} saved "${path}". File content follows.]\n${out.content}`;
  }
  if ((out.action === "artifact_patch" || out.action === "file_patch") && Array.isArray(out.operations)) {
    return `${RECORD_PREFIX} ${tool} applied ${out.operations.length} operations to "${path}".]`;
  }
  return null;
}

/** Split a UI message's parts into its own text and the app's tool records. */
export function splitMessageParts(parts: Array<{ type?: string; text?: string; output?: unknown }>): { text: string; records: string[] } {
  const texts: string[] = [];
  const records: string[] = [];
  for (const p of parts) {
    if (p.type === "text" && p.text) texts.push(p.text);
    const record = formatToolRecord(p);
    if (record) records.push(record);
  }
  return { text: texts.join("\n"), records };
}

export type TurnToolResult = { toolName: string; input?: unknown; output?: unknown };
export type TurnStep = { text?: string; toolResults?: TurnToolResult[] };

export function normalizeClaimPath(raw: string): string {
  return raw.trim().replace(/^[`'"*]+|[`'"*.,;:)]+$/g, "").replace(/^\.\//, "").replace(/^\/+/, "");
}

function pathsMatch(a: string, b: string): boolean {
  const x = normalizeClaimPath(a);
  const y = normalizeClaimPath(b);
  if (!x || !y) return false;
  return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
}

const SHELL_TOOL = /command|shell|bash|exec|terminal/i;
const READ_TOOL = /^(read|list|search|grep|glob|find|stat|recall|view|get)/i;
const READ_ONLY_COMMAND = /^\s*(?:cd\s+\S+\s*&&\s*)?(?:wc|cat|head|tail|ls|grep|rg|stat|file|du|find|diff|less|md5sum|sha\d*sum)\b/;

function inputPath(input: unknown): string | null {
  const path = input && typeof input === "object" ? (input as Record<string, unknown>).path : null;
  return typeof path === "string" ? path : null;
}

/** Paths that a successful write tool (or a writing shell/plugin tool) touched this turn. */
export function successfulWritePaths(results: TurnToolResult[]): string[] {
  const paths: string[] = [];
  for (const r of results) {
    const out = r.output && typeof r.output === "object" ? (r.output as ToolOutput) : null;
    if (WRITE_TOOLS.has(r.toolName) || (out && WRITE_ACTIONS.has(out.action as string))) {
      if (!out || out.error || out.contentChanged === false) continue;
      const path = typeof out.path === "string" ? out.path : inputPath(r.input);
      if (path) paths.push(path);
    }
  }
  return paths;
}

/** True when a non-write tool plausibly produced the claimed path (shell redirect, generator plugin). */
function otherToolBacksPath(claim: string, results: TurnToolResult[]): boolean {
  const needle = normalizeClaimPath(claim);
  for (const r of results) {
    if (WRITE_TOOLS.has(r.toolName) || READ_TOOL.test(r.toolName)) continue;
    const input = JSON.stringify(r.input ?? "");
    if (SHELL_TOOL.test(r.toolName)) {
      const command = r.input && typeof r.input === "object" ? String((r.input as Record<string, unknown>).command ?? input) : input;
      const readOnly = READ_ONLY_COMMAND.test(command) && !/>|\btee\b/.test(command);
      if (!readOnly && command.includes(needle)) return true;
      continue;
    }
    if (input.includes(needle) || JSON.stringify(r.output ?? "").includes(needle)) return true;
  }
  return false;
}

function plainText(text: string): string {
  return text
    .replace(/<\/?code[^>]*>/gi, "`")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|h[1-6]|li|div|blockquote|tr|pre)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, "\"")
    .replace(/&#0?39;|&rsquo;|&lsquo;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

const PATH = String.raw`((?:[\w.-]+\/)*[\w-][\w.-]*\.[A-Za-z][A-Za-z0-9]{0,7})\b`;
const Q = String.raw`[\x60*"'“]*`;
const MARKER_PATTERNS = [
  /\[Workspace file "([^"\n]+)" (?:updated|patched)[^\]\n]*\]/g,
  /\[Tool result recorded by the app:[^\]\n]*?"([^"\n]+)"[^\]\n]*\]/g,
];
const CLAIM_PATTERNS = [
  // "Saved the full doc to x.md", "wrote it to x.md", "Saved as x.md"
  new RegExp(String.raw`\b(?:saved|wrote|written|stored)(?:\s+(?:it|this|that|them|everything|both|the\s+[^.!?\n\x60]{0,40}?))?\s+(?:to|in|into|as|at|under)\s+${Q}${PATH}`, "gi"),
  // "I've updated x.md", "I updated the chorus in x.md"
  new RegExp(String.raw`\bI(?:'ve|’ve| have| just)?\s+(?:updated|created|saved|wrote|patched|rewrote)\s+(?:(?:the\s+)?(?:file\s+)?|[^.!?\n]{0,60}?\s(?:to|in|into|as|at)\s+)${Q}${PATH}`, "gi"),
  // "The lyrics are saved in x.txt"
  new RegExp(String.raw`\b(?:is|are|was|were|has been|have been|got)\s+(?:now\s+)?(?:saved|written|updated|created|stored|patched)\s+(?:to|in|into|as|at)\s+${Q}${PATH}`, "gi"),
  // "x.txt has been updated"
  new RegExp(String.raw`${Q}${PATH}${Q}\s+(?:is|has been|was)\s+(?:now\s+)?(?:saved|written|updated|created|patched)\b`, "gi"),
  // "Done. Full lyrics in `x.txt`." at the start of a line
  new RegExp(String.raw`^\s*(?:Done|Saved|Updated|Written|Created|All set)\b[^\n]{0,200}?${Q}${PATH}`, "gim"),
];
// Hypothetical, future, prior-turn or second-person phrasing is not a claim about this turn.
const NOT_A_CLAIM = /\b(?:will|I'll|I’ll|let me|going to|gonna|can|could|would|should|want me to|shall|if|once|before|after|already|earlier|previously|last time|you|your|when)\b/i;

function sentenceStart(text: string, index: number): number {
  for (let i = index - 1; i >= 0; i--) {
    const c = text[i];
    if (c === "\n" || ((c === "." || c === "!" || c === "?") && /\s/.test(text[i + 1] || ""))) return i + 1;
  }
  return 0;
}

/** Paths the text claims were written. Markers always count; prose claims skip hypothetical phrasing and URLs. */
export function findWriteClaims(rawText: string): string[] {
  const text = plainText(rawText);
  const claims = new Set<string>();
  for (const re of MARKER_PATTERNS) {
    for (const m of text.matchAll(re)) claims.add(normalizeClaimPath(m[1]));
  }
  for (const re of CLAIM_PATTERNS) {
    for (const m of text.matchAll(re)) {
      const path = m[1];
      const index = m.index ?? 0;
      const pathAt = index + m[0].lastIndexOf(path);
      const prev = text.slice(Math.max(0, pathAt - 3), pathAt);
      if (/\/\/$|[:@/]$/.test(prev) || /^www\./i.test(path)) continue;
      const lead = text.slice(sentenceStart(text, index), index) + m[0].slice(0, m[0].lastIndexOf(path));
      if (NOT_A_CLAIM.test(lead.replace(/^\s*(?:Done|Saved|Updated|Written|Created|All set)\b[.!:,—–-]*/i, ""))) continue;
      claims.add(normalizeClaimPath(path));
    }
  }
  claims.delete("");
  return [...claims];
}

/** Claimed paths in this turn's text with no matching successful write. */
export function findUnbackedWriteClaims(steps: TurnStep[]): string[] {
  const results = steps.flatMap((s) => s.toolResults ?? []);
  const written = successfulWritePaths(results);
  const text = steps.map((s) => s.text ?? "").filter(Boolean).join("\n\n");
  return findWriteClaims(text).filter(
    (claim) => !written.some((w) => pathsMatch(claim, w)) && !otherToolBacksPath(claim, results),
  );
}

export function fakeWriteRetryPrompt(paths: string[]): string {
  const list = paths.map((p) => `"${p}"`).join(", ");
  return `You said you updated ${list} but no write tool ran in this turn, so nothing was saved. Call the write tool now (writeFile with the full content, or patchFile for an exact edit) for ${paths.length > 1 ? "each file" : "that file"}. Don't repeat the content in chat; reply with one short line after the write.`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function fakeWriteNotice(paths: string[], format: "html" | "markdown"): string {
  if (format === "html") {
    const list = paths.map((p) => `<code>${escapeHtml(p)}</code>`).join(", ");
    return `<p><em>No file was actually written (${list}). Ask me to write it.</em></p>`;
  }
  return `\n\n_No file was actually written (${paths.map((p) => `\`${p}\``).join(", ")}). Ask me to write it._`;
}
