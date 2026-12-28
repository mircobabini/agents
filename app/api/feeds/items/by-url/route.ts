/**
 * Feed item lookup by URL — lets readers open a linked article in-app.
 *
 *   GET /api/feeds/items/by-url?url=<encoded>&agent=<slug>[,<slug>...]
 *     — { item } for the first agent (in the order given) whose feeds,
 *       reads, or reading list hold an item with that url or final_url
 *       (normalized: scheme, www., trailing slash, query, fragment);
 *       404 { item: null } when none does.
 */

import { getApiSession } from "@/lib/api-auth";
import { canAccessAgentForFeeds, requireFeedsRead } from "@/lib/feeds-auth";
import { findFeedItemByUrl } from "@/lib/feeds";
import { getAgent } from "@/lib/agents";

const MAX_URL_LENGTH = 4096;
const MAX_AGENTS = 8;

export async function GET(request: Request) {
  const session = await getApiSession(request);
  const denied = requireFeedsRead(session);
  if (denied) return denied;

  const params = new URL(request.url).searchParams;
  const target = (params.get("url") || "").trim();
  if (!target) return Response.json({ error: "Missing ?url=" }, { status: 400 });
  if (target.length > MAX_URL_LENGTH) {
    return Response.json({ error: "URL too long" }, { status: 400 });
  }
  const agentSlugs = [
    ...new Set(
      params
        .getAll("agent")
        .flatMap((value) => value.split(","))
        .map((slug) => slug.trim())
        .filter(Boolean),
    ),
  ].slice(0, MAX_AGENTS);
  if (agentSlugs.length === 0) {
    return Response.json({ error: "Missing ?agent=<slug>" }, { status: 400 });
  }
  for (const slug of agentSlugs) {
    const agent = getAgent(slug);
    if (!agent || !canAccessAgentForFeeds(agent, session)) {
      return Response.json({ error: `Unknown agent: ${slug}` }, { status: 404 });
    }
  }

  const item = findFeedItemByUrl({ url: target, agentSlugs });
  if (!item) return Response.json({ item: null }, { status: 404 });
  return Response.json({ item });
}
