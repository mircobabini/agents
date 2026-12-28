// Member usage view: config defaults, relative pace normalization, per-user Claude cache,
// SQLite activity isolation, invited-outsider gating, and usage alerts.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
import type { SpendSeries, UsageSnapshot } from "../lib/admin-usage.ts";

register("../scripts/test-ts-loader.mjs", import.meta.url);

const tmp = mkdtempSync(join(tmpdir(), "member-usage-test-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.GOOGLE_ALLOWED_DOMAINS = "example.com";
process.env.STRANGER_AGENTS_FEATURES = "sessions.claude_account,dashboard.usage_spend";
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-member-usage-0123456789abcdef";
process.env.STRANGER_AGENTS_SECRET_KEY = "test-secret-key-for-member-usage-0123456789";

after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const {
  collectUserClaudeQuota,
  defaultUsageConfig,
  invalidateUsageCache,
  invalidateUserClaudeCache,
  normalizeUsageConfig,
  writeUsageConfig,
} = await import("../lib/admin-usage" + ".ts");

const {
  buildRelativePoolSeries,
  buildSharedQuotaCards,
  collectMemberAppUsage,
  getMemberUsageSnapshot,
} = await import("../lib/member-usage" + ".ts");

const { computeMemberUsageAlert } = await import("../lib/usage-alerts" + ".ts");
const { getDb } = await import("../lib/db" + ".ts");
const { saveClaudeAccountToken } = await import("../lib/claude-account" + ".ts");

function makeBaseAdminSnapshot(days: string[]): UsageSnapshot {
  return {
    generated_at: new Date().toISOString(),
    cached: false,
    days_count: 7,
    subs: {
      claude: {
        weekly_pct: 88,
        weekly_resets_at: "2026-12-10T00:00:00Z",
        five_hour_pct: 92,
        five_hour_resets_at: "2026-12-07T22:00:00Z",
        scoped: [],
        plan: "Admin Secret Plan",
        overage: { enabled: true, used_usd: 15, limit_usd: 50, pct: 30 },
        stale: false,
        error: null,
      },
      codex: {
        weekly_pct: 24,
        weekly_resets_at: "2026-12-11T00:00:00Z",
        five_hour_pct: 12,
        five_hour_resets_at: "2026-12-07T20:00:00Z",
        plan: "team",
        as_of: "2026-12-07T16:50:00Z",
        credits: { has_credits: true, unlimited: false, balance: 123.45 },
        stale: false,
        error: null,
      },
      google: {
        today_tokens: 1000,
        today_usd_equiv: 4.5,
        five_hour_tokens: 1000,
        five_hour_usd_equiv: 4.5,
        five_hour_pct: 15,
        five_hour_resets_at: "2026-12-07T20:00:00Z",
        five_hour_usd_cap: 40,
        week_tokens: 5000,
        week_usd_equiv: 18.25,
        mtd_tokens: 9000,
        mtd_usd_equiv: 30,
        period_tokens: 5000,
        week_calls: 10,
        mtd_calls: 20,
        weekly_pct: 32,
        weekly_resets_at: "2026-12-12T00:00:00Z",
        weekly_usd_cap: 250,
        weekly_token_budget: null,
        estimated: false,
        quota_as_of: "2026-12-07T16:55:00Z",
        scoped: [{ name: "Partner (weekly)", pct: 10, resets_at: "2026-12-12T00:00:00Z" }],
        daily_tokens: [0, 0, 0, 0, 0, 0, 1000],
        by_model: [{ model: "gemini-4-neon", tokens: 5000, usd_equiv: 18.25, calls: 10 }],
        plan: "AI Ultra",
        sources: ["Antigravity quota"],
        stale: false,
        error: null,
      },
      grok: {
        monthly_used_usd: 851.23,
        monthly_limit_usd: 2001.45,
        pct: 42.5,
        period_end: "2026-12-31T23:59:59Z",
        weekly: { pct: 18, ends_at: "2026-12-14T00:00:00Z" },
        stale: false,
        error: null,
      },
      kimi: {
        weekly_used: 30,
        weekly_limit: 100,
        weekly_remaining: 70,
        pct: 30,
        weekly_resets_at: "2026-12-12T00:00:00Z",
        five_hour_pct: 5,
        five_hour_used: 5,
        five_hour_limit: 100,
        five_hour_resets_at: "2026-12-07T21:00:00Z",
        plan: "Code",
        stale: false,
        error: null,
      },
    },
    daily: {
      days,
      totals_by_day: [10, 10, 10, 10, 10, 10, 20],
      series: {
        openrouter: {
          key: "openrouter",
          label: "OpenRouter",
          color: "#8b5cf6",
          usd: [10, 10, 10, 10, 10, 10, 20],
          today_usd: 20,
          week_usd: 80,
          period_usd: 80,
          mtd_usd: 80,
          source: "activity",
          kind: "real",
          models: { "deepseek/deepseek-v4.1-flash": 60, "z-ai/glm-5.3": 20 },
        },
        openai_api: {
          key: "openai_api",
          label: "OpenAI API",
          color: "#22c55e",
          usd: [5, 5, 5, 5, 5, 5, 5],
          today_usd: 5,
          week_usd: 35,
          period_usd: 35,
          mtd_usd: 35,
          source: "api",
          kind: "real",
        },
      },
    },
    totals: {
      today_usd: 25,
      week_usd: 115,
      period_usd: 115,
      avg_daily_usd: 16.43,
      mtd_usd: 115,
      projected_month_usd: 450,
      subscriptions_monthly_usd: 100,
      all_in_mtd_usd: 215,
      all_in_projected_usd: 550,
    },
    openrouter_credits: { total: 500, used: 115, remaining: 385, pct_used: 23 },
    errors: [],
  };
}

test("normalizeUsageConfig defaults and preserves visibleToMembers", () => {
  const def = defaultUsageConfig();
  assert.equal(def.providers.claude.visibleToMembers, true);
  assert.equal(def.providers.codex.visibleToMembers, false);
  assert.equal(def.providers.google.visibleToMembers, false);
  assert.equal(def.providers.grok.visibleToMembers, false);
  assert.equal(def.providers.kimi.visibleToMembers, false);
  assert.equal(def.providers.openrouter.visibleToMembers, false);
  assert.equal(def.providers.anthropic_api.visibleToMembers, false);
  assert.equal(def.providers.openai_api.visibleToMembers, false);

  const normalized = normalizeUsageConfig({
    providers: {
      claude: { enabled: true, visibleToMembers: false },
      openrouter: { enabled: true, visibleToMembers: true },
      openai_api: { enabled: true, visibleToMembers: true },
      kimi: { enabled: true },
    },
  });
  assert.equal(normalized.providers.claude.visibleToMembers, false);
  assert.equal(normalized.providers.openrouter.visibleToMembers, true);
  assert.equal(normalized.providers.openai_api.visibleToMembers, true);
  assert.equal(normalized.providers.kimi.visibleToMembers, false);
});

test("buildRelativePoolSeries normalizes to peak, classifies pace levels, computes model shares, and strips USD", () => {
  const days = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07"];
  const makeSeries = (usd: Array<number | null>, models?: Record<string, number>): SpendSeries => ({
    key: "openrouter",
    label: "OpenRouter",
    color: "#8b5cf6",
    usd,
    today_usd: usd[usd.length - 1],
    week_usd: 99.99,
    period_usd: 99.99,
    mtd_usd: 199.99,
    source: "activity",
    kind: "real",
    models,
  });

  // Heavy: baseline avg = 10, today = 20 -> 2.0x -> heavy, peak = 20
  const heavy = buildRelativePoolSeries(
    makeSeries([10, 10, 10, 10, 10, 10, 20], { "deepseek/deepseek-v4.1-flash": 75, "z-ai/glm-5.3": 25 }),
    days,
  )!;
  assert.ok(heavy);
  assert.deepEqual(heavy.normalized, [50, 50, 50, 50, 50, 50, 100]);
  assert.equal(heavy.paceRatio, 2);
  assert.equal(heavy.paceLevel, "heavy");
  assert.deepEqual(heavy.topModels, [
    { model: "deepseek/deepseek-v4.1-flash", sharePct: 75 },
    { model: "z-ai/glm-5.3", sharePct: 25 },
  ]);

  const json = JSON.stringify(heavy);
  assert.equal(/usd|99\.99|199\.99|\$/.test(json), false);

  // Quiet (< 0.6), Normal (0.6..1.25), Busy (1.25..1.75)
  assert.equal(buildRelativePoolSeries(makeSeries([10, 10, 10, 10, 10, 10, 4]), days)?.paceLevel, "quiet");
  assert.equal(buildRelativePoolSeries(makeSeries([10, 10, 10, 10, 10, 10, 10]), days)?.paceLevel, "normal");
  assert.equal(buildRelativePoolSeries(makeSeries([10, 10, 10, 10, 10, 10, 15]), days)?.paceLevel, "busy");

  // All zero / all null returns null
  assert.equal(buildRelativePoolSeries(makeSeries([0, 0, null, 0, 0, 0, 0]), days), null);

  // Elapsed-day scaling in timeZone: midday (12:00 UTC) projects 10 -> 20 (2.0x heavy),
  // and early-morning (01:00 UTC) clamps to 0.25 floor so 2.5 -> 10 (1.0x normal).
  const midday = buildRelativePoolSeries(makeSeries([10, 10, 10, 10, 10, 10, 10]), days, {
    timeZone: "UTC",
    now: new Date("2026-12-07T12:00:00Z"),
  })!;
  assert.equal(midday.paceRatio, 2);
  assert.equal(midday.paceLevel, "heavy");

  const earlyMorning = buildRelativePoolSeries(makeSeries([10, 10, 10, 10, 10, 10, 2.5]), days, {
    timeZone: "UTC",
    now: new Date("2026-12-07T01:00:00Z"),
  })!;
  assert.equal(earlyMorning.paceRatio, 1);
  assert.equal(earlyMorning.paceLevel, "normal");
});

test("buildSharedQuotaCards respects visibleToMembers, hides empty providers, and strips dollar fields & errors", () => {
  const days = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07"];
  const snap = makeBaseAdminSnapshot(days);
  // Make codex all-null and put a secret error string on grok
  snap.subs.codex = { weekly_pct: null, weekly_resets_at: null, five_hour_pct: null, five_hour_resets_at: null, plan: null, as_of: null, credits: null, stale: true, error: "no Codex session usage" };
  snap.subs.grok.error = "token expired /home/botley/.pi";

  const cfg = normalizeUsageConfig({
    providers: {
      codex: { enabled: true, visibleToMembers: true },
      google: { enabled: true, visibleToMembers: false },
      grok: { enabled: true, visibleToMembers: true, monthlySubUsd: 997, planLabel: "SuperGrok" },
      kimi: { enabled: true, visibleToMembers: true },
    },
  });

  const cards = buildSharedQuotaCards(snap, cfg);
  assert.deepEqual(cards.map((c) => c.id), ["grok", "kimi"]);
  const serialized = JSON.stringify(cards);
  assert.equal(/usd|851\.23|2001\.45|997|token expired|\/home\/botley/i.test(serialized), false);
});

test("collectUserClaudeQuota isolates per-user tokens & cache, never falls back to local file, and strips overage USD", async () => {
  invalidateUsageCache();
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO users (id, email, name, role, tool_profile) VALUES (101, 'alice@example.com', 'Alice', 'member', 'team')").run();
  db.prepare("INSERT OR IGNORE INTO users (id, email, name, role, tool_profile) VALUES (102, 'bob@example.com', 'Bob', 'member', 'team')").run();
  db.prepare("INSERT OR IGNORE INTO users (id, email, name, role, tool_profile) VALUES (103, 'carol@example.com', 'Carol', 'member', 'team')").run();

  const aliceTok = `sk-ant-oat01-${"a".repeat(40)}`;
  const bobTok = `sk-ant-oat01-${"b".repeat(40)}`;
  saveClaudeAccountToken(101, aliceTok);
  saveClaudeAccountToken(102, bobTok);

  // Carol has no connected token -> never queries local file or another user's token
  let carolFetched = false;
  const carol = await collectUserClaudeQuota(103, {
    fetchUsage: async () => {
      carolFetched = true;
      return {};
    },
  });
  assert.equal(carolFetched, false);
  assert.equal(carol.connected, false);
  assert.equal(carol.featureEnabled, true);

  let aliceCalls = 0;
  let bobCalls = 0;
  const fakeFetch = async (_url: string | URL, init?: RequestInit) => {
    const auth = (init?.headers as Record<string, string>)?.Authorization || "";
    if (auth.includes(aliceTok)) {
      aliceCalls++;
      return {
        five_hour: { utilization: 18, resets_at: "2026-12-07T20:00:00Z" },
        seven_day: { utilization: 41, resets_at: "2026-12-11T00:00:00Z" },
        extra_usage: { is_enabled: true, used_credits: 1234, monthly_limit: 5000, utilization: 24.68 },
      };
    }
    bobCalls++;
    return {
      five_hour: { utilization: 77 },
      seven_day: { utilization: 65 },
    };
  };

  const a1 = await collectUserClaudeQuota(101, { fetchUsage: fakeFetch });
  const a2 = await collectUserClaudeQuota(101, { fetchUsage: fakeFetch });
  const b1 = await collectUserClaudeQuota(102, { fetchUsage: fakeFetch });

  assert.equal(aliceCalls, 1); // 2nd call hit per-user cache
  assert.equal(bobCalls, 1);
  assert.equal(a1.five_hour_pct, 18);
  assert.equal(a2.weekly_pct, 41);
  assert.deepEqual(a1.overage, { enabled: true, pct: 24.68 });
  assert.equal(/used_usd|limit_usd|12\.34/.test(JSON.stringify(a1)), false);
  assert.equal(b1.five_hour_pct, 77);

  invalidateUserClaudeCache(101);
  await collectUserClaudeQuota(101, { fetchUsage: fakeFetch });
  assert.equal(aliceCalls, 2);

  // When a forced retry fails later, prior good meters stay visible with stale/error and the cooldown blocks immediate retries.
  const realNow = Date.now;
  const nowMs = realNow() + 65_000;
  Date.now = () => nowMs;
  try {
    let failCalls = 0;
    const failingFetch = async () => {
      failCalls++;
      throw new Error("HTTP 429");
    };
    const errRes = await collectUserClaudeQuota(101, { force: true, fetchUsage: failingFetch });
    assert.equal(failCalls, 1);
    assert.equal(errRes.five_hour_pct, 18);
    assert.equal(errRes.weekly_pct, 41);
    assert.equal(errRes.stale, true);
    assert.equal(errRes.error, null);

    const retryWithinCooldown = await collectUserClaudeQuota(101, { force: true, fetchUsage: failingFetch });
    const cachedWithinTtl = await collectUserClaudeQuota(101, { fetchUsage: failingFetch });
    assert.equal(failCalls, 1);
    assert.equal(retryWithinCooldown.five_hour_pct, 18);
    assert.equal(cachedWithinTtl.error, null);
  } finally {
    Date.now = realNow;
    invalidateUserClaudeCache(101);
  }
});

test("collectMemberAppUsage returns strictly the caller's own in-app chat usage with SQLite UTC timestamps", () => {
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO users (id, email, name, role, tool_profile) VALUES (201, 'u201@example.com', 'U201', 'member', 'team')").run();
  db.prepare("INSERT OR IGNORE INTO users (id, email, name, role, tool_profile) VALUES (202, 'u202@example.com', 'U202', 'member', 'team')").run();

  const now = new Date("2026-12-07T17:00:00Z"); // 12:00 America/New_York
  // SQLite datetime('now') writes "YYYY-MM-DD HH:MM:SS" UTC. 2026-12-07 05:30:00 UTC is 00:30 NY on 2026-12-07.
  // 2026-12-07 04:30:00 UTC is 23:30 NY on 2026-12-06 (excluded from 1d view for 2026-12-07 NY).
  const todaySqliteUtc = "2026-12-07 05:30:00";
  const yesterdayNySqliteUtc = "2026-12-07 04:30:00";
  db.prepare("INSERT OR REPLACE INTO threads (id, user_id, title) VALUES ('t-201', 201, 'Mine')").run();
  db.prepare("INSERT OR REPLACE INTO threads (id, user_id, title) VALUES ('t-202', 202, 'Theirs')").run();
  db.prepare("INSERT OR REPLACE INTO messages (id, thread_id, role, parts, usage, created_at) VALUES (?, ?, 'assistant', '[]', ?, ?)").run(
    "m-201",
    "t-201",
    JSON.stringify({ model: "deepseek/deepseek-v4.1-flash", inputTokens: 1200, outputTokens: 300, cacheReadTokens: 100, cacheWriteTokens: 0 }),
    todaySqliteUtc,
  );
  db.prepare("INSERT OR REPLACE INTO messages (id, thread_id, role, parts, usage, created_at) VALUES (?, ?, 'assistant', '[]', ?, ?)").run(
    "m-201-yday",
    "t-201",
    JSON.stringify({ model: "deepseek/deepseek-v4.1-flash", inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 }),
    yesterdayNySqliteUtc,
  );
  db.prepare("INSERT OR REPLACE INTO messages (id, thread_id, role, parts, usage, created_at) VALUES (?, ?, 'assistant', '[]', ?, ?)").run(
    "m-202",
    "t-202",
    JSON.stringify({ model: "openai/gpt-6.1-terra", inputTokens: 99000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0 }),
    todaySqliteUtc,
  );

  const act1d = collectMemberAppUsage(201, 1, "America/New_York", now);
  assert.equal(act1d.totals.calls, 1);
  assert.equal(act1d.totals.inputTokens, 1200);
  assert.deepEqual(act1d.daily.days, ["2026-12-07"]);
  assert.deepEqual(act1d.daily.tokens, [1600]);
  assert.deepEqual(act1d.daily.calls, [1]);

  const act7d = collectMemberAppUsage(201, 7, "America/New_York", now);
  assert.equal(act7d.totals.calls, 2);
  assert.equal(act7d.totals.inputTokens, 1700);
  assert.equal(act7d.totals.outputTokens, 400);
  assert.equal(act7d.daily.calls.reduce((a, b) => a + b, 0), act7d.totals.calls);
  assert.equal(act7d.daily.tokens.reduce((a, b) => a + b, 0), 2200);
  assert.equal(act7d.byModel.length, 1);
  assert.equal(act7d.byModel[0].model, "deepseek/deepseek-v4.1-flash");
});

test("getMemberUsageSnapshot withholds sharedQuotas & relativePools from invited outsiders and fails closed on error", async () => {
  invalidateUsageCache();
  const db = getDb();
  db.prepare("INSERT OR REPLACE INTO users (id, email, name, role, tool_profile, invited) VALUES (301, 'teammate@example.com', 'Teammate', 'member', 'team', 0)").run();
  db.prepare("INSERT OR REPLACE INTO users (id, email, name, role, tool_profile, invited) VALUES (302, 'guest@outside.org', 'Guest', 'member', 'team', 1)").run();

  const cfg = await writeUsageConfig(
    normalizeUsageConfig({
      providers: {
        claude: { enabled: true, visibleToMembers: true },
        codex: { enabled: true, visibleToMembers: true },
        google: { enabled: true, visibleToMembers: false },
        grok: { enabled: true, visibleToMembers: true },
        kimi: { enabled: true, visibleToMembers: true },
        openrouter: { enabled: true, visibleToMembers: true },
        openai_api: { enabled: true, visibleToMembers: false },
      },
    }),
  );

  // Seed shared disk cache so getUsageSnapshot(userId: null) needs zero external network calls
  const days = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07"];
  writeFileSync(join(process.env.DATA_DIR!, "admin-usage-cache.json"), JSON.stringify(makeBaseAdminSnapshot(days)));

  const memberSnap = await getMemberUsageSnapshot({
    userId: 301,
    role: "member",
    days: 7,
    periodDays: 7,
    config: cfg,
    now: new Date("2026-12-07T23:59:59Z"),
  });
  assert.ok(memberSnap.sharedQuotas.length >= 2);
  assert.equal(memberSnap.sharedQuotas.some((c) => c.id === "google"), false); // visibleToMembers=false
  assert.deepEqual(memberSnap.relativePools.map((p) => p.key), ["openrouter"]); // openai_api visibleToMembers=false
  assert.equal(/\$|monthly_used_usd|all_in_mtd_usd|Admin Secret Plan/.test(JSON.stringify(memberSnap)), false);

  const guestSnap = await getMemberUsageSnapshot({ userId: 302, role: "member", days: 7, periodDays: 7, config: cfg });
  assert.deepEqual(guestSnap.sharedQuotas, []);
  assert.deepEqual(guestSnap.relativePools, []);
  assert.ok(guestSnap.claude);
  assert.equal(guestSnap.claude?.connected, false);

  const failClosedSnap = await getMemberUsageSnapshot({
    userId: 301,
    role: "member",
    days: 7,
    periodDays: 7,
    config: cfg,
    checkInvited: () => {
      throw new Error("DB locked");
    },
  });
  assert.deepEqual(failClosedSnap.sharedQuotas, []);
  assert.deepEqual(failClosedSnap.relativePools, []);
});

test("computeMemberUsageAlert evaluates personal Claude, shared quotas, and heavy relative pools", () => {
  const base = {
    generated_at: "2026-12-07T17:00:00Z",
    cached: false,
    days_count: 7 as const,
    claude: {
      featureEnabled: true,
      connected: true,
      weekly_pct: 30,
      weekly_resets_at: null,
      five_hour_pct: 20,
      five_hour_resets_at: null,
      scoped: [],
      plan: null,
      overage: null,
      stale: false,
      error: null,
    },
    sharedQuotas: [
      {
        id: "kimi" as const,
        label: "Kimi",
        color: "#ec4899",
        plan: null,
        meters: [{ label: "Weekly quota", pct: 40, resets_at: null }],
        asOf: null,
        stale: false,
      },
    ],
    relativePools: [
      {
        key: "openrouter",
        label: "OpenRouter",
        color: "#8b5cf6",
        days: ["2026-12-06", "2026-12-07"],
        normalized: [50, 100],
        paceRatio: 2,
        paceLevel: "heavy" as const,
        topModels: [],
      },
    ],
    myActivity: {
      periodDays: 7 as const,
      totals: { model: "all", calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      byModel: [],
      daily: { days: [], tokens: [], calls: [] },
    },
  };

  const heavyAlert = computeMemberUsageAlert(base);
  assert.equal(heavyAlert.level, "normal");
  assert.equal(heavyAlert.dotColor, null);
  assert.equal(heavyAlert.summary, "Usage · Kimi Wk 40% · Claude Wk 30% · Claude 5h 20%");

  const critAlert = computeMemberUsageAlert({
    ...base,
    claude: { ...base.claude, five_hour_pct: 90 },
  });
  assert.equal(critAlert.level, "critical");
  assert.equal(critAlert.dotColor, "#ef4444");
  assert.deepEqual(critAlert.hotMeters, [{ label: "Claude 5h", pct: 90 }]);
});
