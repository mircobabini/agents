import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync } from "fs";
import { homedir } from "os";
import { basename, join } from "path";
import { generateText } from "ai";
import { getLanguageModel } from "../../providers/language-model.js";
import { AUTO_CLASSIFIER_MODEL_ID } from "../../providers/catalog.js";
import { usesStandardMarkdown } from "../platform-format.js";

/**
 * Activity log for a background skill's in-place progress note.
 *
 * Every tick the runner refreshes one thread message (elapsed time) and, when
 * the worker did something new, appends one short line. Lines come from:
 *   1. $SKILL_PROGRESS_FILE: a skill-authored milestone, appended as soon as it changes.
 *   2. The claude worker's session transcript (<config>/projects/<slug>/<session>.jsonl):
 *      assistant text and tool calls since the last line, summarized into one
 *      sentence at most every PROGRESS_LINE_GAP_MS (wider later in long runs).
 *
 * Deployment config (all optional):
 *   skills:
 *     progress:
 *       summary_model: <catalog id> | off   # default: the cheap classifier model; off = deterministic lines only
 *       max_lines: 10                       # visible log lines (3-15); older lines collapse into a count
 *
 * Data boundary: only assistant narration and short tool labels (never tool
 * results) go to the summary model.
 */

export const PROGRESS_LINE_GAP_MS = 2 * 60_000;
export const PROGRESS_LINE_GAP_LATE_MS = 5 * 60_000;
const LATE_AFTER_MS = 10 * 60_000;
const DEFAULT_MAX_LINES = 10;
const TAIL_BYTES = 128 * 1024;
const MAX_PENDING_EVENTS = 30;
const MAX_LINE_CHARS = 150;
const SUMMARY_TIMEOUT_MS = 10_000;
const SUMMARY_INPUT_CHARS = 3000;
const SKIPPED_TOOLS = new Set(["TodoWrite", "ToolSearch", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet"]);

const SUMMARY_SYSTEM = "You write one-line progress updates for a background agent's chat status message. "
  + "Given the agent's recent messages and tool calls, write ONE short sentence (at most 20 words) saying what it has been doing. "
  + "Present tense, no preamble, no quotes, no markdown. Keep the agent's own names and terms exactly; never expand or reinterpret them. "
  + "Never claim results that are not in the input.";

export function progressSettings(deployment) {
  const raw = deployment?.skills?.progress || {};
  const model = raw.summary_model;
  const off = model === false || ["off", "none", "false"].includes(String(model ?? "").trim().toLowerCase());
  const maxLines = Number(raw.max_lines);
  return {
    summaryModel: off ? null : (model ? String(model) : AUTO_CLASSIFIER_MODEL_ID),
    maxLines: Number.isFinite(maxLines) ? Math.min(15, Math.max(3, Math.round(maxLines))) : DEFAULT_MAX_LINES,
  };
}

export function createProgressState({ maxLines = DEFAULT_MAX_LINES, summaryModel = null } = {}) {
  return { lines: [], dropped: 0, lastLineAt: null, lastFileLine: null, pending: [], transcript: null, maxLines, summaryModel, observeLines: null };
}

// Mirrors how Claude Code picks its config dir: the worker env wins (an undefined value means unset), then the gateway's.
export function claudeConfigDir(env = {}) {
  const value = Object.hasOwn(env, "CLAUDE_CONFIG_DIR") ? env.CLAUDE_CONFIG_DIR : process.env.CLAUDE_CONFIG_DIR;
  return value || join(homedir(), ".claude");
}

// Claude Code's projects/<slug> name for a cwd.
export function claudeProjectSlug(cwd) {
  return String(cwd || "").replace(/[^a-zA-Z0-9]/g, "-");
}

/** Path of `<sessionId>.jsonl` under the config dir's projects/, or null until claude has written it. */
export function findClaudeTranscript({ configDir, cwd, sessionId }) {
  if (!configDir || !sessionId) return null;
  const projects = join(configDir, "projects");
  const file = `${sessionId}.jsonl`;
  const direct = join(projects, claudeProjectSlug(cwd), file);
  if (existsSync(direct)) return direct;
  // Long cwds get a truncated/hashed slug, so fall back to a scan for the session file.
  let dirs;
  try { dirs = readdirSync(projects); } catch { return null; }
  for (const dir of dirs) {
    const candidate = join(projects, dir, file);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Collapse whitespace and cut to max chars, ending in "…" when cut. */
export function clip(text, max) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

function hostOf(url) {
  try { return new URL(String(url)).host; } catch { return clip(url, 40); }
}

/** Short human label for one tool call, or null for bookkeeping tools. */
export function describeToolUse(name, input = {}) {
  const tool = String(name || "");
  if (!tool || SKIPPED_TOOLS.has(tool)) return null;
  const file = basename(String(input.file_path || input.notebook_path || input.path || ""));
  switch (tool) {
    case "Bash":
      return input.description ? clip(input.description, 60) : `ran \`${clip(String(input.command || "").split("\n")[0], 50)}\``;
    case "Read": return file ? `read ${file}` : "read a file";
    case "Edit": case "MultiEdit": case "NotebookEdit": return file ? `edited ${file}` : "edited a file";
    case "Write": return file ? `wrote ${file}` : "wrote a file";
    case "Grep": return `searched for "${clip(input.pattern, 40)}"`;
    case "Glob": return `listed ${clip(input.pattern, 40)}`;
    case "WebFetch": return `fetched ${hostOf(input.url)}`;
    case "WebSearch": return `searched the web for "${clip(input.query, 40)}"`;
    case "Agent": case "Task": return input.description ? `delegated "${clip(input.description, 50)}"` : "delegated a subtask";
    case "Monitor": return input.description ? `watching ${clip(input.description, 50)}` : "watching a process";
    default:
      if (tool.startsWith("mcp__")) return `used ${tool.split("__").filter(Boolean).slice(1).join(".")}`;
      return `used ${tool}`;
  }
}

/** Progress events in one transcript line: assistant text, the active todo, and tool calls. */
export function parseTranscriptLine(line) {
  let rec;
  try { rec = JSON.parse(line); } catch { return []; }
  if (rec?.type !== "assistant" || rec.isSidechain) return [];
  const content = rec.message?.content;
  if (!Array.isArray(content)) return [];
  const events = [];
  for (const block of content) {
    if (block?.type === "text" && String(block.text || "").trim()) {
      events.push({ kind: "text", text: String(block.text).trim() });
    } else if (block?.type === "tool_use") {
      if (block.name === "TodoWrite" && Array.isArray(block.input?.todos)) {
        const active = block.input.todos.find((t) => t?.status === "in_progress");
        if (active) events.push({ kind: "todo", text: String(active.activeForm || active.content || "").trim() });
        continue;
      }
      const label = describeToolUse(block.name, block.input || {});
      if (label) events.push({ kind: "tool", label });
    }
  }
  return events;
}

/**
 * Events appended to a JSONL transcript since byte `offset`, reading at most the
 * last `maxBytes`. Returns the new offset (end of the last complete line).
 * `onLines` gets the raw new lines first (the watchdog's feed).
 */
export function readTranscriptEvents(path, offset = 0, maxBytes = TAIL_BYTES, onLines = null) {
  let fd;
  try {
    fd = openSync(path, "r");
    const { size } = fstatSync(fd);
    // A shrunken file was rewritten; start over.
    if (size < offset) return { events: [], offset: 0 };
    if (size === offset) return { events: [], offset };
    const start = Math.max(offset, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const end = buf.lastIndexOf(0x0a);
    if (end === -1) return { events: [], offset };
    let chunk = buf.subarray(0, end + 1).toString("utf8");
    // Skipped ahead into the middle of a line: drop the partial first line.
    if (start > offset) chunk = chunk.slice(chunk.indexOf("\n") + 1);
    const lines = chunk.split("\n").filter(Boolean);
    if (onLines) {
      try { onLines(lines); } catch (err) { console.warn(`[skills] transcript observer failed: ${err.message}`); }
    }
    const events = lines.flatMap(parseTranscriptLine);
    return { events, offset: start + end + 1 };
  } catch {
    return { events: [], offset };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

function firstSentence(text) {
  const flat = String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^#+\s*/gm, "")
    .replace(/\*\*/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const match = flat.match(/^(.+?[.!?])(?:\s|$)/);
  return clip(match ? match[1] : flat, MAX_LINE_CHARS);
}

function capitalize(text) {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

/** One-sentence line from events without a model: latest narration, else the active todo, else recent tools. */
export function summarizeEventsDeterministic(events = []) {
  const latestText = [...events].reverse().find((e) => e.kind === "text");
  if (latestText) {
    const sentence = firstSentence(latestText.text);
    if (sentence) return sentence;
  }
  const latestTodo = [...events].reverse().find((e) => e.kind === "todo" && e.text);
  if (latestTodo) return clip(latestTodo.text, MAX_LINE_CHARS);
  const labels = [...new Set(events.filter((e) => e.kind === "tool").map((e) => e.label))];
  if (!labels.length) return null;
  const shown = labels.slice(-3);
  const more = labels.length - shown.length;
  return clip(`${capitalize(shown.join(", "))}${more > 0 ? ` (+${more} more)` : ""}.`, MAX_LINE_CHARS);
}

function eventDigest(events) {
  const lines = events.map((e) => (e.kind === "tool" ? `- tool: ${e.label}` : `- ${e.kind === "todo" ? "task" : "said"}: ${clip(e.text, 300)}`));
  let digest = lines.join("\n");
  if (digest.length > SUMMARY_INPUT_CHARS) digest = digest.slice(-SUMMARY_INPUT_CHARS);
  return digest;
}

/** Text from one cheap-model call, or null on any failure or timeout. Never throws. */
export async function generateCheapText({
  modelId, system, prompt, maxOutputTokens = 120, timeoutMs = SUMMARY_TIMEOUT_MS,
  generate = generateText, resolveModel = getLanguageModel, label = "progress summary",
} = {}) {
  if (!modelId) return null;
  let timer;
  try {
    const model = resolveModel(modelId);
    const call = generate({
      model,
      system,
      prompt,
      temperature: 0,
      maxOutputTokens,
      abortSignal: AbortSignal.timeout(timeoutMs),
    });
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    const { text } = await Promise.race([call, timeout]);
    return String(text || "");
  } catch (err) {
    console.warn(`[skills] ${label} failed model=${modelId}: ${err.message}`);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** One-sentence line from the summary model, or null on any failure or timeout. */
export async function summarizeEventsWithModel(events, {
  modelId, timeoutMs = SUMMARY_TIMEOUT_MS, generate = generateText, resolveModel = getLanguageModel,
} = {}) {
  if (!modelId || !events?.length) return null;
  const text = await generateCheapText({
    modelId, system: SUMMARY_SYSTEM, prompt: eventDigest(events), maxOutputTokens: 120, timeoutMs, generate, resolveModel,
  });
  if (text == null) return null;
  const line = clip(text.trim().replace(/^["'`]+|["'`]+$/g, ""), MAX_LINE_CHARS);
  return line || null;
}

export function lineGapMs(elapsedMs) {
  return elapsedMs >= LATE_AFTER_MS ? PROGRESS_LINE_GAP_LATE_MS : PROGRESS_LINE_GAP_MS;
}

export function appendProgressLine(state, text, at) {
  const line = clip(text, MAX_LINE_CHARS);
  if (!line) return false;
  state.lastLineAt = at;
  if (state.lines.length && state.lines[state.lines.length - 1].text === line) return false;
  state.lines.push({ at, text: line });
  while (state.lines.length > state.maxLines) {
    state.lines.shift();
    state.dropped += 1;
  }
  return true;
}

/** Start following a claude worker's session transcript (or stop, with sessionId null). */
export function trackTranscript(state, { sessionId = null, configDir = null, cwd = null } = {}) {
  state.transcript = sessionId ? { sessionId, configDir, cwd, path: null, offset: 0 } : null;
}

// Last non-empty line a skill wrote to $SKILL_PROGRESS_FILE, or null.
export function readProgressLine(path) {
  if (!path) return null;
  let raw;
  try { raw = readFileSync(path, "utf8"); } catch { return null; }
  const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1];
  return last ? last.slice(0, 300) : null;
}

/**
 * One tick: read the progress file and transcript tail, and append at most one
 * line. Returns true when a line was added. Never throws.
 */
export async function collectProgress(state, { now = Date.now(), startedAt = now, progressFile = null, summarize = summarizeEventsWithModel } = {}) {
  try {
    const milestone = readProgressLine(progressFile);
    if (milestone && milestone !== state.lastFileLine) {
      state.lastFileLine = milestone;
      // A skill-authored milestone supersedes whatever the transcript said meanwhile.
      state.pending = [];
      readTranscript(state);
      state.pending = [];
      return appendProgressLine(state, milestone, now);
    }
    readTranscript(state);
    if (!state.pending.length) return false;
    if (state.lastLineAt != null && now - state.lastLineAt < lineGapMs(now - startedAt)) return false;
    const events = state.pending;
    state.pending = [];
    const line = (state.summaryModel ? await summarize(events, { modelId: state.summaryModel }) : null)
      || summarizeEventsDeterministic(events);
    return line ? appendProgressLine(state, line, now) : false;
  } catch (err) {
    console.warn(`[skills] progress collect failed: ${err.message}`);
    return false;
  }
}

function readTranscript(state) {
  const t = state.transcript;
  if (!t) return;
  if (!t.path) t.path = findClaudeTranscript(t);
  if (!t.path) return;
  const { events, offset } = readTranscriptEvents(t.path, t.offset, TAIL_BYTES, state.observeLines);
  t.offset = offset;
  if (!events.length) return;
  state.pending.push(...events);
  if (state.pending.length > MAX_PENDING_EVENTS) state.pending = state.pending.slice(-MAX_PENDING_EVENTS);
}

function minutesAt(at, startedAt) {
  return `${Math.max(1, Math.round((at - startedAt) / 60_000))}m`;
}

// Slack mrkdwn needs &, <, > escaped; Discord and Android render them literally.
function escapeLine(text, platform) {
  const flat = String(text || "").replace(/\s+/g, " ");
  if (usesStandardMarkdown(platform)) return flat;
  return flat.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * The progress note text. Running notes start with "_Still working on `" and
 * finished ones with "_Worked on `"; runner.js filters both out of thread context.
 */
export function formatProgressNote({ skillName, elapsed, state, startedAt, platform = "slack", finished = false }) {
  const header = finished
    ? `_Worked on \`${skillName}\` for ${elapsed}._`
    : `_Still working on \`${skillName}\` (${elapsed} elapsed)..._`;
  const lines = state?.lines || [];
  if (!lines.length) return header;
  const out = [header];
  if (state.dropped > 0) out.push(`_…${state.dropped} earlier update${state.dropped === 1 ? "" : "s"}_`);
  out.push(...formatProgressLines(state, startedAt, { platform }));
  return out.join("\n");
}

/** Log lines as "• 12m: text" bullets, the last `limit` of them when set. */
export function formatProgressLines(state, startedAt, { platform = "slack", limit = null } = {}) {
  const lines = state?.lines || [];
  return (limit ? lines.slice(-limit) : lines).map((line) => `• ${minutesAt(line.at, startedAt)}: ${escapeLine(line.text, platform)}`);
}
