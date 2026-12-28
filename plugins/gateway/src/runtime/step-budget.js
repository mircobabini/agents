import { tool } from "ai";
import { z } from "zod";

// Reserved wrap-up for tool loops. A model that is still digging when the
// step cap arrives never writes a reply, and the after-the-fact recovery call
// (summarized evidence, small output budget) often comes back empty on
// reasoning models. Instead the last step of the loop is reserved: tools are
// removed from the request so the model has to answer in its own context.
// A short countdown before that step tells it to converge, and an optional
// one-shot `extend_turn` tool lets it ask for more steps with a progress note.

export const EXTEND_TURN_TOOL = "extend_turn";
export const DEFAULT_WRAP_UP_WARNING_STEPS = 3;
export const DEFAULT_MAX_EXTENSIONS = 1;

/**
 * loop.reserve_final_step (default false; opt-in), loop.wrap_up_warning_steps
 * (default 3), loop.extension_steps (default 0 = no extend_turn tool),
 * loop.max_extensions (default 1).
 */
export function resolveStepBudgetConfig(acl = {}) {
  const loop = acl?.loop || {};
  const int = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
  };
  return {
    maxToolSteps: Math.max(0, int(loop.max_tool_steps, 5)),
    reserveFinalStep: loop.reserve_final_step === true,
    warningSteps: loop.reserve_final_step === true ? int(loop.wrap_up_warning_steps, DEFAULT_WRAP_UP_WARNING_STEPS) : 0,
    extensionSteps: loop.reserve_final_step === true ? int(loop.extension_steps, 0) : 0,
    maxExtensions: int(loop.max_extensions, DEFAULT_MAX_EXTENSIONS),
  };
}

export function buildWrapUpNote(remaining, { canExtend = false } = {}) {
  const left = `${remaining} tool step${remaining === 1 ? "" : "s"}`;
  return [
    `[Turn budget: ${left} left before tools turn off and you must write your reply.]`,
    "Converge now: stop exploring side paths and use what you have.",
    canExtend
      ? `If finishing truly needs more steps, call ${EXTEND_TURN_TOOL} once with what you have done so far and what is left.`
      : "If the task can't be finished in that budget, plan to say what's done and what's left.",
  ].join(" ");
}

export const FINAL_STEP_NOTE = [
  "[Turn budget: tools are now off. This is your final step.]",
  "Write your reply to the user now, in plain words, from what you already have:",
  "what you did and found, what is still left or unverified, and the next step you would take.",
  "If the work isn't finished, say so plainly and tell the user they can reply \"keep going\" to continue.",
  "Do not write tool-call syntax and do not claim an action you did not complete.",
].join(" ");

/**
 * Per-turn step budget. `stopWhen` and `prepare` close over a mutable cap so
 * `extend_turn` can raise it mid-loop. With maxToolSteps 0 or no tools it is
 * inert (stopWhen undefined, prepare returns {}).
 */
export function createStepBudget(config, { log = () => {} } = {}) {
  const { maxToolSteps, reserveFinalStep, warningSteps, extensionSteps, maxExtensions } = config;
  const state = { cap: maxToolSteps, extensions: 0, progress: [] };
  const enabled = maxToolSteps > 0;
  const canExtend = () => extensionSteps > 0 && state.extensions < maxExtensions;

  const extendTool = tool({
    description: `Ask for ${extensionSteps} more tool steps in this turn. Only call it when the turn-budget note says steps are running out AND the remaining work is concrete and close to done. At most ${maxExtensions} per turn. Never call it to keep searching for something you have not found.`,
    inputSchema: z.object({
      progress: z.string().min(1).describe("What you have done and found so far, in two or three sentences."),
      remaining: z.string().min(1).describe("Exactly what is left and why the extra steps will finish it."),
    }),
    execute: async ({ progress, remaining }) => {
      if (!canExtend()) {
        return { granted: false, error: "No extensions left this turn. Write your reply now with what's done and what's left." };
      }
      state.extensions += 1;
      state.cap += extensionSteps;
      state.progress.push({ progress, remaining });
      log("turn_extended", { extensions: state.extensions, cap: state.cap, remaining: String(remaining).slice(0, 200) });
      return { granted: true, added_steps: extensionSteps, new_limit: state.cap };
    },
  });

  return {
    state,
    get cap() {
      return state.cap;
    },
    /** Adds extend_turn to the tool set when extensions are configured. */
    withTools(tools) {
      if (!enabled || !tools || extensionSteps <= 0) return tools;
      return { ...tools, [EXTEND_TURN_TOOL]: extendTool };
    },
    stopWhen: enabled ? ({ steps }) => steps.length >= state.cap : undefined,
    /**
     * prepareStep overrides for step `stepNumber` (0-based). Final reserved
     * step: no tools, toolChoice none, final note. Countdown window: note,
     * plus extend_turn exposed. Otherwise extend_turn stays hidden.
     */
    prepare({ stepNumber, messages, toolNames = [] }) {
      if (!enabled || !toolNames.length) return {};
      const remaining = state.cap - 1 - stepNumber;
      const baseTools = toolNames.filter((name) => name !== EXTEND_TURN_TOOL);
      if (reserveFinalStep && remaining <= 0) {
        log("final_step_reserved", { stepNumber, cap: state.cap });
        return {
          messages: [...messages, { role: "user", content: FINAL_STEP_NOTE }],
          activeTools: [],
          toolChoice: "none",
        };
      }
      if (warningSteps > 0 && remaining <= warningSteps) {
        const extendable = canExtend() && toolNames.includes(EXTEND_TURN_TOOL);
        return {
          messages: [...messages, { role: "user", content: buildWrapUpNote(remaining, { canExtend: extendable }) }],
          activeTools: extendable ? [...baseTools, EXTEND_TURN_TOOL] : baseTools,
        };
      }
      return baseTools.length === toolNames.length ? {} : { activeTools: baseTools };
    },
  };
}
