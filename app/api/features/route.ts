/**
 * Feature flags API (lib/features.ts).
 *
 * GET   /api/features — every feature with its effective state (any signed-in user;
 *                       the client hides UI for features that are off)
 * PATCH /api/features — admin: { id, enabled: true | false | null } (null resets
 *                       to the default)
 */

import { getApiSession } from "@/lib/api-auth";
import { requireAdminResponse } from "@/lib/admin";
import { getFeatureStates, setFeatureOverride } from "@/lib/features";
import { PUSH_FEATURE } from "@/lib/push/config";
import { ensurePushWatcher } from "@/lib/push/watcher";

export async function GET(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  return Response.json({ features: getFeatureStates() });
}

export async function PATCH(request: Request) {
  const session = await getApiSession(request);
  const denied = requireAdminResponse(session);
  if (denied) return denied;

  const body = (await request.json().catch(() => ({}))) as { id?: string; enabled?: boolean | null };
  if (!body.id || (body.enabled !== null && typeof body.enabled !== "boolean")) {
    return Response.json({ error: "id and enabled (boolean or null) are required" }, { status: 400 });
  }
  if (!setFeatureOverride(body.id, body.enabled, session!.email)) {
    return Response.json({ error: "Unknown feature" }, { status: 404 });
  }
  // Push listens on the inbox only while its flag is on; start or stop it now.
  if (body.id === PUSH_FEATURE) ensurePushWatcher();
  return Response.json({ features: getFeatureStates() });
}
