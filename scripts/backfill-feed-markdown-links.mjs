#!/usr/bin/env node
// Re-derive feed_items.content_markdown for items whose stored markdown has
// links or emphasis glued to neighboring words, or unencoded parens in link
// URLs (reader bug fixed alongside this script). content_html isn't stored, so each
// affected item is re-fetched; only content_markdown is replaced, and only
// when the new extraction is good and not much shorter than the old one.
//
// Usage (from the repo root; dry run unless --apply):
//   DATA_DIR=<data dir> /usr/bin/node scripts/backfill-feed-markdown-links.mjs [--apply]
//     [--limit N] [--days N] [--ids 1,2,3] [--delay-ms 750]

import Database from "better-sqlite3";
import { register } from "node:module";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};
const apply = flag("--apply");
const limit = Number(option("--limit", "0")) || 0;
const days = Number(option("--days", "0")) || 0;
const delayMs = Number(option("--delay-ms", "750"));
const ids = option("--ids", "")
  .split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isInteger(value) && value > 0);

const dataDir = process.env.DATA_DIR || join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const dbPath = join(dataDir, "agents.db");
const db = new Database(dbPath, { readonly: !apply, fileMustExist: true });

// A word character touching a link's `[` (not an image's `![`) or its closing `)`.
const GLUED_BEFORE = /[\p{L}\p{N}]\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/u;
const GLUED_AFTER = /(?<!!)\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)[\p{L}\p{N}]/u;
const PAREN_URL = /\]\(https?:\/\/[^\s)]*\([^\s)]*\)/;
// Single-star emphasis touching a letter on either side (`had*heard*of`).
const GLUED_EMPHASIS = /\p{L}\*(?![*\s])\p{L}[^*\n]*?[^\s*]\*(?!\*)|(?<![*\p{L}])\*(?![*\s])\p{L}[^*\n]*?[^\s*]\*\p{L}/u;

function markdownNeedsRepair(markdown) {
  if (!markdown) return false;
  return (
    GLUED_BEFORE.test(markdown) ||
    GLUED_AFTER.test(markdown) ||
    PAREN_URL.test(markdown) ||
    GLUED_EMPHASIS.test(markdown)
  );
}

const where = ["content_markdown IS NOT NULL", "url LIKE 'http%'"];
const params = [];
if (ids.length > 0) {
  where.push(`id IN (${ids.map(() => "?").join(",")})`);
  params.push(...ids);
}
if (days > 0) {
  where.push("fetched_at >= datetime('now', ?)");
  params.push(`-${days} days`);
}
const rows = db
  .prepare(
    `SELECT id, url, content_markdown FROM feed_items WHERE ${where.join(" AND ")} ORDER BY id DESC`,
  )
  .all(...params);
let affected = rows.filter((row) => markdownNeedsRepair(row.content_markdown));
const totalAffected = affected.length;
if (limit > 0) affected = affected.slice(0, limit);

console.log(
  `${dbPath}: ${rows.length} item(s) with markdown, ${totalAffected} need repair` +
    (limit > 0 ? `, processing ${affected.length}` : ""),
);

if (!apply) {
  for (const row of affected.slice(0, 20)) console.log(`  would refetch ${row.id} ${row.url}`);
  if (affected.length > 20) console.log(`  … and ${affected.length - 20} more`);
  console.log("dry run; pass --apply to re-fetch and rewrite content_markdown");
  db.close();
  process.exit(0);
}

register("./test-ts-loader.mjs", import.meta.url);
const { fetchAndExtract } = await import("../plugins/feeds/lib/reader.ts");
const update = db.prepare("UPDATE feed_items SET content_markdown = ? WHERE id = ?");
const counts = { updated: 0, skipped: 0, failed: 0 };
for (const row of affected) {
  try {
    const article = await fetchAndExtract(row.url);
    const fresh = article.bodyMarkdown || "";
    if (article.paywalled || article.quality !== "good" || fresh.length < row.content_markdown.length * 0.8) {
      counts.skipped++;
      console.log(`skip ${row.id}: ${article.paywalled ? "paywalled" : article.quality}, ${fresh.length} vs ${row.content_markdown.length} chars`);
    } else {
      update.run(fresh, row.id);
      counts.updated++;
      console.log(`ok   ${row.id}${markdownNeedsRepair(fresh) ? " (still flagged: source HTML glues it)" : ""}`);
    }
  } catch (error) {
    counts.failed++;
    console.log(`fail ${row.id}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
}
console.log(`updated ${counts.updated}, skipped ${counts.skipped}, failed ${counts.failed}`);
db.close();
