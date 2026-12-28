/**
 * Optional tool-loop capture for message history.
 *
 * When `history.store_tool_trace` is enabled (default: true when history is
 * enabled), assistant turns can persist a capped, redacted structure of
 * toolCalls/toolResults from the AI SDK generateText result. Operators who
 * only want the final reply (or a toolsUsed name list) can set
 * `history.store_tool_trace: false`.
 *
 * Generic module — no host-specific branding. Downstream exporters read
 * metadata.toolTrace as portable tool_event envelopes.
 */

import { toolResultFailed } from "./tool-result-status.js";

const DEFAULTS = {
  enabled: true,
  uncapped: false,
  max_events: 48,
  max_input_chars: 2000,
  max_output_chars: 8000,
  max_total_chars: 262144, // ~256 KiB JSON budget for the whole array
};

const SENSITIVE_KEY =
  /^(authorization|proxy-authorization|api[_-]?key|token|access[_-]?token|refresh[_-]?token|password|passwd|secret|private[_-]?key|client[_-]?secret|cookie|set-cookie|x-api-key|user_pass|user_activation_key|session_tokens|option_value)$/i;

// String payloads (run_command stdout, web_fetch bodies, SQL dumps) never hit
// Object.entries redaction — scan for common secret shapes explicitly.
// Keep patterns simple; this is best-effort, not a DLP product.
const SECRET_STRING_PATTERNS = [
  // OpenAI-style + generic sk-
  /\b(sk-[A-Za-z0-9_-]{8,})\b/g,
  // Stripe
  /\b(sk_(?:live|test)_[A-Za-z0-9]{16,})\b/g,
  /\b(rk_(?:live|test)_[A-Za-z0-9]{16,})\b/g,
  /\b(whsec_[A-Za-z0-9_/+=]{16,})\b/g,
  // GitHub / Slack / Google
  /\b(ghp_[A-Za-z0-9]{20,})\b/g,
  /\b(gho_[A-Za-z0-9]{20,})\b/g,
  /\b(github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
  /\b(AIza[0-9A-Za-z\-_]{20,})\b/g,
  /\b(Bearer\s+)[A-Za-z0-9._\-+/=]{12,}/gi,
  // WordPress password hashes
  /(\$P\$[A-Za-z0-9.\/]{20,})/g,
  /(\$2[ayb]\$\d{2}\$[A-Za-z0-9.\/]{40,})/g,
  // ENV assignments: FOO_PASSWORD=..., ACME_WEBSITE_APP_PASS="xxxx xxxx …"
  /\b([A-Z][A-Z0-9_]*(?:PASS|PASSWORD|SECRET|TOKEN|API_KEY)[A-Z0-9_]*)\s*=\s*(?:"[^"]*"|'[^']*'|\S+)/g,
  // mysql -pSECRET on a command line
  /(\bmysql\b[^\n]*\s-p)([^\s]+)/gi,
  // key: value / password=value (generic)
  /\b(api[_-]?key|access[_-]?token|secret|password|passwd)\s*[:=]\s*["']?[^\s"',;]{8,}/gi,
];

/**
 * @param {object|null|undefined} historyConfig deployment.history
 */
export function resolveToolTraceConfig(historyConfig = {}) {
  const raw = historyConfig?.tool_trace || historyConfig?.toolTrace || {};
  if (historyConfig?.store_tool_trace === false) {
    return { ...DEFAULTS, enabled: false };
  }
  const enabled =
    historyConfig?.store_tool_trace === true ||
    raw.enabled === true ||
    (historyConfig?.store_tool_trace == null &&
      raw.enabled !== false &&
      historyConfig?.enabled !== false);

  return {
    enabled: !!enabled,
    uncapped: raw.uncapped === true,
    max_events: clampInt(raw.max_events ?? DEFAULTS.max_events, 1, 200),
    max_input_chars: clampInt(raw.max_input_chars ?? DEFAULTS.max_input_chars, 200, 50_000),
    max_output_chars: clampInt(raw.max_output_chars ?? DEFAULTS.max_output_chars, 200, 100_000),
    max_total_chars: clampInt(raw.max_total_chars ?? DEFAULTS.max_total_chars, 4_096, 2_000_000),
  };
}

function clampInt(n, min, max) {
  const v = Number(n);
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, Math.trunc(v)));
}

