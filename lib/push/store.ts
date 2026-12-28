/** Per-user Web Push subscriptions (one per device). */
import { randomUUID } from "node:crypto";
import { getDb } from "@/lib/db";

export type PushSubscriptionRow = { endpoint: string; user_id: number; p256dh: string; auth: string; fail_count?: number; retry_after?: string | null };

export type PushSubscriptionInput = { endpoint: string; keys: { p256dh: string; auth: string } };

/** First wait after a failed send; it doubles with each failure in a row, up to BACKOFF_MAX_MS. */
export const BACKOFF_BASE_MS = 60_000;
export const BACKOFF_MAX_MS = 6 * 60 * 60_000;

/** How long a subscription may keep failing with 401/403 before it's dropped. */
export const AUTH_FAILURE_PRUNE_MS = 30 * 86_400_000;

/** A browser's PushSubscription.toJSON(), or null when it isn't one. */
export function parseSubscription(value: unknown): PushSubscriptionInput | null {
  if (!value || typeof value !== "object") return null;
  const v = value as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  if (typeof v.endpoint !== "string" || typeof v.keys?.p256dh !== "string" || typeof v.keys?.auth !== "string") return null;
  let url: URL;
  try { url = new URL(v.endpoint); } catch { return null; }
  if (url.protocol !== "https:" || v.endpoint.length > 2048) return null;
  if (v.keys.p256dh.length > 200 || v.keys.auth.length > 100) return null;
  return { endpoint: v.endpoint, keys: { p256dh: v.keys.p256dh, auth: v.keys.auth } };
}

export type SaveResult = { ok: true; deviceId: string } | { ok: false };

/**
 * Save this device's subscription for the user. An endpoint someone else
 * already holds moves only when the request carries the same keys, which only
 * the browser holding that subscription has (another person signing in on
 * the same browser); knowing the endpoint alone isn't enough.
 */
export function saveSubscription(userId: number, sub: PushSubscriptionInput, userAgent: string | null): SaveResult {
  const db = getDb();
  const ua = userAgent?.slice(0, 300) ?? null;
  return db.transaction((): SaveResult => {
    const row = db.prepare("SELECT user_id, p256dh, auth, device_id FROM push_subscriptions WHERE endpoint = ?").get(sub.endpoint) as
      { user_id: number; p256dh: string; auth: string; device_id: string | null } | undefined;
    if (!row) {
      const deviceId = randomUUID();
      db.prepare("INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth, user_agent, device_id) VALUES (?, ?, ?, ?, ?, ?)")
        .run(sub.endpoint, userId, sub.keys.p256dh, sub.keys.auth, ua, deviceId);
      return { ok: true, deviceId };
    }
    if (row.user_id === userId) {
      const deviceId = row.device_id ?? randomUUID();
      db.prepare("UPDATE push_subscriptions SET p256dh = ?, auth = ?, user_agent = ?, device_id = ? WHERE endpoint = ?")
        .run(sub.keys.p256dh, sub.keys.auth, ua, deviceId, sub.endpoint);
      return { ok: true, deviceId };
    }
    if (row.p256dh !== sub.keys.p256dh || row.auth !== sub.keys.auth) return { ok: false };
    const deviceId = randomUUID();
    db.prepare("UPDATE push_subscriptions SET user_id = ?, user_agent = ?, device_id = ?, failing_since = NULL, created_at = strftime('%Y-%m-%d %H:%M:%f', 'now') WHERE endpoint = ?")
      .run(userId, ua, deviceId, sub.endpoint);
    return { ok: true, deviceId };
  })();
}

export function deleteSubscription(userId: number, endpoint: string): boolean {
  return getDb().prepare("DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?").run(userId, endpoint).changes > 0;
}

/** Sign-out: drop the subscription of the device that carries this cookie value. */
export function deleteDeviceSubscription(deviceId: string): boolean {
  return getDb().prepare("DELETE FROM push_subscriptions WHERE device_id = ?").run(deviceId).changes > 0;
}

/** Drop a subscription the push service says is gone. */
export function pruneSubscription(endpoint: string): void {
  getDb().prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(endpoint);
}

export function listSubscriptions(userId: number): PushSubscriptionRow[] {
  return getDb().prepare("SELECT endpoint, user_id, p256dh, auth, fail_count, retry_after FROM push_subscriptions WHERE user_id = ?").all(userId) as PushSubscriptionRow[];
}

export function hasSubscription(userId: number, endpoint: string): boolean {
  return !!getDb().prepare("SELECT 1 FROM push_subscriptions WHERE user_id = ? AND endpoint = ?").get(userId, endpoint);
}

export function usersWithSubscriptions(): number[] {
  return (getDb().prepare("SELECT DISTINCT user_id FROM push_subscriptions").all() as Array<{ user_id: number }>).map((r) => r.user_id);
}

export function markSent(endpoint: string): void {
  getDb().prepare("UPDATE push_subscriptions SET last_sent_at = strftime('%Y-%m-%d %H:%M:%f', 'now'), failing_since = NULL, fail_count = 0, retry_after = NULL WHERE endpoint = ?").run(endpoint);
}

/** Still waiting out its backoff, so this send skips it. */
export function inBackoff(sub: Pick<PushSubscriptionRow, "retry_after">, now = Date.now()): boolean {
  return !!sub.retry_after && Date.parse(sub.retry_after) > now;
}

/** The wait after `failures` failed sends in a row, or the push service's Retry-After when that is longer. */
export function backoffMs(failures: number, retryAfterMs: number | null = null): number {
  const exp = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1));
  return Math.min(BACKOFF_MAX_MS, Math.max(exp, retryAfterMs ?? 0));
}

/** Record a failed send (any answer but 404/410) and hold the subscription back. */
export function noteFailure(endpoint: string, retryAfterMs: number | null = null, now = Date.now()): void {
  const db = getDb();
  const row = db.prepare("SELECT fail_count FROM push_subscriptions WHERE endpoint = ?").get(endpoint) as { fail_count: number } | undefined;
  if (!row) return;
  const failures = row.fail_count + 1;
  db.prepare("UPDATE push_subscriptions SET fail_count = ?, retry_after = ? WHERE endpoint = ?")
    .run(failures, new Date(now + backoffMs(failures, retryAfterMs)).toISOString(), endpoint);
}

/** Note a 401/403; true once it has kept failing for AUTH_FAILURE_PRUNE_MS and was dropped. */
export function noteAuthFailure(endpoint: string, now = Date.now()): boolean {
  const db = getDb();
  db.prepare("UPDATE push_subscriptions SET failing_since = COALESCE(failing_since, ?) WHERE endpoint = ?").run(new Date(now).toISOString(), endpoint);
  const row = db.prepare("SELECT failing_since FROM push_subscriptions WHERE endpoint = ?").get(endpoint) as { failing_since: string | null } | undefined;
  if (!row?.failing_since || now - Date.parse(row.failing_since) < AUTH_FAILURE_PRUNE_MS) return false;
  pruneSubscription(endpoint);
  return true;
}
