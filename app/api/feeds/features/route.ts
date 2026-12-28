/**
 * Feed item features API — ingest and inspect per-agent featured-link signals.
 *
 *   POST /api/feeds/features { agentSlug, features: [...] }
 *   GET  /api/feeds/features?agent=<slug>&limit=N
 */

import { requireCapability } from "@/lib/admin";
import { canAccessAgentForFeeds, requireFeedsRead } from "@/lib/feeds-auth";
import { getApiSession } from "@/lib/api-auth";
import { getAgent } from "@/lib/agents";
import {
  listFeedItemFeatures,
  upsertFeedItemFeatures,
  type FeedItemFeatureInput,
} from "@/lib/feeds";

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
  const parsedLimit = parseInt(url.searchParams.get("limit") || "100", 10);
  const limit = Number.isNaN(parsedLimit) ? 100 : parsedLimit;
  return Response.json({
    agentSlug,
    features: listFeedItemFeatures({ agentSlug, limit }),
  });
}

export async function POST(request: Request) {
  const session = await getApiSession(request);
  const denied = requireCapability(session, "manage_feeds");
  if (denied) return denied;

  const body = (await request.json()) as {
    agentSlug?: string;
    features?: FeedItemFeatureInput[];
  };
  if (!body.agentSlug || !Array.isArray(body.features)) {
    return Response.json(
      { error: "Body must include agentSlug and features" },
      { status: 400 },
    );
  }
  if (!getAgent(body.agentSlug)) {
    return Response.json({ error: `Unknown agent: ${body.agentSlug}` }, { status: 404 });
  }
  if (body.features.length > 500) {
    return Response.json({ error: "features is capped at 500 items" }, { status: 400 });
  }
  const invalid = body.features.some(
    (feature) =>
      !feature ||
      typeof feature.url !== "string" ||
      !feature.url ||
      typeof feature.post_url !== "string" ||
      !feature.post_url ||
      typeof feature.featured_at !== "string" ||
      !feature.featured_at,
  );
  if (invalid) {
    return Response.json(
      { error: "Each feature requires url, post_url, and featured_at" },
      { status: 400 },
    );
  }
  const result = upsertFeedItemFeatures({
    agentSlug: body.agentSlug,
    features: body.features,
  });
  return Response.json({ ok: true, ...result });
}
