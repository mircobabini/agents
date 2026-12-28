/**
 * Generate the weekly reading digest for one or all feeds_enabled agents.
 * Freshness-gated (7-day default per agent); pass force=true to override.
 *
 *   POST /api/feeds/weekly-digest
 *     { agentSlug?, force?, windowDays? }
 *
 * If `agentSlug` is omitted, generates for every active feeds_enabled agent.
 */

import { getApiSession } from "@/lib/api-auth";
import { requireCapability } from "@/lib/admin";
import { generateAgentDigest, generateAllAgentDigests } from "@/lib/agent-digest";
import { isFeatureEnabled } from "@/lib/features";

export async function POST(request: Request) {
  const session = await getApiSession(request);
  const denied = requireCapability(session, "manage_feeds");
  if (denied) return denied;
  if (!isFeatureEnabled("feeds.weekly_digest")) {
    return Response.json({ ok: false, error: "Weekly reading digest is off (Settings → Features)" }, { status: 404 });
  }

  const body = (await request.json().catch(() => ({}))) as {
    agentSlug?: string;
    force?: boolean;
    windowDays?: number;
  };

  try {
    if (body.agentSlug) {
      const result = await generateAgentDigest({
        agentSlug: body.agentSlug,
        force: body.force,
        windowDays: body.windowDays,
      });
      return Response.json({ ok: result.ok, results: [result] });
    }
    const results = await generateAllAgentDigests({
      force: body.force,
      windowDays: body.windowDays,
    });
    return Response.json({
      ok: results.every((r) => r.ok),
      results,
    });
  } catch (e) {
    return Response.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 400 },
    );
  }
}
