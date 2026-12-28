#!/usr/bin/env node
/**
 * run-feeds.mjs — refresh feeds, then run skim → read → deep passes
 * across every feeds_enabled agent. Cron-runnable.
 *
 * Budget is GLOBAL, not per-agent. Defaults:
 *   --skim=30  total skims across all agents per run
 *   --read=6   total reads
 *   --deep=2   total deep reads
 *
 * Why global: the original per-agent model multiplied work by agent
 * count (3 agents × 30 skims = 90 calls per run), blew past the
 * /api/feeds/run 5-min connection timeout, and would scale even worse
 * as more agents opt into feeds. A flat per-run cost is easier to
 * reason about and budget for.
 *
 * Fair distribution: the global budget is split across feeds_enabled
 * agents as evenly as possible (integer split + remainder). Fractional
 * remainders rotate hourly so no agent permanently loses a slot —
 * matters at sub-hour cron cadences where a daily rotation would mean
 * the "shorted" agent gets zero deep-reads for every tick that day.
 *
 * Each agent's slice is sent as a separate POST to /api/feeds/run,
 * which keeps individual HTTP requests well under the 300s proxy
 * timeout even when one agent has a lot to chew through.
 *
 * Usage:
 *   STRANGER_AGENTS_URL=http://127.0.0.1:3018 \
 *   STRANGER_AGENTS_API_KEY=fg_... \
 *   node scripts/run-feeds.mjs [--skim=30] [--read=6] [--deep=2] [--watch=1]
 *                              [--refresh-only] [--no-refresh]
 *
 * Budgets can also come from env vars (handy in cron):
 *   STRANGER_AGENTS_FEEDS_SKIM, STRANGER_AGENTS_FEEDS_READ, STRANGER_AGENTS_FEEDS_DEEP,
 *   STRANGER_AGENTS_FEEDS_WATCH (YouTube watches; keep low — each can take ~2 min
 *   and every agent's slice must finish inside the proxy timeout)
 *
 * Exit 0 on overall success, 1 on fatal API error. Per-item errors are
 * logged but do not fail the run.
 */

const URL = process.env.STRANGER_AGENTS_URL || "http://127.0.0.1:3018";
const KEY = process.env.STRANGER_AGENTS_API_KEY || "";

const args = process.argv.slice(2);
function flag(name, def = null) {
  const eqIdx = args.findIndex((a) => a.startsWith(`--${name}=`));
  if (eqIdx >= 0) return args[eqIdx].slice(name.length + 3);
  const i = args.indexOf(`--${name}`);
  if (i >= 0 && args[i + 1] && !args[i + 1].startsWith("--")) return args[i + 1];
  if (args.includes(`--${name}`)) return true;
  return def;
}

// Budget flags fall back to env vars (cron-friendly) then defaults.
const skimTotal = parseInt(
  flag("skim", process.env.STRANGER_AGENTS_FEEDS_SKIM || "30"),
  10,
);
const readTotal = parseInt(
  flag("read", process.env.STRANGER_AGENTS_FEEDS_READ || "6"),
  10,
);
const deepTotal = parseInt(
  flag("deep", process.env.STRANGER_AGENTS_FEEDS_DEEP || "2"),
  10,
);
const readingListTotal = parseInt(
  flag("reading-list", process.env.STRANGER_AGENTS_FEEDS_READING_LIST || "9"),
  10,
);
const watchTotal = parseInt(
  flag("watch", process.env.STRANGER_AGENTS_FEEDS_WATCH || "1"),
  10,
);
const refreshOnly = !!flag("refresh-only", false);
const noRefresh = !!flag("no-refresh", false);
// INTERESTS.md refresh pass — freshness-gated server-side (7d). Safe to
// run on every cron tick; the API only does work for stale agents.
const refreshInterests = !!flag(
  "refresh-interests",
  process.env.STRANGER_AGENTS_FEEDS_REFRESH_INTERESTS === "1" || false,
);
const refreshInterestsForce = !!flag(
  "refresh-interests-force",
  process.env.STRANGER_AGENTS_FEEDS_REFRESH_INTERESTS_FORCE === "1" || false,
);
// Weekly reading digest — freshness-gated server-side (7d), same shape as
// the INTERESTS.md refresh above. Off by default; opt in explicitly.
const weeklyDigest = !!flag(
  "weekly-digest",
  process.env.STRANGER_AGENTS_FEEDS_WEEKLY_DIGEST === "1" || false,
);
const weeklyDigestForce = !!flag(
  "weekly-digest-force",
  process.env.STRANGER_AGENTS_FEEDS_WEEKLY_DIGEST_FORCE === "1" || false,
);

