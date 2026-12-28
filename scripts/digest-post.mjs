#!/usr/bin/env node
/**
 * Run one digest post outside the server, for previews and tuning.
 *
 *   DATA_DIR=/path/to/data node scripts/digest-post.mjs --config digest.json [--dry-run]
 *   DATA_DIR=/path/to/data node scripts/digest-post.mjs --job 12 --dry-run
 *
 * --config  JSON file with a feeds:digest_post config
 * --job     read the config from a scheduled_jobs row instead
 * --dry-run generate and print the post; write nothing (no file, no ledger)
 * --print   also print the post content after a real write
 * --now     ISO timestamp to treat as "now"
 *
 * Run from the repo root so config/models.json and @/ imports resolve.
 */

import { readFileSync } from "node:fs";
import { register } from "node:module";

function opt(name) {
  const args = process.argv.slice(2);
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  if (hit) return hit.slice(name.length + 3);
  const i = args.indexOf(`--${name}`);
  if (i !== -1 && args[i + 1] && !args[i + 1].startsWith("--")) return args[i + 1];
  return undefined;
}

const flag = (name) => process.argv.includes(`--${name}`);
const configPath = opt("config");
const jobId = opt("job");
if (!configPath && !jobId) {
  console.error("usage: node scripts/digest-post.mjs (--config FILE | --job ID) [--dry-run] [--print] [--now ISO]");
  process.exit(2);
}
if (!process.env.DATA_DIR) {
  console.error("DATA_DIR is required");
  process.exit(2);
}

register("./test-ts-loader.mjs", import.meta.url);
const { getDb } = await import("../lib/db.ts");
const { parseDigestPostConfig } = await import("../plugins/feeds/lib/digest-config.ts");
const { runDigestPost } = await import("../plugins/feeds/lib/digest-posts.ts");

let raw;
if (configPath) {
  raw = JSON.parse(readFileSync(configPath, "utf-8"));
} else {
  const row = getDb()
    .prepare("SELECT job_type, config FROM scheduled_jobs WHERE id = ?")
    .get(Number(jobId));
  if (!row) throw new Error(`no scheduled job ${jobId}`);
  if (row.job_type !== "feeds:digest_post") throw new Error(`job ${jobId} is ${row.job_type}`);
  raw = JSON.parse(row.config);
}

const config = parseDigestPostConfig(raw);
const now = opt("now") ? new Date(opt("now")) : undefined;
const dryRun = flag("dry-run");
const result = await runDigestPost(config, {
  now,
  dryRun,
  log: (line) => console.error(`[digest-post] ${line}`),
});

const { content, ...summary } = result;
console.log(JSON.stringify(summary, null, 2));
if (content && (dryRun || flag("print") || result.status === "rejected")) {
  console.log(`\n${content}`);
}
process.exit(result.status === "rejected" ? 1 : 0);
