/**
 * `delegate` tool — spawn an isolated subagent worker.
 *
 * Admin-only (Phase 1). Built per-request so the worker inherits the active
 * agent/thread/workspace context for its restricted tools. The model can emit
 * multiple delegate calls in one step; the AI SDK runs them concurrently, and
 * the executor's semaphore caps how many actually run at once.
 *
 * Depth = 1: this group is never granted to the workers it spawns.
 */
import { tool } from "ai";
import { z } from "zod";
import type { ToolResolveContext } from "./index";
import { runDelegate } from "@/lib/delegate/executor";
import { ROUTABLE_PROFILES, WORKER_TOOLSETS } from "@/lib/delegate/profiles";
import { stripDelegateTrace } from "@/lib/stream/tool-brief";

const profileList = ROUTABLE_PROFILES.map((p) => `'${p.slug}' (${p.description})`).join(", ");

export function createDelegateTools(ctx: ToolResolveContext = {}) {
  return {
    delegate: tool({
      description:
        "Spawn a subagent to handle one task in isolation and return its summary. " +
        "Use for parallel research, specialized analysis, or offloading a self-contained subtask. " +
        "Emit multiple delegate calls in a single response to run them in parallel. " +
        "Workers get a fresh context (no conversation history), a restricted toolset, and cannot spawn further subagents — " +
        "pass everything they need via `task` and `context`. " +
        `Named profiles: ${profileList}. ` +
        "Code profiles (file + shell tools): 'developer' (writes/edits code), 'reviewer' (audits code). " +
        "Omit `agent` to auto-route among the research/writing/analysis profiles.",
      inputSchema: z.object({
        task: z.string().describe("Clear, self-contained description of what the subagent should accomplish."),
        agent: z
          .string()
          .optional()
          .describe("Agent profile slug (e.g. 'researcher', 'analyst', 'writer'). Omit to auto-route."),
        toolsets: z
          .array(z.enum(WORKER_TOOLSETS))
          .optional()
          .describe("Tool groups the worker may use: web, memory, files, shell. Defaults to the profile's toolsets."),
        modelTier: z
          .enum(["base", "mid", "top"])
          .optional()
          .describe("Override the worker's model tier. Omit to use the profile default."),
        context: z
          .string()
          .optional()
          .describe("Extra context the worker needs (prior findings, file paths, constraints). It has no conversation history."),
      }),
      execute: async ({ task, agent, toolsets, modelTier, context }, { abortSignal, toolCallId }) => {
        // Chain the worker to the parent turn's signal so ESC / client
        // disconnect kills in-flight workers, not just the main stream.
        const result = await runDelegate({ task, agent, toolsets, modelTier, context }, ctx, abortSignal, toolCallId);
        if (!result.ok) {
          return { error: result.error || "Worker failed.", profile: result.profile, model: result.model, trace: result.trace, traceTotal: result.traceTotal };
        }
        return {
          summary: result.summary,
          profile: result.profile,
          model: result.model,
          tier: result.tier,
          complexity: result.complexity,
          steps: result.steps,
          toolsets: result.toolsets,
          trace: result.trace,
          traceTotal: result.traceTotal,
        };
      },
      // The trace is for the UI; the orchestrating model only needs the result.
      toModelOutput: ({ output }) => ({ type: "json", value: stripDelegateTrace(output) as never }),
    }),
  };
}
