import { getApiSession } from "@/lib/api-auth";
import { pushFeatureOn, vapidConfig } from "@/lib/push/config";
import { isPushServiceEndpoint } from "@/lib/push/send";
import { buildPushDeviceCookie, clearPushDeviceCookie } from "@/lib/push/cookie";
import { deleteSubscription, hasSubscription, parseSubscription, saveSubscription } from "@/lib/push/store";
import { ensurePushWatcher } from "@/lib/push/watcher";

const notFound = () => Response.json({ error: "Not found" }, { status: 404 });

/** Whether push is set up here, the key a device subscribes with, and (with ?endpoint=) whether that device is subscribed. */
export async function GET(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  if (!pushFeatureOn()) return notFound();
  ensurePushWatcher();
  const cfg = vapidConfig();
  const endpoint = new URL(request.url).searchParams.get("endpoint");
  return Response.json({
    configured: !!cfg,
    publicKey: cfg?.publicKey ?? null,
    subscribed: endpoint ? hasSubscription(session.userId, endpoint) : undefined,
  });
}

/** Save this device's subscription. */
export async function POST(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  if (!pushFeatureOn()) return notFound();
  if (!vapidConfig()) return Response.json({ error: "Push isn't set up on this server" }, { status: 409 });
  let body: { subscription?: unknown };
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  const sub = parseSubscription(body.subscription);
  if (!sub || !isPushServiceEndpoint(sub.endpoint)) return Response.json({ error: "Not a push subscription from a supported browser" }, { status: 400 });
  const saved = saveSubscription(session.userId, sub, request.headers.get("user-agent"));
  if (!saved.ok) return Response.json({ error: "This push subscription belongs to another account" }, { status: 409 });
  ensurePushWatcher();
  return Response.json({ ok: true }, { headers: { "Set-Cookie": buildPushDeviceCookie(saved.deviceId) } });
}

/** Forget this device's subscription; works with the flag off too, so a device can always clean up. */
export async function DELETE(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  let body: { endpoint?: unknown };
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  if (typeof body.endpoint !== "string") return Response.json({ error: "endpoint is required" }, { status: 400 });
  const removed = deleteSubscription(session.userId, body.endpoint);
  ensurePushWatcher();
  return Response.json({ ok: true, removed }, { headers: { "Set-Cookie": clearPushDeviceCookie() } });
}
