import type { JSONValue } from "@ai-sdk/provider";
import type { ChatModel, ReasoningLevel } from "./models";

export const REASONING_LEVELS: readonly ReasoningLevel[] = ["off", "low", "medium", "high", "xhigh", "max"];

/** Parse an env/config string into a reasoning level; unknown or empty → undefined. */
export function parseReasoningLevel(value: string | undefined | null): ReasoningLevel | undefined {
  const v = value?.trim().toLowerCase();
  return v && (REASONING_LEVELS as readonly string[]).includes(v) ? (v as ReasoningLevel) : undefined;
}

// Translate a normalized reasoning level into provider-specific options for streamText/generateObject.
// Returns undefined when reasoning is "off" or the model doesn't declare a reasoning block.
export function buildReasoningProviderOptions(
  model: Pick<ChatModel, "id" | "provider" | "reasoning">,
  level: ReasoningLevel | null | undefined,
): Record<string, Record<string, JSONValue>> | undefined {
  if (!level || level === "off") return undefined;
  if (!model.reasoning) return undefined;

  if (model.provider === "anthropic") {
    // Pre-4.6 Claude models only accept a fixed thinking budget; 4.6+ and the
    // Claude 5 family reject budgetTokens (400) and use adaptive thinking + effort.
    if (/claude-(3|[a-z]+-4-[0-5])/.test(model.id)) {
      const budget = level === "low" ? 2000 : level === "medium" ? 8000 : 16000;
      return { anthropic: { thinking: { type: "enabled", budgetTokens: budget } } };
    }
    // @ai-sdk/anthropic 3.0.x validates effort as low|medium|high|max (no xhigh yet).
    const effort = level === "xhigh" ? "high" : level;
    return { anthropic: { thinking: { type: "adaptive" }, effort } };
  }

  // Endpoints may reject or silently ignore a level they don't list, so a level carried over
  // from another model (e.g. a reading fallback) becomes this model's configured default.
  const listed = model.reasoning.levels.includes(level) ? level : model.reasoning.default;
  if (listed === "off") return undefined;

  if (model.provider === "anthropic-compatible") {
    // Anthropic-format endpoints with always-on thinking (e.g. Kimi Code) take adaptive thinking + effort.
    return { anthropic: { thinking: { type: "adaptive" }, effort: listed } };
  }

  if (model.provider === "openai") {
    return { openai: { reasoningEffort: listed } };
  }

  if (model.provider === "openai-compatible") {
    // openaiCompatible is read by every openai-compatible provider, whatever its configured name.
    return { openaiCompatible: { reasoningEffort: listed } };
  }

  return undefined;
}
