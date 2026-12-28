/** Send a Web Push message to every device a person subscribed, pruning ones the push service says are gone. */
import webpush from "web-push";
import { vapidConfig } from "@/lib/push/config";
import { inBackoff, listSubscriptions, markSent, noteAuthFailure, noteFailure, pruneSubscription, type PushSubscriptionRow } from "@/lib/push/store";

/** What the service worker shows: no message bodies, only the chat title and a short reason. */
export type PushPayload = { title: string; body: string; tag: string; threadId: string; badge: number };

/** Hosts of the browser push services; the server only ever posts to these. */
const PUSH_HOSTS = ["fcm.googleapis.com", "android.googleapis.com", "updates.push.services.mozilla.com", "push.services.mozilla.com", "web.push.apple.com", "notify.windows.com"];

export function isPushServiceEndpoint(endpoint: string): boolean {
  let url: URL;
  try { url = new URL(endpoint); } catch { return false; }
  // URL drops a default :443, so any port left is a non-standard one.
  if (url.protocol !== "https:" || url.port !== "" || url.username || url.password) return false;
  return PUSH_HOSTS.some((h) => url.hostname === h || url.hostname.endsWith(`.${h}`));
}

type Sender = (sub: PushSubscriptionRow, body: string) => Promise<unknown>;

const webPushSender: Sender = (sub, body) => {
  const cfg = vapidConfig();
  if (!cfg) return Promise.reject(new Error("VAPID keys are not set"));
  return webpush.sendNotification(
    { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
    body,
    { vapidDetails: { subject: cfg.subject, publicKey: cfg.publicKey, privateKey: cfg.privateKey }, TTL: 12 * 60 * 60, urgency: "high" },
  );
};

let defaultSender: Sender = webPushSender;

/** Swap the sender (tests); null restores Web Push. */
export function setPushSender(sender: Sender | null): void {
  defaultSender = sender ?? webPushSender;
}

/** Retry-After (seconds or an HTTP date) from a push service's answer, in ms. */
export function retryAfterMs(headers: unknown, now = Date.now()): number | null {
  const raw = headers && typeof headers === "object" ? (headers as Record<string, unknown>)["retry-after"] : undefined;
  if (typeof raw !== "string" || !raw.trim()) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(raw);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/**
 * Send to each of the person's devices. 404/410 drop the subscription at once.
 * Any other failure backs the subscription off (doubling from a minute up to
 * six hours, or the service's Retry-After) so a bad one isn't hit on every
 * push; a delivery clears it. 401/403 mean the push service refused our VAPID
 * credentials: after a key change or a config slip that hits every device at
 * once, so they only drop a subscription that has kept failing for 30 days.
 */
export async function sendPush(userId: number, payload: PushPayload, send: Sender = defaultSender): Promise<{ sent: number; pruned: number; skipped: number }> {
  const body = JSON.stringify(payload);
  let sent = 0;
  let pruned = 0;
  let skipped = 0;
  await Promise.all(listSubscriptions(userId).map(async (sub) => {
    if (!isPushServiceEndpoint(sub.endpoint)) { pruneSubscription(sub.endpoint); pruned++; return; }
    if (inBackoff(sub)) { skipped++; return; }
    try {
      await send(sub, body);
      markSent(sub.endpoint);
      sent++;
    } catch (err) {
      const { statusCode: code, headers } = err as { statusCode?: number; headers?: unknown };
      if (code === 404 || code === 410) { pruneSubscription(sub.endpoint); pruned++; return; }
      if ((code === 401 || code === 403) && noteAuthFailure(sub.endpoint)) { pruned++; return; }
      noteFailure(sub.endpoint, retryAfterMs(headers));
      console.warn(code === 401 || code === 403 ? `[push] push service refused our VAPID credentials (${code})` : `[push] send failed (${code ?? "network error"})`);
    }
  }));
  return { sent, pruned, skipped };
}