if (!KEY) {
  console.error("[run-feeds] STRANGER_AGENTS_API_KEY not set");
  process.exit(1);
}

async function api(method, path, body) {
  const opts = {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` },
  };
  if (body !== undefined) opts.body = JSON.stringify(body);
  const res = await fetch(`${URL}${path}`, opts);
  const text = await res.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} ${method} ${path}: ${text.slice(0, 200)}`);
    err.status = res.status;
    err.body = parsed;
    throw err;
  }
  return parsed;
}

function ts() { return new Date().toISOString(); }

async function refresh() {
  console.log(`[${ts()}] [run-feeds] refresh start`);
  const r = await api("POST", "/api/feeds/refresh", {});
  console.log(
    `[${ts()}] [run-feeds] refresh done — feedsRefreshed=${r.feedsRefreshed} itemsInserted=${r.itemsInserted} errors=${r.errors}`,
  );
}

/**
 * Split a global budget across N slots as evenly as possible. The
 * `rotation` parameter (a day index) shifts which slots get the +1
 * remainders so over time every slot averages the same share.
 *
 * splitBudget(30, 3, 0) -> [10, 10, 10]
 * splitBudget(7, 3, 0)  -> [3, 2, 2]
 * splitBudget(7, 3, 1)  -> [2, 3, 2]
 * splitBudget(2, 3, 0)  -> [1, 1, 0]
 * splitBudget(2, 3, 1)  -> [0, 1, 1]
 */
function splitBudget(total, slots, rotation = 0) {
  if (slots <= 0) return [];
  const base = Math.floor(total / slots);
  const extras = total - base * slots;
  const out = new Array(slots).fill(base);
  for (let i = 0; i < extras; i++) {
    out[(rotation + i) % slots] += 1;
  }
  return out;
}

