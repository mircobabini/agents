import { getDb } from "@/lib/db";

export function acquireLock(
  name: string,
  owner: string,
  ttlMs: number,
): boolean {
  const now = new Date();
  return (
    getDb()
      .prepare(
        `INSERT INTO scheduler_locks (name, owner, acquired_at, expires_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           owner = excluded.owner,
           acquired_at = excluded.acquired_at,
           expires_at = excluded.expires_at
         WHERE scheduler_locks.expires_at <= excluded.acquired_at`,
      )
      .run(
        name,
        owner,
        now.toISOString(),
        new Date(now.getTime() + ttlMs).toISOString(),
      ).changes === 1
  );
}

export function releaseLock(name: string, owner: string) {
  getDb()
    .prepare("DELETE FROM scheduler_locks WHERE name = ? AND owner = ?")
    .run(name, owner);
}

export function lockRetryAfter(name: string): number {
  const row = getDb()
    .prepare("SELECT expires_at FROM scheduler_locks WHERE name = ?")
    .get(name) as { expires_at: string } | undefined;
  return Math.max(
    1,
    Math.ceil((new Date(row?.expires_at || 0).getTime() - Date.now()) / 1000),
  );
}
