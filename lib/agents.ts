/**
 * Agent DB layer.
 *
 * Source of truth lives on the filesystem under DATA_DIR/context/agents/<slug>/.
 * The `agents` table in the DB is a thin synced cache that gives FK targets
 * to feeds, notes, and other downstream tables.
 *
 * `syncAgents()` walks the filesystem and upserts the cache. Folders absent
 * from disk get soft-deleted (active = 0); folders that return flip back to
 * active = 1. Cascade-deletes happen only on explicit admin action, never
 * from sync — this prevents accidental data loss when a folder is misplaced.
 */

import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { appConfig } from "@/config/app";
import { getDb } from "@/lib/db";

export type AgentScope = "shared" | "user";

export type DbAgent = {
  slug: string;
  name: string;
  scope: AgentScope;
  owner_id: number | null;
  /** JSON array of user ids a user-scoped agent is also shared with. */
  shared_with: string | null;
  emoji: string | null;
  accent_color: string | null;
  feeds_enabled: number;
  active: number;
  synced_at: string;
};

function agentsDir(): string {
  return join(appConfig.paths.dataDir, "context", "agents");
}

// Minimal frontmatter parser that matches the one in lib/context.ts.
// Kept local to avoid pulling lib/context.ts into the DB layer.
function parseFrontmatter(raw: string): Record<string, string> {
  const match = raw.match(/^---\n([\s\S]*?)\n---\n?[\s\S]*$/);
  if (!match) return {};
  const meta: Record<string, string> = {};
  for (const line of match[1].split("\n")) {
    const idx = line.indexOf(":");
    if (idx > 0) {
      meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }
  return meta;
}

// Accept several truthy spellings so a user editing identity.md by hand
// isn't tripped up by `feeds: true` vs `feeds: enabled`.
function isFeedsEnabled(value: string | undefined): boolean {
  if (!value) return false;
  const v = value.toLowerCase().trim();
  return v === "enabled" || v === "true" || v === "yes" || v === "on" || v === "1";
}

function readFolderMeta(folderPath: string): { scope: AgentScope; ownerId: number | null; sharedWith: number[] } {
  const metaPath = join(folderPath, "meta.json");
  if (!existsSync(metaPath)) return { scope: "shared", ownerId: null, sharedWith: [] };
  try {
    const raw = JSON.parse(readFileSync(metaPath, "utf-8")) as {
      scope?: string;
      ownerId?: number | null;
      sharedWith?: unknown;
    };
    return {
      scope: raw.scope === "user" ? "user" : "shared",
      ownerId: typeof raw.ownerId === "number" ? raw.ownerId : null,
      sharedWith: Array.isArray(raw.sharedWith) ? raw.sharedWith.filter((n): n is number => Number.isInteger(n)) : [],
    };
  } catch {
    return { scope: "shared", ownerId: null, sharedWith: [] };
  }
}

function deriveName(identityRaw: string, slug: string): string {
  const meta = parseFrontmatter(identityRaw);
  if (meta.name) return meta.name;
  return slug.charAt(0).toUpperCase() + slug.slice(1);
}

export type SyncAgentsResult = {
  upserted: number;
  deactivated: number;
  reactivated: number;
};

/**
 * Walk context/agents/, upsert each folder into the agents cache table.
 * Folders not present on disk are soft-deleted (active = 0). Folders that
 * return after absence are reactivated. Idempotent.
 */
export function syncAgents(): SyncAgentsResult {
  const db = getDb();
  const dir = agentsDir();

  // Enumerate agent folders on disk.
  const onDisk: string[] = [];
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      try {
        if (statSync(full).isDirectory()) onDisk.push(name);
      } catch {
        /* skip unreadable entries */
      }
    }
  }

  const upsertStmt = db.prepare(`
    INSERT INTO agents (slug, name, scope, owner_id, shared_with, emoji, accent_color, feeds_enabled, active, synced_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
    ON CONFLICT(slug) DO UPDATE SET
      name = excluded.name,
      scope = excluded.scope,
      owner_id = excluded.owner_id,
      shared_with = excluded.shared_with,
      emoji = excluded.emoji,
      accent_color = excluded.accent_color,
      feeds_enabled = excluded.feeds_enabled,
      active = 1,
      synced_at = excluded.synced_at
  `);

  const wasInactiveStmt = db.prepare(
    "SELECT 1 AS hit FROM agents WHERE slug = ? AND active = 0",
  );

  let upserted = 0;
  let reactivated = 0;

  const txn = db.transaction((slugs: string[]) => {
    for (const slug of slugs) {
      const folderPath = join(dir, slug);
      const identityPath = join(folderPath, "identity.md");

      let emoji: string | null = null;
      let accentColor: string | null = null;
      let feedsEnabled = 0;
      let name = slug.charAt(0).toUpperCase() + slug.slice(1);

      if (existsSync(identityPath)) {
        try {
          const raw = readFileSync(identityPath, "utf-8");
          const meta = parseFrontmatter(raw);
          emoji = meta.emoji || null;
          accentColor = meta.accentColor || null;
          feedsEnabled = isFeedsEnabled(meta.feeds) ? 1 : 0;
          name = deriveName(raw, slug);
        } catch {
          /* fall through with defaults */
        }
      }

      const { scope, ownerId, sharedWith } = readFolderMeta(folderPath);
      const wasInactive = wasInactiveStmt.get(slug) as { hit: number } | undefined;

      upsertStmt.run(slug, name, scope, ownerId, sharedWith.length ? JSON.stringify(sharedWith) : null, emoji, accentColor, feedsEnabled);
      upserted++;
      if (wasInactive) reactivated++;
    }
  });

  txn(onDisk);

  // Soft-delete: anything currently active but not on disk.
  let deactivated = 0;
  if (onDisk.length === 0) {
    deactivated = db
      .prepare("UPDATE agents SET active = 0, synced_at = datetime('now') WHERE active = 1")
      .run().changes;
  } else {
    const placeholders = onDisk.map(() => "?").join(",");
    deactivated = db
      .prepare(
        `UPDATE agents SET active = 0, synced_at = datetime('now')
         WHERE active = 1 AND slug NOT IN (${placeholders})`,
      )
      .run(...onDisk).changes;
  }

  return { upserted, deactivated, reactivated };
}

