#!/usr/bin/env node
/**
 * Stop hook for orchestrator and decision-card session chats (Claude Code and Antigravity): blocks a
 * reply that asks the user something without filing a decision card, once per turn, with a reason
 * telling the model to file it.
 *
 * Those panes get its path as STRANGER_AGENTS_ASK_CHECK. Register it as a Stop hook with a guard, so
 * panes without it (every other session) never run node on the hook input:
 *   [ -n "$STRANGER_AGENTS_ASK_CHECK" ] && node --experimental-strip-types --no-warnings "$STRANGER_AGENTS_ASK_CHECK" || true
 * It acts only in an orchestrator pane (ORCHESTRATOR_THREAD_ID) or a decision-card session pane
 * (STRANGER_AGENTS_DECISION_CARDS, where only asks that block the work count), never in a managed
 * worker (WORKER_THREAD_ID), and fails open on any error.
 *
 * Antigravity (agy) runs the same file from ~/.gemini/config/hooks.json with the same guard: its Stop
 * input is camelCase (`transcriptPath`), its transcript is a list of steps, and it continues the turn
 * on `{ "decision": "continue", "reason": … }`.
 *
 * `--turns <transcript.jsonl> [--mode session]` prints every turn's verdict instead (replay/evals);
 * Claude Code and Antigravity transcripts are told apart by their lines.
 */
import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Loaded lazily so a node without TypeScript stripping fails inside main()'s fail-open try.
let detector = null;
async function loadDetector() {
  detector ??= await import("../lib/orchestrator/unfiled-ask.ts");
  return detector;
}

function blocksOf(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content.filter((b) => b && typeof b === "object") : [];
}

/** A real prompt (typed, or sent by the app), not a tool result or harness meta entry. */
function isPrompt(entry) {
  if (entry?.type !== "user" || entry.isMeta || entry.isCompactSummary) return false;
  const blocks = blocksOf(entry.message?.content);
  return blocks.length > 0 && blocks.every((b) => b.type === "text" || b.type === "image");
}

function promptText(entry) {
  return blocksOf(entry.message?.content).filter((b) => b.type === "text").map((b) => b.text || "").join("\n");
}

/** Stop hook feedback: Claude Code writes a hidden isMeta prompt plus a hook_blocking_error attachment. */
function isStopHookFeedback(e) {
  if (e?.type === "attachment") return e.attachment?.type === "hook_blocking_error" && e.attachment.hookEvent === "Stop";
  return e?.type === "user" && e.isMeta && /^Stop hook feedback/.test(promptText(e));
}

/** Split a Claude Code JSONL transcript into turns: { prompt, finalTexts, allTexts, toolTexts, hookFed }. */
export function transcriptTurns(jsonl) {
  const entries = [];
  for (const line of String(jsonl).split("\n")) {
    if (!line.trim()) continue;
    try { entries.push(JSON.parse(line)); } catch { /* partial line */ }
  }
  const turns = [];
  let cur = null;
  for (const e of entries) {
    if (isStopHookFeedback(e)) {
      if (cur) { cur.hookFed = true; cur.finalTexts = []; }
      continue;
    }
    if (isPrompt(e)) {
      const text = promptText(e);
      cur = { prompt: text, finalTexts: [], allTexts: [], toolTexts: [], hookFed: false };
      turns.push(cur);
      continue;
    }
    if (!cur || e?.type !== "assistant") continue;
    for (const b of blocksOf(e.message?.content)) {
      if (b.type === "text" && b.text?.trim()) {
        cur.allTexts.push(b.text);
        cur.finalTexts.push(b.text);
      } else if (b.type === "tool_use") {
        cur.toolTexts.push(JSON.stringify(b.input ?? {}));
        cur.finalTexts = [];
      }
    }
  }
  return turns;
}

/** Antigravity writes a Stop hook's reason into the turn as a system step with this lead. */
const AGY_STOP_FEEDBACK = "Stop hook blocked termination:";
/** lib/orchestrator/unfiled-ask.ts NUDGE_MARKER, which starts this hook's reason (kept here so parsing needs no TypeScript). */
const NUDGE_MARKER = "[Unfiled ask]";

function agyContent(step) {
  return typeof step?.content === "string" ? step.content : "";
}

/** The typed text of an Antigravity USER_INPUT step, without the metadata blocks it wraps it in. */
function agyPromptText(step) {
  const raw = agyContent(step);
  const req = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(raw);
  return (req ? req[1] : raw).trim();
}

