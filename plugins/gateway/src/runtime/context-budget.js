import { z } from "zod";

export const DEFAULT_CONTEXT_WINDOW_TOKENS = 128000;
export const DEFAULT_RESERVE_TOKENS = 16384;
export const DEFAULT_KEEP_RECENT_TOKENS = 20000;

// Vision token cost tracks pixel dimensions, not payload bytes — a downscaled
// screenshot is ~1-2k tokens whichever provider bills it. Counting its base64
// length instead charged ~1 token per 3 bytes, so one 300KB image "cost" ~100k
// tokens and shoved ordinary threads over budget. Small images still count
// their real size; this only caps the runaway end.
export const IMAGE_TOKEN_ESTIMATE = 1600;

// Media parts that carry their bytes as a base64 string rather than a Buffer:
// tool-result `content` outputs (`image-data`, `file-data`) and user `image`
// parts. Same vision-cost cap as buffers, so a tool returning a few
// screenshots does not look like a million-token wall of text.
function base64ImagePayload(item) {
  const mediaType = typeof item.mediaType === "string" ? item.mediaType : "";
  if (item.type === "image-data" && typeof item.data === "string") return item.data;
  if (item.type === "image" && typeof item.image === "string" && !/^https?:\/\//i.test(item.image)) return item.image;
  if ((item.type === "file-data" || item.type === "file") && mediaType.startsWith("image/") && typeof item.data === "string") return item.data;
  return null;
}

export function estimateTokens(value, charsPerToken = 4) {
  const seen = new WeakSet();
  let chars = 0;
  const imageCapChars = IMAGE_TOKEN_ESTIMATE * Math.max(1, charsPerToken);
  const walk = (item) => {
    if (item == null) return;
    if (typeof item === "string") { chars += item.length; return; }
    if (["number", "boolean", "bigint"].includes(typeof item)) { chars += String(item).length; return; }
    if (Buffer.isBuffer(item) || item instanceof Uint8Array) {
      chars += Math.min(Math.ceil(item.byteLength * 4 / 3), imageCapChars);
      return;
    }
    if (typeof item !== "object" || seen.has(item)) return;
    seen.add(item);
    if (Array.isArray(item)) {
      for (const child of item) walk(child);
      return;
    }
    const imagePayload = base64ImagePayload(item);
    for (const [key, child] of Object.entries(item)) {
      chars += key.length;
      if (imagePayload !== null && child === imagePayload) {
        chars += Math.min(child.length, imageCapChars);
        continue;
      }
      walk(child);
    }
  };
  walk(value);
  return Math.max(1, Math.ceil(chars / Math.max(1, charsPerToken)));
}

// Tool cost must be estimated from the serialized JSON schema the provider
// actually receives. Walking the live tool objects counts zod's internal
// graph and overestimates ~4x (58k "tokens" for a 15k-token tool block),
// which used to trigger phantom compaction that stripped every tool.
const toolTokenCache = new WeakMap();

function serializeToolSchema(definition) {
  const schema = definition?.inputSchema;
  if (schema?.jsonSchema) return schema.jsonSchema;
  if (schema instanceof z.ZodType) return z.toJSONSchema(schema);
  return schema || {};
}

export function estimateToolSchemaTokens(tools) {
  if (!tools || typeof tools !== "object") return 0;
  let total = 0;
  for (const [name, definition] of Object.entries(tools)) {
    if (definition && typeof definition === "object" && toolTokenCache.has(definition)) {
      total += toolTokenCache.get(definition);
      continue;
    }
    let tokens;
    try {
      tokens = estimateTokens(JSON.stringify({
        name,
        description: definition?.description || "",
        parameters: serializeToolSchema(definition),
      }));
    } catch {
      tokens = estimateTokens({ name, description: definition?.description || "" });
    }
    if (definition && typeof definition === "object") toolTokenCache.set(definition, tokens);
    total += tokens;
  }
  return total;
}

export function resolveContextBudget(model = {}, policy = {}) {
  const contextWindow = Math.max(32000,
    Number(policy.context_window_tokens || policy.contextWindow || model.contextWindow || model.context_window_tokens)
      || DEFAULT_CONTEXT_WINDOW_TOKENS);
  const reserveTokens = Math.min(
    Math.max(2000, Number(policy.reserve_tokens || policy.reserveTokens) || DEFAULT_RESERVE_TOKENS),
    Math.floor(contextWindow / 3),
  );
  const proactive = Math.floor((contextWindow - reserveTokens) * 0.7);
  const configured = Number(policy.input_budget_tokens || policy.inputBudgetTokens || model.inputBudgetTokens || model.input_budget_tokens);
  return {
    contextWindow,
    reserveTokens,
    // A configured input_budget_tokens is a hygiene cap (cost/quality): it can
    // only lower the window-derived line, never raise it past the wall.
    inputBudgetTokens: configured > 0 ? Math.min(configured, proactive) : proactive,
    // Correctness line from the real context window. The tool-schema strip
    // gates on this, so a workspace cap compacts history but never the tools.
    windowBudgetTokens: proactive,
    keepRecentTokens: Math.max(2000,
      Math.min(Number(policy.keep_recent_tokens || policy.keepRecentTokens) || DEFAULT_KEEP_RECENT_TOKENS, Math.floor(proactive / 2))),
    compactionModel: policy.compaction_model || policy.compactionModel || model.compactionModel || model.compaction_model || null,
    // Proactive compaction gate; the provider context-error retry ignores it.
    enabled: policy.compaction_enabled !== false && policy.compactionEnabled !== false,
  };
}

export function isContextLengthError(error) {
  const status = Number(error?.status || error?.statusCode || error?.data?.status || 0);
  const message = String(error?.message || error?.responseBody || error?.data?.message || "");
  return status === 413 || (status === 400 && /context|token/i.test(message))
    || /maximum context|max(?:imum)? tokens|context length|context window|too many tokens|prompt is too long/i.test(message);
}

export function selectHistoryWindow(history = [], keepRecentTokens = DEFAULT_KEEP_RECENT_TOKENS) {
  if (history.length <= 2) return { kept: [...history], compacted: [] };
  const keptIndexes = new Set([0]);
  let used = estimateTokens(history[0]);
  for (let index = history.length - 1; index > 0; index -= 1) {
    const tokens = estimateTokens(history[index]);
    if (index === history.length - 1 || used + tokens <= keepRecentTokens) {
      keptIndexes.add(index);
      used += tokens;
    } else {
      break;
    }
  }
  return {
    kept: history.filter((_, index) => keptIndexes.has(index)),
    compacted: history.filter((_, index) => !keptIndexes.has(index)),
  };
}

function stringifyToolOutput(output) {
  if (typeof output === "string") return output;
  if (output == null) return "(no output)";
  try {
    const json = JSON.stringify(output);
    if (typeof json === "string" && json.length > 0) return json;
  } catch {
    // Fall through to String() for circular structures and BigInt values.
  }
  const text = String(output);
  return text && text !== "undefined" ? text : "(no output)";
}

// AI SDK tool-result outputs are typed ({ type: "text" | "json" | "content" |
// ..., value }). Providers switch on `type`, so a compacted output must stay
// typed: a bare string reaches the OpenAI Responses converter as an item with
// no `output` and the whole request is rejected.
const TYPED_TOOL_OUTPUTS = new Set(["text", "error-text", "json", "error-json", "content", "execution-denied"]);

function isTypedToolOutput(output) {
  return Boolean(output) && typeof output === "object" && !Array.isArray(output)
    && TYPED_TOOL_OUTPUTS.has(output.type);
}

function typedToolOutputText(output) {
  switch (output.type) {
    case "text":
    case "error-text":
    case "json":
    case "error-json":
      return stringifyToolOutput(output.value);
    case "content":
      return (Array.isArray(output.value) ? output.value : [])
        .map((part) => part?.type === "text"
          ? String(part.text ?? "")
          : `[${part?.type || "part"}${part?.mediaType ? ` ${part.mediaType}` : ""} omitted]`)
        .join("\n");
    default:
      return null;
  }
}

function compactOutput(output, maxChars = 4000) {
  if (!isTypedToolOutput(output)) return compactOutputText(stringifyToolOutput(output), maxChars);
  const raw = typedToolOutputText(output);
  if (raw === null) return output;
  // Media parts flatten to short markers, so a screenshot-heavy result can be
  // short as text and still huge as a request. Always drop the media when
  // compacting a `content` output; the text stays whole when it fits.
  const hasMedia = output.type === "content" && Array.isArray(output.value)
    && output.value.some((part) => part?.type !== "text");
  if (hasMedia) return { type: "text", value: compactOutputText(raw, maxChars) };
  if (raw.length <= maxChars) return output;
  const isError = output.type === "error-text" || output.type === "error-json";
  return { type: isError ? "error-text" : "text", value: compactOutputText(raw, maxChars) };
}

function compactOutputText(raw, maxChars) {
  if (raw.length <= maxChars) return raw;
  const facts = [...new Set([
    ...(raw.match(/https?:\/\/[^\s"'<>]+/g) || []),
    ...(raw.match(/\b(?:error|failed|denied|ticket|issue|action|attachment|proposal|approval)[^\n]{0,180}/gi) || []),
  ])].slice(0, 30);
  const compacted = [
    `[Older tool output compacted from ${raw.length} characters]`,
    facts.length ? `Exact retained facts:\n${facts.map((fact) => `- ${fact}`).join("\n")}` : "",
    `Beginning:\n${raw.slice(0, Math.floor(maxChars * 0.45))}`,
    `End:\n${raw.slice(-Math.floor(maxChars * 0.2))}`,
  ].filter(Boolean).join("\n\n");
  if (compacted.length <= maxChars) return compacted;
  const marker = "\n[Compacted output hard limit reached]";
  return `${compacted.slice(0, Math.max(0, maxChars - marker.length))}${marker}`;
}

export function compactContextBlock(value, maxChars = 16000) {
  const raw = String(value || "");
  if (raw.length <= maxChars) return raw;
  const facts = [...new Set([
    ...(raw.match(/https?:\/\/[^\s"'<>]+/g) || []),
    ...(raw.match(/\b(?:ticket|issue|pull request|pr|file|artifact|action|attachment|error|failed|approval|proposal|write)[^\n]{0,220}/gi) || []),
  ])].slice(0, 40);
  const headChars = Math.floor(maxChars * 0.55);
  const tailChars = Math.floor(maxChars * 0.25);
  return [
    `[Lower-priority context compacted from ${raw.length} characters]`,
    facts.length ? `Exact retained facts:\n${facts.map((fact) => `- ${fact}`).join("\n")}` : "",
    `Beginning:\n${raw.slice(0, headChars)}`,
    `End:\n${raw.slice(-tailChars)}`,
  ].filter(Boolean).join("\n\n");
}

export function compactToolStepMessages(messages = [], inputBudgetTokens) {
  if (estimateTokens(messages) <= inputBudgetTokens) return messages;
  const lastToolIndex = messages.reduce((last, message, index) => message?.role === "tool" ? index : last, -1);
  let compacted = messages.map((message, index) => {
    if (message?.role !== "tool" || index === lastToolIndex || !Array.isArray(message.content)) return message;
    return {
      ...message,
      content: message.content.map((part) => part && typeof part === "object" && "output" in part
        ? { ...part, output: compactOutput(part.output) }
        : part),
    };
  });
  if (estimateTokens(compacted) <= inputBudgetTokens || lastToolIndex < 0) return compacted;
  compacted = compacted.map((message, index) => {
    if (index !== lastToolIndex || !Array.isArray(message?.content)) return message;
    return {
      ...message,
      content: message.content.map((part) => part && typeof part === "object" && "output" in part
        ? { ...part, output: compactOutput(part.output, 2000) }
        : part),
    };
  });
  return compacted;
}

export function logContextEvent(event, details) {
  console.info(JSON.stringify({ event, ...details }));
}
