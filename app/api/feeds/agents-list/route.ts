/**
 * List agents for the feeds admin panel. Includes feeds_enabled flag so the
 * UI can disable "Run research" on agents that haven't opted in.
 *
 *   GET /api/feeds/agents-list
 */

import { getApiSession } from "@/lib/api-auth";
import { canManageFeeds, requireFeedsRead } from "@/lib/feeds-auth";
import { listAgents } from "@/lib/agents";

export async function GET(request: Request) {
  const session = await getApiSession(request);
  const denied = requireFeedsRead(session);
  if (denied) return denied;

  const agents = listAgents(
    canManageFeeds(session) ? {} : { userId: session!.userId },
  ).map((a) => ({
    slug: a.slug,
    name: a.name,
    scope: a.scope,
    emoji: a.emoji,
    feeds_enabled: a.feeds_enabled,
    active: a.active,
  }));
  return Response.json({ agents });
}
