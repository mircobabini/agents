/** Web Push subscriptions, one row per device. No runtime imports so db.ts can call it. */
import type Database from "better-sqlite3";

export function ensurePushSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      user_agent TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      last_sent_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id);
  `);
  const cols = db.prepare("PRAGMA table_info(push_subscriptions)").all() as Array<{ name: string }>;
  // Matches the browser's push-device cookie, so sign-out can drop this device's row.
  if (!cols.some((c) => c.name === "device_id")) db.exec("ALTER TABLE push_subscriptions ADD COLUMN device_id TEXT");
  // Set on the first 401/403 from the push service, cleared by a delivery.
  if (!cols.some((c) => c.name === "failing_since")) db.exec("ALTER TABLE push_subscriptions ADD COLUMN failing_since TEXT");
  // Failed sends in a row and when the next send may go out (backoff); a delivery clears both.
  if (!cols.some((c) => c.name === "fail_count")) db.exec("ALTER TABLE push_subscriptions ADD COLUMN fail_count INTEGER NOT NULL DEFAULT 0");
  if (!cols.some((c) => c.name === "retry_after")) db.exec("ALTER TABLE push_subscriptions ADD COLUMN retry_after TEXT");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_push_subscriptions_device ON push_subscriptions(device_id)");
}
