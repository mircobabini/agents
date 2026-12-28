#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import { loadDeploymentConfig } from "../src/config/load-config.js";
import { loadEnv } from "../src/env.js";

loadEnv();

const args = parseArgs(process.argv.slice(2));
const deploymentId = process.env.STRANGER_AGENTS_GATEWAY_DEPLOYMENT || "local";
const config = loadDeploymentConfig(deploymentId);
const dbPath = config.history?.db_path;
if (!dbPath) {
  console.error("history.db_path missing from deployment config");
  process.exit(2);
}

// Unit name + systemd scope come from deployment config (config.service.{unit,scope}),
// overridable per-run via --service/--scope or STRANGER_AGENTS_GATEWAY_SERVICE. Deployments
// may run system units (needing sudo) or --user units.
const SERVICE = args.service || config.service?.unit || process.env.STRANGER_AGENTS_GATEWAY_SERVICE || "agents-gateway";
const SCOPE = args.system ? "system" : args.user ? "user" : config.service?.scope || "user";
const systemctl = (verb) =>
  SCOPE === "system"
    ? ["sudo", ["systemctl", verb, SERVICE]]
    : ["systemctl", ["--user", verb, SERVICE]];

const MAX_WAIT_MS = (args["max-wait"] ?? 60) * 1000;
const POLL_INTERVAL_MS = (args["poll-interval"] ?? 2) * 1000;
const STALE_AFTER_MS = (args["stale-after"] ?? 300) * 1000;
const FORCE = !!args.force;
const CHECK_ONLY = !!args.check;

const db = new Database(dbPath, { readonly: true });

function snapshot() {
  const rows = db
    .prepare(
      "SELECT thread_ts, channel_id, workspace, last_check_at, started_at FROM watched_threads WHERE status = 'processing'",
    )
    .all();
  const now = Date.now();
  const fresh = [];
  const stale = [];
  for (const r of rows) {
    const lastCheck = r.last_check_at ? Date.parse(r.last_check_at + "Z") : 0;
    const ageMs = now - lastCheck;
    if (lastCheck && ageMs <= STALE_AFTER_MS) fresh.push({ ...r, ageSec: Math.round(ageMs / 1000) });
    else stale.push({ ...r, ageSec: lastCheck ? Math.round(ageMs / 1000) : null });
  }
  return { fresh, stale, total: rows.length };
}

function printSnapshot(label, snap) {
  console.log(`[${label}] processing rows: total=${snap.total} fresh=${snap.fresh.length} stale=${snap.stale.length}`);
  for (const r of snap.fresh) console.log(`  fresh   thread=${r.thread_ts} channel=${r.channel_id} age=${r.ageSec}s`);
  for (const r of snap.stale) console.log(`  stale   thread=${r.thread_ts} channel=${r.channel_id} age=${r.ageSec ?? "n/a"}s`);
}

const initial = snapshot();
printSnapshot("initial", initial);

if (CHECK_ONLY) {
  db.close();
  process.exit(initial.fresh.length === 0 ? 0 : 1);
}

if (initial.fresh.length > 0) {
  const deadline = Date.now() + MAX_WAIT_MS;
  console.log(`waiting up to ${MAX_WAIT_MS / 1000}s for in-flight work to drain (poll every ${POLL_INTERVAL_MS / 1000}s)`);
  while (Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);
    const snap = snapshot();
    if (snap.fresh.length === 0) {
      console.log("drained");
      break;
    }
    console.log(`still busy: ${snap.fresh.length} fresh row(s), ${Math.max(0, Math.round((deadline - Date.now()) / 1000))}s left`);
  }

  const final = snapshot();
  if (final.fresh.length > 0 && !FORCE) {
    printSnapshot("timeout", final);
    console.error("aborting restart: in-flight work did not drain. Re-run with --force to restart anyway.");
    db.close();
    process.exit(1);
  }
  if (final.fresh.length > 0 && FORCE) {
    console.warn(`forcing restart with ${final.fresh.length} fresh row(s) still in flight; orphan placeholder messages may result`);
  }
}

db.close();

console.log(`restarting ${SERVICE} via ${SCOPE} systemd`);
const [restartCmd, restartArgs] = systemctl("restart");
const result = spawnSync(restartCmd, restartArgs, { stdio: "inherit" });
if (result.status !== 0) {
  console.error(`systemctl exited with status ${result.status}`);
  process.exit(result.status ?? 1);
}

await sleep(2000);
const [activeCmd, activeArgs] = systemctl("is-active");
const verify = spawnSync(activeCmd, activeArgs, { encoding: "utf8" });
const active = (verify.stdout || "").trim();
console.log(`post-restart status: ${active}`);
process.exit(active === "active" ? 0 : 1);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      out[key] = true;
    } else {
      const num = Number(next);
      out[key] = Number.isFinite(num) && next.match(/^-?\d+(\.\d+)?$/) ? num : next;
      i++;
    }
  }
  return out;
}
