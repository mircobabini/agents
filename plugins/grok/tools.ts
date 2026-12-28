/**
 * Agent-facing Grok search tool: xAI Responses API with live web_search and
 * optional x_search, returning a synthesized answer plus source URLs.
 */

import { tool } from "ai";
import { z } from "zod";
import { GrokAuthError, resolveXaiToken } from "./auth";

const API_BASE = process.env.XAI_BASE_URL?.trim().replace(/\/+$/, "") || "https://api.x.ai/v1";
const DEFAULT_MODEL = process.env.GROK_SEARCH_MODEL?.trim() || "grok-4.5";
const TIMEOUT_MS = 120_000;
const MAX_SOURCES = 30;

const SYSTEM_PROMPT =
  "You are a research assistant with live web search. Answer with practical, sourced findings. " +
  "Prefer primary sources, official pages, and first-hand posts. Include direct links (YouTube, articles, posts) inline. " +
  "End with a short Sources list if not already cited inline.";

type Source = { url: string; title?: string };

export function extractTextAndSources(response: unknown): { text: string; sources: Source[] } {
  const texts: string[] = [];
  const sources: Source[] = [];
  const seen = new Set<string>();
  const push = (url: unknown, title?: unknown) => {
    if (typeof url !== "string" || !url || seen.has(url)) return;
    seen.add(url);
    sources.push({ url, ...(typeof title === "string" && title ? { title } : {}) });
  };
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    const n = node as Record<string, unknown>;
    if (n.type === "output_text" && typeof n.text === "string") texts.push(n.text);
    for (const bag of [n.annotations, n.citations, n.sources]) {
      if (!Array.isArray(bag)) continue;
      for (const item of bag) {
        if (typeof item === "string") push(item);
        else if (item && typeof item === "object") push((item as Source).url, (item as Source).title);
      }
    }
    for (const [key, value] of Object.entries(n)) {
      if (key !== "reasoning" && key !== "annotations" && typeof value === "object") walk(value);
    }
  };
  const r = response as Record<string, unknown>;
  walk(r.output);
  walk(r.citations);
  return { text: texts.join("\n\n").trim(), sources };
}

export const grokTools = {
  grokSearch: tool({
    description:
      "Search the live web — and optionally X/Twitter — with Grok and get a synthesized answer with source links. " +
      "Strong at current events, what people are saying right now, and finding specific YouTube videos, posts, and threads. " +
      "Set `x: true` to include X posts; `recent: true` to bias toward the last 1–2 weeks; `domains` to restrict to up to 5 sites (e.g. youtube.com). " +
      "Use perplexitySearch as a second opinion and readUrl/firecrawlScrape to read a source in full.",
    inputSchema: z.object({
      query: z.string().min(2).max(1000).describe("What to search for, as a natural-language request"),
      x: z.boolean().optional().describe("Also search X/Twitter posts"),
      recent: z.boolean().optional().describe("Prefer sources from roughly the last 1–2 weeks"),
      domains: z.array(z.string()).max(5).optional().describe("Restrict web search to these domains, e.g. ['youtube.com']"),
    }),
    execute: async ({ query, x, recent, domains }) => {
      try {
        const { token } = await resolveXaiToken();
        const webSearch: Record<string, unknown> = { type: "web_search" };
        if (domains?.length) webSearch.filters = { allowed_domains: domains.slice(0, 5) };
        const tools: Array<Record<string, unknown>> = [webSearch];
        if (x) tools.push({ type: "x_search" });
        const content = recent
          ? `${query}\n\nPrefer sources and posts from roughly the last 1–2 weeks when possible.`
          : query;
        const res = await fetch(`${API_BASE}/responses`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: DEFAULT_MODEL,
            input: [
              { role: "system", content: SYSTEM_PROMPT },
              { role: "user", content },
            ],
            tools,
            reasoning: { effort: "low" },
          }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const raw = await res.text();
        let data: Record<string, unknown>;
        try {
          data = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return { error: `grokSearch failed: non-JSON response ${res.status}: ${raw.slice(0, 300)}` };
        }
        if (!res.ok) {
          const err = data.error as { message?: string } | string | undefined;
          const msg = typeof err === "string" ? err : err?.message || raw.slice(0, 300);
          return { error: `grokSearch failed (xAI ${res.status}): ${msg}` };
        }
        const { text, sources } = extractTextAndSources(data);
        return { answer: text || "(no text in response)", sources: sources.slice(0, MAX_SOURCES), model: data.model || DEFAULT_MODEL };
      } catch (e) {
        if (e instanceof GrokAuthError) return { error: `grokSearch failed (auth): ${e.message}` };
        return { error: `grokSearch failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    },
  }),
};
