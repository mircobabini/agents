/**
 * Memory tools — admin-only, scoped to the active agent.
 *
 * Default scope is a single tag matching the active agent's folder id
 * (e.g. folder "botley" → tag "botley"). Agents can override this by listing
 * tags in `memory-tags:` frontmatter on their identity.md — useful when
 * an agent needs to pull memories that were stored under a different
 * convention (e.g. an agent exposed to memories tagged by project via a
 * plugin).
 *
 * AutoMem's tags parameter is an OR filter when repeated. This file uses
 * `URLSearchParams.append()` per tag — never comma-joined — because
 * AutoMem treats a comma-joined value as a single literal tag.
 */
import { tool } from "ai";
import { z } from "zod";
import { autoMemFetch } from "./helpers";
import { searchAgentReads } from "@/lib/feeds";

export type MemoryContext = {
  /** Active agent folder id (used as the default scope tag if memoryTags is not provided). */
  agentSlug?: string | null;
  /**
   * Explicit list of tags to scope recall/store to. If provided, overrides
   * the default of `[agentSlug]`. Typically sourced from the agent's
   * identity.md `memory-tags:` frontmatter.
   */
  memoryTags?: string[] | null;
};

function buildRecallUrl(
  query: string,
  limit: number,
  tags: string[],
): string {
  const params = new URLSearchParams();
  params.set("query", query);
  params.set("limit", String(limit));
  params.set("auto_decompose", "true");
  params.set("expand_entities", "true");
  // AutoMem OR's tags when the param repeats; a single comma-joined value
  // is treated as one literal tag and will not match.
  for (const t of tags) params.append("tags", t);
  return `/recall?${params}`;
}

export function createMemoryTools(ctx: MemoryContext = {}) {
  const slug = ctx.agentSlug?.toLowerCase() || null;
  // Canonical convention is `agent:<slug>` — normalized across the memory
  // store by a one-time migration. Agents can override with `memory-tags:`
  // frontmatter on their identity.md when they need to pull from a
  // non-canonical lane (e.g. a plugin-specific tag family).
  const scopeTags = (ctx.memoryTags && ctx.memoryTags.length > 0)
    ? ctx.memoryTags.map((t) => t.toLowerCase())
    : (slug ? [`agent:${slug}`] : []);
  const primaryStoreTag = scopeTags[0] || null;
  const agentLabel = slug ? ` (scoped to agent "${slug}")` : "";

  return {
    recallMemory: tool({
      description:
        `Search the active agent's persistent memory for relevant context, past decisions, architecture notes, preferences, patterns, and bug fixes${agentLabel}.`,
      inputSchema: z.object({
        query: z.string().describe("Natural language search query"),
        tags: z
          .array(z.string())
          .optional()
          .describe(
            "Extra tags to filter by. The active agent scope is applied automatically."
          ),
        limit: z
          .number()
          .optional()
          .default(5)
          .describe("Max memories to return"),
      }),
      execute: async ({ query, tags, limit }) => {
        const mergedTags = Array.from(
          new Set([...(tags || []), ...scopeTags])
        );
        const url = buildRecallUrl(query, limit || 5, mergedTags);

        // AutoMem result shape:
        //   { id, match_score, memory: { content, tags, importance, type, timestamp } }
        // Earlier code assumed a flat shape and silently returned empty objects
        // when payload fields were undefined.
        const data = (await autoMemFetch(url)) as {
          results?: Array<{
            id?: string;
            match_score?: number;
            memory?: {
              content?: string;
              tags?: string[];
              importance?: number;
              type?: string;
              timestamp?: string;
            };
          }>;
        } | null;

        if (!data?.results?.length) {
          return { found: 0, memories: [], scope: slug, scopeTags };
        }

        return {
          found: data.results.length,
          scope: slug,
          scopeTags,
          memories: data.results.map((r) => ({
            id: r.id,
            content: r.memory?.content,
            tags: r.memory?.tags,
            importance: r.memory?.importance,
            type: r.memory?.type,
            timestamp: r.memory?.timestamp,
            score: r.match_score,
          })),
        };
      },
    }),

    recallReads: tool({
      description:
        `Search what this agent has actually READ from its feeds${agentLabel} — the reading ledger, distinct from distilled memories. Use this when the user implies you saw or read something ("remember that article about X?", "didn't you read about Y?") and recallMemory came up thin. Searches titles, summaries, and your own reading briefs. Returns the items you read with their source, depth, interest score, and date.`,
      inputSchema: z.object({
        query: z
          .string()
          .optional()
          .describe(
            "Keywords to match against article title, summary, and your brief. Omit to list most recent reads."
          ),
        source: z
          .string()
          .optional()
          .describe("Filter to a feed/source by name or URL fragment."),
        depth: z
          .enum(["skim", "read", "deep"])
          .optional()
          .describe("Filter by how deeply you read it."),
        minInterest: z
          .number()
          .optional()
          .describe("Only reads you scored at least this interesting (0-10)."),
        sinceDays: z
          .number()
          .optional()
          .default(30)
          .describe("Look back this many days (1-365, default 30)."),
        limit: z
          .number()
          .optional()
          .default(20)
          .describe("Max reads to return (1-100)."),
      }),
      execute: async ({ query, source, depth, minInterest, sinceDays, limit }) => {
        if (!slug) {
          return { found: 0, reads: [], note: "No active agent scope." };
        }
        const rows = searchAgentReads({
          agentSlug: slug,
          query,
          source,
          depth,
          minInterest,
          sinceDays,
          limit,
        });
        return {
          found: rows.length,
          scope: slug,
          reads: rows.map((r) => ({
            title: r.item_title,
            url: r.item_url,
            source: r.feed_title,
            depth: r.read_mode,
            interest: r.interest_score,
            readAt: r.read_at,
            brief: r.brief,
          })),
        };
      },
    }),

    storeMemory: tool({
      description:
        `Store important information to the active agent's persistent memory for future recall${agentLabel}. Use for decisions, patterns, insights, preferences, and lessons learned.`,
      inputSchema: z.object({
        content: z
          .string()
          .describe(
            "Memory content. Format: 'Brief title. Context and details. Impact/outcome.'"
          ),
        type: z
          .enum([
            "Decision",
            "Pattern",
            "Insight",
            "Preference",
            "Style",
            "Habit",
            "Context",
          ])
          .default("Context"),
        tags: z
          .array(z.string())
          .describe(
            "Tags for categorization. The active agent tag is added automatically."
          ),
        importance: z
          .number()
          .min(0)
          .max(1)
          .default(0.7)
          .describe("0.5-0.7 minor, 0.7-0.9 significant, 0.9+ critical"),
      }),
      execute: async ({ content, type, tags, importance }) => {
        const finalTags = Array.from(
          new Set([
            ...(tags || []),
            ...(primaryStoreTag ? [primaryStoreTag] : []),
          ])
        );

        // AutoMem's write endpoint is POST /memory — an earlier /store path
        // was 404'ing silently, which made storeMemory return { success:
        // false } without any useful error message.
        const data = (await autoMemFetch("/memory", {
          method: "POST",
          body: JSON.stringify({
            content,
            type,
            tags: finalTags,
            importance,
            confidence: 0.9,
          }),
        })) as { memory_id?: string } | null;

        if (!data?.memory_id) {
          return { success: false, error: "Failed to store memory" };
        }

        return { success: true, memoryId: data.memory_id, scope: slug };
      },
    }),
  };
}
