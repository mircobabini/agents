/**
 * Refresh INTERESTS.md for one or all feeds_enabled agents.
 * Freshness-gated (7-day default); pass force=true to override.
 *
 *   POST /api/feeds/refresh-interests
 *     { agentSlug?, force?, windowDays? }
 *
 * If `agentSlug` is omitted, refreshes every active feeds_enabled agent.
 */

import { getApiSession } from "@/lib/api-auth";
import { requireCapability } from "@/lib/admin";
import {
  refreshAgentInterests,
  refreshAllAgentInterests,
} from "@/lib/agent-interests";

export async function POST(request: Request) {
  const session = await getApiSession(request);
  const denied = requireCapability(session, "manage_feeds");
  if (denied) return denied;

  const body = (await request.json().catch(() => ({}))) as {
    agentSlug?: string;
    force?: boolean;
    windowDays?: number;
  };

  try {
    if (body.agentSlug) {
      const result = await refreshAgentInterests({
        agentSlug: body.agentSlug,
        force: body.force,
        windowDays: body.windowDays,
      });
      return Response.json({ ok: result.ok, results: [result] });
    }
    const results = await refreshAllAgentInterests({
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
