/**
 * Aggregated feeds stats across all active feeds_enabled agents.
 * Powers the dashboard stats widget.
 *
 *   GET /api/feeds/stats?activityLimit=60
 */

import { getApiSession } from "@/lib/api-auth";
import { requireCapability } from "@/lib/admin";
import { getFeedsStats } from "@/lib/feeds";

export async function GET(request: Request) {
  const session = await getApiSession(request);
  const denied = requireCapability(session, "manage_feeds");
  if (denied) return denied;

  const url = new URL(request.url);
  const activityLimit = parseInt(url.searchParams.get("activityLimit") || "60", 10);

  const stats = getFeedsStats({ activityLimit });
  return Response.json(stats);
}
