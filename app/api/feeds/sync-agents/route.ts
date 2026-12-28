/**
 * Manual sync of the agents cache table from the filesystem.
 * Useful after editing context/agents/<slug>/identity.md by hand
 * (e.g. flipping `feeds: enabled` on/off) without restarting the service.
 *
 *   POST /api/feeds/sync-agents
 */

import { getApiSession } from "@/lib/api-auth";
import { requireCapability } from "@/lib/admin";
import { syncAgents } from "@/lib/agents";

export async function POST(request: Request) {
  const session = await getApiSession(request);
  const denied = requireCapability(session, "manage_feeds");
  if (denied) return denied;

  const result = syncAgents();
  return Response.json({ ok: true, ...result });
}
