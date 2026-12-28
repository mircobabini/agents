/**
 * Agent-facing Perplexity tool.
 *
 * Wraps the lib/search primitive into a tool definition the chat agent can
 * invoke. Catches library errors and returns a structured `{ error }` payload
 * instead of throwing — the tool surface in this codebase expects caught
 * errors so the agent can react.
 */

import { tool } from "ai";
import { z } from "zod";
import { search } from "./lib/search";
import { PerplexityError } from "./lib/client";

function errorPayload(label: string, e: unknown): { error: string } {
  if (e instanceof PerplexityError) {
    return { error: `${label} failed (${e.code}${e.status ? ` ${e.status}` : ""}): ${e.message}` };
  }
  const msg = e instanceof Error ? e.message : String(e);
  return { error: `${label} failed: ${msg}` };
}

export const perplexityTools = {
  perplexitySearch: tool({
    description:
      "Ask Perplexity (Sonar online model) a question and get back a synthesized, cited answer drawn from a live web search. " +
      "Use for current events, news, recent releases, fact-checking, or anything that needs signal fresher than your training cutoff — Perplexity does the searching and summarizing in one call. " +
      "Pass `recency` ('hour'|'day'|'week'|'month') to bias toward fresh results. " +
      "Prefer this over `firecrawlSearch`/`readUrl` when you want a direct answer rather than raw pages to read yourself. Costs money per call — use deliberately.",
    inputSchema: z.object({
      query: z.string().min(2).max(500).describe("The research question (2-500 chars)"),
      recency: z
        .enum(["hour", "day", "week", "month"])
        .optional()
        .describe("Restrict the web search to the past hour/day/week/month"),
    }),
    execute: async ({ query, recency }) => {
      try {
        const { answer, citations, model } = await search(query, { recency });
        return { answer, citations, model };
      } catch (e) {
        return errorPayload("perplexitySearch", e);
      }
    },
  }),
};
