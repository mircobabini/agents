#!/usr/bin/env node
// One-time backfill: bound oversized tool payloads in already-persisted messages.
// Usage: /usr/bin/node --experimental-strip-types scripts/backfill-bound-tool-parts.mjs [--dry-run] [--min-bytes 50000]
import Database from "better-sqlite3";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { boundToolPartsForPersistence } from "../lib/context-compaction.ts";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const minBytesIdx = args.indexOf("--min-bytes");
const minBytes = minBytesIdx >= 0 ? Number(args[minBytesIdx + 1]) : 50_000;

const dataDir = process.env.DATA_DIR || join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const dbPath = join(dataDir, "agents.db");
const db = new Database(dbPath);

const rows = db.prepare("SELECT id, thread_id, LENGTH(parts) AS bytes, parts FROM messages WHERE LENGTH(parts) > ?").all(minBytes);
console.log(`${rows.length} message(s) over ${minBytes} bytes in ${dbPath}`);

const update = db.prepare("UPDATE messages SET parts = ? WHERE id = ?");
let changed = 0;
for (const row of rows) {
  let parts;
  try {
    parts = JSON.parse(row.parts);
  } catch {
    console.warn(`skip ${row.id}: unparseable parts`);
    continue;
  }
  if (!Array.isArray(parts)) continue;
  const bounded = boundToolPartsForPersistence(parts);
  if (bounded === parts) continue;
  const next = JSON.stringify(bounded);
  console.log(`${row.thread_id}/${row.id}: ${row.bytes} -> ${next.length} bytes`);
  if (!dryRun) update.run(next, row.id);
  changed++;
}
console.log(`${dryRun ? "[dry-run] would bound" : "bounded"} ${changed} message(s)`);
