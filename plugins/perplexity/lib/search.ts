/**
 * Perplexity /chat/completions wrapper.
 *
 * Asks a Sonar online model a question and returns the synthesized answer
 * plus the sources it cited. `recency` maps to Perplexity's
 * `search_recency_filter` (hour/day/week/month) to bias toward fresh results.
 *
 * Citations: newer API responses carry `search_results` ({title,url,date});
 * older ones return a bare `citations` string array. We read whichever is
 * present so the tool keeps working across API versions.
 */

import { getPerplexityClient, PerplexityError } from "./client";

const DEFAULT_MODEL = "sonar";
const SYSTEM_PROMPT = "Be precise and concise. Cite your sources.";

export type Recency = "hour" | "day" | "week" | "month";

export type SearchOptions = {
  recency?: Recency;
  model?: string;
};

export type Citation = {
  url: string;
  title?: string;
  date?: string;
};

export type SearchResult = {
  answer: string;
  citations: Citation[];
  model: string;
};

type CompletionRequest = {
  model: string;
  messages: { role: string; content: string }[];
  search_recency_filter?: Recency;
};

type CompletionResponse = {
  model?: string;
  choices?: { message?: { content?: string } }[];
  citations?: string[];
  search_results?: { title?: string; url?: string; date?: string }[];
  error?: { message?: string };
};

function normalizeCitations(res: CompletionResponse): Citation[] {
  if (Array.isArray(res.search_results) && res.search_results.length) {
    return res.search_results
      .filter((r) => r && r.url)
      .map((r) => ({ url: r.url as string, title: r.title, date: r.date }));
  }
  if (Array.isArray(res.citations) && res.citations.length) {
    return res.citations.filter(Boolean).map((url) => ({ url }));
  }
  return [];
}

/**
 * Run a Perplexity search. Returns the synthesized answer plus citations.
 * Throws `PerplexityError` on transport/auth/parse failures and on an
 * empty answer (so the caller's catch can surface a structured error).
 */
export async function search(
  query: string,
  opts: SearchOptions = {},
): Promise<SearchResult> {
  const client = getPerplexityClient();
  const model = opts.model || DEFAULT_MODEL;
  const body: CompletionRequest = {
    model,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: query },
    ],
  };
  if (opts.recency) body.search_recency_filter = opts.recency;

  const res = await client.post<CompletionRequest, CompletionResponse>(
    "/chat/completions",
    body,
  );

  if (res.error?.message) {
    throw new PerplexityError(`Perplexity API error: ${res.error.message}`, "BAD_RESPONSE");
  }

  const answer = res.choices?.[0]?.message?.content?.trim() || "";
  if (!answer) {
    throw new PerplexityError("Perplexity returned no answer", "BAD_RESPONSE");
  }

  return { answer, citations: normalizeCitations(res), model: res.model || model };
}