async function run() {
  // List feeds_enabled active agents and split the global budget across them.
  const listResp = await api("GET", "/api/feeds/agents-list");
  const agents = (listResp.agents || []).filter(
    (a) => a.feeds_enabled === 1 && a.active === 1,
  );
  if (agents.length === 0) {
    console.log(`[${ts()}] [run-feeds] run done — no feeds_enabled agents`);
    return;
  }

  // Stable rotation index based on hour, so remainder slots rotate often
  // enough to be fair at sub-hour cron cadences (15min, 1h).
  const hour = Math.floor(Date.now() / 3_600_000);
  const skimSplit = splitBudget(skimTotal, agents.length, hour);
  const readSplit = splitBudget(readTotal, agents.length, hour);
  const deepSplit = splitBudget(deepTotal, agents.length, hour);
  const rlSplit = splitBudget(readingListTotal, agents.length, hour);
  const watchSplit = splitBudget(watchTotal, agents.length, hour);

  console.log(
    `[${ts()}] [run-feeds] run start budget=${skimTotal}/${readTotal}/${deepTotal} (rl=${readingListTotal}, watch=${watchTotal}) across ${agents.length} agent(s)`,
  );
  for (let i = 0; i < agents.length; i++) {
    console.log(
      `[${ts()}] [run-feeds]   plan ${agents[i].slug}: skim=${skimSplit[i]} read=${readSplit[i]} deep=${deepSplit[i]} rl=${rlSplit[i]} watch=${watchSplit[i]}`,
    );
  }

  for (let i = 0; i < agents.length; i++) {
    const a = agents[i];
    const skim = skimSplit[i];
    const read = readSplit[i];
    const deep = deepSplit[i];
    const readingList = rlSplit[i];
    const watch = watchSplit[i];
    if (skim === 0 && read === 0 && deep === 0 && readingList === 0 && watch === 0) {
      console.log(`[${ts()}] [run-feeds]   ${a.slug}: skipped (zero budget this run)`);
      continue;
    }
    try {
      const resp = await api("POST", "/api/feeds/run", {
        agentSlug: a.slug,
        skim,
        read,
        deep,
        readingList,
        watch,
      });
      for (const agentRun of resp.runs || []) {
        const passLine = (agentRun.passes || [])
          .map((p) => `${p.depth}=${p.itemsProcessed}/${p.itemsConsidered}(${p.itemsErrored}err)`)
          .join(" ");
        console.log(`[${ts()}] [run-feeds]   ${agentRun.agentSlug}: ${passLine}`);
        for (const pass of agentRun.passes || []) {
          for (const item of pass.results || []) {
            if (item.status === "error") {
              console.error(
                `[${ts()}] [run-feeds]     error: ${agentRun.agentSlug} ${pass.depth} item ${item.itemId} — ${item.error}`,
              );
            } else if (item.status === "ok" && item.interest !== undefined) {
              console.log(
                `[${ts()}] [run-feeds]     ok: ${agentRun.agentSlug} ${pass.depth} item ${item.itemId} interest=${item.interest.toFixed(1)}`,
              );
            }
          }
        }
      }
    } catch (e) {
      // Per-agent failures shouldn't take down the whole run.
      console.error(`[${ts()}] [run-feeds] agent ${a.slug} failed: ${e.message}`);
    }
  }
  console.log(`[${ts()}] [run-feeds] run done`);
}

async function runInterestsRefresh() {
  console.log(`[${ts()}] [run-feeds] interests refresh start (force=${refreshInterestsForce})`);
  try {
    const r = await api("POST", "/api/feeds/refresh-interests", {
      force: refreshInterestsForce,
    });
    for (const result of r.results || []) {
      const tail = result.error ? ` — ${result.error}` : result.reason ? ` — ${result.reason}` : "";
      console.log(
        `[${ts()}] [run-feeds]   interests ${result.agentSlug}: ${result.status}${tail}`,
      );
    }
  } catch (e) {
    console.error(`[${ts()}] [run-feeds] interests refresh failed: ${e.message}`);
  }
}

async function runWeeklyDigest() {
  console.log(`[${ts()}] [run-feeds] weekly digest start (force=${weeklyDigestForce})`);
  try {
    const r = await api("POST", "/api/feeds/weekly-digest", {
      force: weeklyDigestForce,
    });
    for (const result of r.results || []) {
      const tail = result.error ? ` — ${result.error}` : result.reason ? ` — ${result.reason}` : "";
      console.log(
        `[${ts()}] [run-feeds]   digest ${result.agentSlug}: ${result.status}${tail}`,
      );
    }
  } catch (e) {
    console.error(`[${ts()}] [run-feeds] weekly digest failed: ${e.message}`);
  }
}

(async () => {
  try {
    if (!noRefresh) await refresh();
    if (!refreshOnly) await run();
    if (refreshInterests) await runInterestsRefresh();
    if (weeklyDigest) await runWeeklyDigest();
    process.exit(0);
  } catch (e) {
    console.error(`[${ts()}] [run-feeds] FATAL: ${e.message}`);
    if (e.body) console.error(JSON.stringify(e.body, null, 2));
    process.exit(1);
  }
})();
