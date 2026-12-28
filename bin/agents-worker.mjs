#!/usr/bin/env node
/**
 * agents-worker — pulls background jobs from a Stranger Agents instance and runs them.
 *
 *   STRANGER_AGENTS_URL=http://127.0.0.1:3017 \
 *   STRANGER_AGENTS_WORKER_KEY=fg_... \        # admin key with scope jobs:worker
 *   WORKER_CAPABILITIES=claude,exec \
 *   WORKER_CONCURRENCY=claude=3,exec=2 \
 *   node bin/agents-worker.mjs [--once]
 *
 * Every flag has an env twin (see worker/lib/config.mjs and docs/jobs.md).
 */
import { loadConfig } from "../worker/lib/config.mjs";
import { Worker } from "../worker/lib/worker.mjs";

const config = loadConfig();
if (!config.key) {
  console.error("[worker] STRANGER_AGENTS_WORKER_KEY (or --key) is required: an admin API key with scope jobs:worker");
  process.exit(2);
}
if (!config.capabilities.length) {
  console.error("[worker] WORKER_CAPABILITIES is empty");
  process.exit(2);
}

const worker = new Worker(config);
process.on("SIGTERM", () => void worker.shutdown("SIGTERM"));
process.on("SIGINT", () => void worker.shutdown("SIGINT"));
await worker.run();
process.exit(0);