/** Split an Antigravity transcript (one step per line) into the same turns as transcriptTurns. */
export function agyTranscriptTurns(jsonl) {
  const turns = [];
  let cur = null;
  for (const line of String(jsonl).split("\n")) {
    if (!line.trim()) continue;
    let s;
    try { s = JSON.parse(line); } catch { continue; }
    if (s?.type === "USER_INPUT") {
      cur = { prompt: agyPromptText(s), finalTexts: [], allTexts: [], toolTexts: [], hookFed: false };
      turns.push(cur);
      continue;
    }
    if (!cur) continue;
    // Only this hook's own feedback: another Stop hook continuing the turn doesn't answer the ask.
    if (s?.type === "SYSTEM_MESSAGE" && agyContent(s).includes(AGY_STOP_FEEDBACK) && agyContent(s).includes(NUDGE_MARKER)) {
      cur.hookFed = true;
      cur.finalTexts = [];
      continue;
    }
    if (s?.type !== "PLANNER_RESPONSE") continue;
    const text = agyContent(s).trim();
    if (text) {
      cur.allTexts.push(text);
      cur.finalTexts.push(text);
    }
    const calls = Array.isArray(s.tool_calls) ? s.tool_calls : [];
    for (const tc of calls) cur.toolTexts.push(JSON.stringify(tc?.args ?? {}));
    if (calls.length) cur.finalTexts = [];
  }
  return turns;
}

/** Antigravity transcript lines are steps with a step_index; Claude Code's are not. */
export function isAgyTranscript(jsonl) {
  const first = String(jsonl).split("\n").find((l) => l.trim());
  try { return !!first && typeof JSON.parse(first)?.step_index === "number"; } catch { return false; }
}

/** Which detector mode this pane runs in, or null when the hook should do nothing. */
export function askMode(env = process.env) {
  if (env.WORKER_THREAD_ID) return null;
  if (env.ORCHESTRATOR_THREAD_ID) return "orchestrator";
  return env.STRANGER_AGENTS_DECISION_CARDS ? "session" : null;
}

/** The stop reason for a turn that asks without a card, or null. */
async function blockReason(turn, mode) {
  const { evaluateOrchestratorTurn, formatStopReason } = await loadDetector();
  const verdict = evaluateOrchestratorTurn(turn, { mode });
  return verdict.nudge ? formatStopReason(verdict.asks, mode) : null;
}

/** The hook decision for one Claude Code Stop event, or null to let the turn end. */
export async function stopDecision(input, jsonl, env = process.env) {
  const mode = askMode(env);
  if (!mode) return null;
  if (!input || input.stop_hook_active) return null;
  const turn = transcriptTurns(jsonl).at(-1);
  if (!turn || turn.hookFed) return null;
  if (!turn.finalTexts.length && typeof input.last_assistant_message === "string") turn.finalTexts.push(input.last_assistant_message);
  const reason = await blockReason(turn, mode);
  return reason ? { decision: "block", reason } : null;
}

/**
 * The hook decision for one Antigravity Stop event, or null to let the turn end. Only a turn that
 * ended normally counts; the transcript (not continuationActive, which agy 1.5 leaves false) shows
 * whether this hook already continued the turn.
 */
export async function agyStopDecision(input, jsonl, env = process.env) {
  const mode = askMode(env);
  if (!mode) return null;
  if (!input || input.continuationActive === true) return null;
  if (input.terminationReason !== "NO_TOOL_CALL") return null;
  const turn = agyTranscriptTurns(jsonl).at(-1);
  if (!turn || turn.hookFed) return null;
  const reason = await blockReason(turn, mode);
  return reason ? { decision: "continue", reason } : null;
}

export const TAIL_BYTES = 512 * 1024;

/** The transcript's tail (enough for the last turn), or the whole file when the tail holds no prompt. */
export function readTranscriptTail(path, bytes = TAIL_BYTES, turnsOf = transcriptTurns) {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    if (size <= bytes) return readFileSync(fd, "utf8");
    const buf = Buffer.alloc(bytes);
    readSync(fd, buf, 0, bytes, size - bytes);
    // Drop the partial first line.
    const tail = buf.toString("utf8").replace(/^[^\n]*\n/, "");
    return turnsOf(tail).length ? tail : readFileSync(path, "utf8");
  } finally {
    closeSync(fd);
  }
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const i = process.argv.indexOf("--turns");
  if (i >= 0) {
    const { evaluateOrchestratorTurn } = await loadDetector();
    const m = process.argv.indexOf("--mode");
    const mode = m >= 0 && process.argv[m + 1] === "session" ? "session" : "orchestrator";
    const jsonl = readFileSync(process.argv[i + 1], "utf8");
    for (const [n, t] of (isAgyTranscript(jsonl) ? agyTranscriptTurns : transcriptTurns)(jsonl).entries()) {
      const v = evaluateOrchestratorTurn(t, { mode });
      if (v.nudge || process.argv.includes("--all")) console.log(JSON.stringify({ turn: n, prompt: t.prompt.slice(0, 80), ...v }));
    }
    return;
  }
  try {
    const input = JSON.parse((await readStdin()) || "{}");
    let out = null;
    if (typeof input.transcript_path === "string" && input.transcript_path) {
      out = await stopDecision(input, readTranscriptTail(input.transcript_path));
    } else if (input.hookEventName === "Stop" && typeof input.transcriptPath === "string" && input.transcriptPath) {
      out = await agyStopDecision(input, readTranscriptTail(input.transcriptPath, TAIL_BYTES, agyTranscriptTurns));
    }
    if (out) process.stdout.write(JSON.stringify(out));
  } catch { /* fail open: never trap a session in a broken hook */ }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
