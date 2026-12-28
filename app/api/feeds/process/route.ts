/**
 * Process one item at a specific depth (skim / read / deep).
 *
 *   POST /api/feeds/process  { agentSlug, itemId, depth }
 *
 * Direct UI / chat reads target this — typically with depth=deep when a
 * human asks the agent to read something.
 */

import { getApiSession } from "@/lib/api-auth";
import { requireCapability } from "@/lib/admin";
import { processItem } from "@/plugins/feeds/lib/reading";

export async function POST(request: Request) {
  const session = await getApiSession(request);
  const denied = requireCapability(session, "manage_feeds");
  if (denied) return denied;

  const body = (await request.json()) as {
    agentSlug?: string;
    itemId?: number;
    depth?: "skim" | "read" | "deep";
    force?: boolean;
  };
  if (!body.agentSlug || !body.itemId || !body.depth) {
    return Response.json(
      { error: "Body must include agentSlug, itemId, depth" },
      { status: 400 },
    );
  }
  if (!["skim", "read", "deep"].includes(body.depth)) {
    return Response.json({ error: "depth must be skim | read | deep" }, { status: 400 });
  }

  const result = await processItem({
    agentSlug: body.agentSlug,
    itemId: body.itemId,
    depth: body.depth,
    force: body.force === true,
  });
  // "skipped" is an outcome (thin / paywalled / empty content), not a failure —
  // the UI surfaces a friendly notice instead of an error banner.
  const httpStatus =
    result.status === "ok" || result.status === "skipped" ? 200 : 400;
  return Response.json(result, { status: httpStatus });
}
