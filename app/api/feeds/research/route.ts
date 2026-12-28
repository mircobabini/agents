/**
 * DEPRECATED endpoint. Kept as a thin alias around the new reading model
 * so any old clients don't 404. Prefer:
 *
 *   POST /api/feeds/process — single item at a given depth
 *   POST /api/feeds/run     — full skim/read/deep cron-style pass
 */

import { getApiSession } from "@/lib/api-auth";
import { requireCapability } from "@/lib/admin";
import { runForAgent, runForAllAgents } from "@/plugins/feeds/lib/reading";

export async function POST(request: Request) {
  const session = await getApiSession(request);
  const denied = requireCapability(session, "manage_feeds");
  if (denied) return denied;

  const body = (await request.json().catch(() => ({}))) as {
    agentSlug?: string;
    all?: boolean;
    maxItems?: number;
    maxItemsPerAgent?: number;
  };

  if (body.all) {
    const runs = await runForAllAgents({ skim: body.maxItemsPerAgent });
    return Response.json({ ok: true, deprecated: true, runs });
  }
  if (!body.agentSlug) {
    return Response.json({ error: "Body must include agentSlug, or all: true" }, { status: 400 });
  }
  try {
    const result = await runForAgent({ agentSlug: body.agentSlug, skim: body.maxItems });
    return Response.json({ ok: true, deprecated: true, ...result });
  } catch (e) {
    return Response.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}