function truncateString(value, maxChars) {
  const s = String(value ?? "");
  if (s.length <= maxChars) return s;
  const omitted = s.length - maxChars;
  const suffix = `…[truncated ${omitted} chars]`;
  // Ensure the final string is always strictly shorter under common budgets
  if (maxChars <= suffix.length) return s.slice(0, maxChars);
  return s.slice(0, maxChars - suffix.length) + suffix;
}

function redactSecretSubstrings(text) {
  let out = String(text ?? "");
  for (const re of SECRET_STRING_PATTERNS) {
    // rebuild with global flag reset — re lastIndex is sticky on /g
    const pattern = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
    out = out.replace(pattern, (match, g1) => {
      // Preserve useful prefixes: "Bearer ", "mysql … -p", "FOO_PASSWORD="
      if (typeof g1 === "string" && match.startsWith(g1) && g1.length < match.length) {
        if (/Bearer\s+$/i.test(g1) || /-p$/i.test(g1)) {
          return `${g1}[redacted]`;
        }
        // ENV_NAME=secret → ENV_NAME=[redacted]
        if (/^[A-Z][A-Z0-9_]*$/.test(g1) && match.length > g1.length) {
          return `${g1}=[redacted]`;
        }
      }
      if (typeof g1 === "string" && /[:]=?\s*$/.test(match.slice(0, match.indexOf(g1) + g1.length + 5) || "")) {
        return match.replace(g1, "[redacted]");
      }
      return "[redacted]";
    });
  }
  return out;
}

/**
 * Deep-ish redact of sensitive keys; then string secret scan; then truncate.
 */
export function sanitizeForTrace(value, maxChars) {
  if (value == null) return value;
  if (typeof value === "string") {
    return truncateString(redactSecretSubstrings(value), maxChars);
  }
  if (typeof value === "number" || typeof value === "boolean") return value;

  try {
    const cleaned = redactValue(value, 0);
    const json = redactSecretSubstrings(JSON.stringify(cleaned));
    return truncateString(json, maxChars);
  } catch {
    return truncateString(redactSecretSubstrings(String(value)), maxChars);
  }
}

function redactValue(value, depth) {
  if (depth > 6) return "[max-depth]";
  if (value == null) return value;
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redactValue(v, depth + 1));

  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_KEY.test(k)) {
      out[k] = "[redacted]";
    } else if (typeof v === "string") {
      out[k] = redactSecretSubstrings(v);
    } else {
      out[k] = redactValue(v, depth + 1);
    }
  }
  return out;
}

