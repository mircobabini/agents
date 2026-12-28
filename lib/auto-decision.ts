/**
 * Request building and answer parsing for a Decisions-model auto-router classifier.
 * Matches the gateway's buildTierDecisionRequest: lowest sufficient tier, explicit requests override.
 */
import type { DecisionAnswer, DecisionQuestion } from "./decisions";

type AutoTier = "base" | "mid" | "top";
type Mode = { id: string; name: string; prompt?: string };

// First sentence of the mode prompt; the name when that is empty or a fragment like "e.g.".
function modeSummary(mode: Mode): string {
  const first = mode.prompt ? mode.prompt.split(/[.!?]/)[0].trim() : "";
  return first.length >= 3 ? first : mode.name;
}

export function buildAutoTierDecisionRequest(
  userText: string,
  conversation: string,
  {
    tierModels,
    hasToolCalls = false,
    modes = [],
    currentMode,
  }: { tierModels: Record<AutoTier, string>; hasToolCalls?: boolean; modes?: Mode[]; currentMode?: string }
): { state: Record<string, unknown>; questions: Record<string, DecisionQuestion> } {
  const questions: Record<string, DecisionQuestion> = {
    tier: {
      type: "choice",
      instructions: "Which response tier should handle the latest user message?",
      criteria: {
        base: "The base tier definition is the lowest sufficient tier.",
        mid: "The mid tier definition is the lowest sufficient tier.",
        top: "The task requires the top tier definition or explicitly requests it.",
      },
    },
  };
  if (modes.length) {
    questions.mode = {
      type: "choice",
      instructions: `Which mode best matches the user's intent for the next turn? Current mode: ${currentMode || "chat"}. Stay with it unless the intent has clearly shifted.`,
      criteria: Object.fromEntries(modes.map((m) => [m.id, modeSummary(m)])),
    };
  }
  return {
    state: {
      task: "Classify the next assistant turn. Pick the lowest tier that can do the job well; an explicit tier request overrides.",
      tier_definitions: {
        base: "Simple chat, acknowledgements, lightweight questions.",
        mid: "Writing, editing, normal technical help, or a single factual lookup/tool result.",
        top: "Multi-step reasoning, debugging, architecture, risk analysis, or synthesis across sources.",
      },
      tool_loop: hasToolCalls
        ? "This conversation already has active or recent tool calls. Prefer at least mid unless the latest user message is clearly trivial."
        : "No active tool loop is in progress.",
      input: { recent_conversation: conversation, latest_user_message: userText || "" },
      tier_models: tierModels,
      explicit_request_rule: "If the latest message explicitly asks for a specific model (by name, even loosely) or a specific tier, pick the tier whose model matches that request. An explicit request overrides everything else.",
    },
    questions,
  };
}

/** Tier and mode from Decisions answers. Throws when the tier is unusable; drops unknown modes. */
export function parseAutoTierAnswers(
  answers: Record<string, DecisionAnswer>,
  modes: Mode[] = []
): { tier: AutoTier; suggestedMode?: string; modeConfidence?: number } {
  const tier = answers.tier?.choice;
  if (tier !== "base" && tier !== "mid" && tier !== "top") throw new Error("No tier in Decisions answer");
  const mode = answers.mode?.choice;
  const suggestedMode = mode && modes.some((m) => m.id === mode) ? mode : undefined;
  return {
    tier,
    suggestedMode,
    modeConfidence: suggestedMode ? answers.mode?.probabilities?.[suggestedMode] : undefined,
  };
}