/** Get a single agent record by slug, or null if absent. */
export function getAgent(slug: string): DbAgent | null {
  return (
    (getDb().prepare("SELECT * FROM agents WHERE slug = ?").get(slug) as
      | DbAgent
      | undefined) || null
  );
}

/**
 * Normalize a human-typed agent reference to slug form: trimmed, lowercased,
 * internal whitespace collapsed to single hyphens. "Community Builder" =>
 * "community-builder", "Entrepreneur" => "entrepreneur".
 */
export function normalizeAgentSlug(input: string): string {
  return input.trim().toLowerCase().replace(/\s+/g, "-");
}

/**
 * Resolve an agent from a possibly-imperfect reference. Tries the exact slug
 * first (preserves existing behavior), then the normalized form. This lets API
 * callers pass display-case names ("Entrepreneur", "Community Builder") without
 * a 404 — the canonical record (and its real `.slug`) comes back either way.
 */
export function resolveAgent(input: string): DbAgent | null {
  if (!input) return null;
  return getAgent(input) || getAgent(normalizeAgentSlug(input));
}

/**
 * List agent records. By default, only active ones. With a userId, also
 * filters out other users' user-scoped agents (shared agents are always
 * visible).
 */
export function listAgents(opts: {
  includeInactive?: boolean;
  userId?: number;
} = {}): DbAgent[] {
  const conditions: string[] = [];
  const vals: unknown[] = [];
  if (!opts.includeInactive) conditions.push("active = 1");
  if (opts.userId !== undefined) {
    conditions.push(
      "(scope = 'shared' OR owner_id = ? OR EXISTS (SELECT 1 FROM json_each(COALESCE(agents.shared_with, '[]')) WHERE value = ?))",
    );
    vals.push(opts.userId, opts.userId);
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  return getDb()
    .prepare(`SELECT * FROM agents ${where} ORDER BY name`)
    .all(...vals) as DbAgent[];
}