function estimateJsonLength(events) {
  try {
    return JSON.stringify(events).length;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

/**
 * Enforce max_total_chars with guaranteed progress per iteration.
 * Never hang the event loop: bounded iterations = event count + 2.
 */
function enforceTotalBudget(events, maxTotalChars) {
  if (!events.length) return events;
  let sliced = events.map((e) => ({ ...e }));
  let jsonLen = estimateJsonLength(sliced);
  if (jsonLen <= maxTotalChars) return sliced;

  // Pass 1: hard-shrink every result/output/input longer than 200 to a short marker.
  // Guarantees progress even when suffix math would trap truncation.
  for (let i = 0; i < sliced.length; i += 1) {
    for (const field of ["output", "input"]) {
      if (typeof sliced[i][field] === "string" && sliced[i][field].length > 200) {
        sliced[i] = {
          ...sliced[i],
          [field]: truncateString(sliced[i][field], 200),
        };
      }
    }
  }
  jsonLen = estimateJsonLength(sliced);
  if (jsonLen <= maxTotalChars) return sliced;

  // Pass 2: drop trailing events until under budget (keep at least one).
  while (sliced.length > 1 && estimateJsonLength(sliced) > maxTotalChars) {
    sliced = sliced.slice(0, -1);
  }

  if (estimateJsonLength(sliced) <= maxTotalChars) return sliced;

  // Still over with a single event — replace with omit meta.
  return null;
}

/**
 * Build a capped tool-event list from an AI SDK generateText result.
 * @returns {Array<object>|null}
 */
export function buildToolTrace(result, config = DEFAULTS) {
  if (!config?.enabled) return null;
  const steps = result?.steps || [];
  if (!steps.length) return null;

  const events = [];
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i] || {};
    for (const call of step.toolCalls || []) {
      events.push({
        step: i,
        phase: "call",
        name: call.toolName || call.toolCallId || "tool",
        toolCallId: call.toolCallId || null,
        input: sanitizeForTrace(call.input ?? call.args ?? null, config.uncapped ? Number.MAX_SAFE_INTEGER : config.max_input_chars),
      });
    }
    for (const tr of step.toolResults || []) {
      events.push({
        step: i,
        phase: "result",
        name: tr.toolName || tr.toolCallId || "tool",
        toolCallId: tr.toolCallId || null,
        isError: toolResultFailed(tr),
        output: sanitizeForTrace(tr.output ?? tr.result ?? tr.error ?? null, config.uncapped ? Number.MAX_SAFE_INTEGER : config.max_output_chars),
      });
    }
  }

  if (!events.length) return null;

  const capped = capToolTraceEvents(events, config);
  return capped;
}

/**
 * Cap an already-built event list (also used after mergeToolTraces).
 */
export function capToolTraceEvents(events, config = DEFAULTS) {
  if (!events?.length) return null;
  if (config.uncapped) return events.map((event) => ({ ...event }));
  let sliced = events.slice(0, config.max_events);
  const budgeted = enforceTotalBudget(sliced, config.max_total_chars);
  if (budgeted === null) {
    return [
      {
        step: 0,
        phase: "meta",
        name: "tool_trace_omitted",
        reason: "exceeded_max_total_chars",
        tools: [...new Set(events.map((e) => e.name).filter(Boolean))],
      },
    ];
  }
  return budgeted;
}

/** Append regen trace events with renumbered steps; re-apply caps once. */
export function mergeToolTraces(primary, secondary, config = DEFAULTS) {
  if (!primary?.length) return secondary ? capToolTraceEvents(secondary, config) : null;
  if (!secondary?.length) return capToolTraceEvents(primary, config);
  const maxStep = primary.reduce((m, e) => Math.max(m, Number(e.step) || 0), 0);
  const offset = maxStep + 1;
  const merged = [
    ...primary,
    ...secondary.map((e) => ({
      ...e,
      step: (Number(e.step) || 0) + offset,
    })),
  ];
  return capToolTraceEvents(merged, config);
}

/**
 * Standard assistant-turn metadata for history.storeMessage.
 */
export function buildAssistantTurnMetadata(result = {}, extras = {}) {
  const meta = {
    ...extras,
    model: result.model ?? extras.model ?? null,
    tier: result.tier ?? extras.tier ?? null,
    reason: result.reason ?? extras.reason ?? null,
    method: result.method ?? extras.method ?? null,
    toolsUsed: result.toolsUsed || extras.toolsUsed || [],
    cache: result.cache ?? extras.cache ?? null,
    verification: result.verification ?? extras.verification ?? null,
  };
  if (result.usage != null) meta.usage = result.usage;
  if (result.gate != null) meta.gate = result.gate;

  const trace = result.toolTrace;
  if (Array.isArray(trace) && trace.length) meta.toolTrace = trace;

  for (const k of Object.keys(meta)) {
    if (meta[k] === undefined) delete meta[k];
  }
  return meta;
}
