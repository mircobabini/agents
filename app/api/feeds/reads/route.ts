/**
 * Agent reading history API.
 *
 *   GET /api/feeds/reads?agent=<slug>&q=<query>&source=<source>&depth=<mode>
 */

import { getApiSession } from "@/lib/api-auth";
import { canAccessAgentForFeeds, requireFeedsRead } from "@/lib/feeds-auth";
import { getAgentReadNotes, searchAgentReads } from "@/lib/feeds";
import { getAgent } from "@/lib/agents";

function numericParam(
  params: URLSearchParams,
  name: string,
  integer = false,
): number | undefined {
  const value = params.get(name);
  if (value === null) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return undefined;
  return integer ? Math.trunc(parsed) : parsed;
}

export async function GET(request: Request) {
  const session = await getApiSession(request);
  const denied = requireFeedsRead(session);
  if (denied) return denied;

  const url = new URL(request.url);
  const agentSlug = url.searchParams.get("agent");
  if (!agentSlug) return Response.json({ error: "Missing ?agent=<slug>" }, { status: 400 });
  const agent = getAgent(agentSlug);
  if (!agent || !canAccessAgentForFeeds(agent, session)) {
    return Response.json({ error: `Unknown agent: ${agentSlug}` }, { status: 404 });
  }

  const depth = url.searchParams.get("depth");
  const reads = searchAgentReads({
    agentSlug,
    query: url.searchParams.get("q") || undefined,
    source: url.searchParams.get("source") || undefined,
    depth: depth === "skim" || depth === "read" || depth === "deep" ? depth : undefined,
    minInterest: numericParam(url.searchParams, "minInterest"),
    sinceDays: numericParam(url.searchParams, "sinceDays", true),
    limit: numericParam(url.searchParams, "limit", true),
  });
  const notesByItem = getAgentReadNotes(agentSlug, reads.map((read) => read.feed_item_id));

  return Response.json({
    agentSlug,
    reads: reads.map((read) => ({
      ...read,
      notes: notesByItem.get(read.feed_item_id) ?? {
        summary: null,
        take: null,
        highlights: [],
      },
    })),
  });
}
