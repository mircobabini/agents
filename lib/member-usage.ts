/**
 * Server-sanitized member Usage collector & relative pace calculations.
 *
 * Exposes a user's own connected Claude Code OAuth quota, admin-enabled shared
 * provider percentage meters, dimensionless relative pace for metered pools
 * (never any dollar amounts), and the user's own in-app chat token activity.
 */
import {
  calendarDays,
  collectUserClaudeQuota,
  getUsageSnapshot,
  readUsageConfig,
  tzDate,
  type SpendSeries,
  type UsageDashboardConfig,
  type UsageSnapshot,
  type UserClaudeQuota,
} from "@/lib/admin-usage";
import { isInvitedUser } from "@/lib/context";
import { getDb } from "@/lib/db";

export type PaceLevel = "quiet" | "normal" | "busy" | "heavy";

export type RelativePoolSeries = {
  key: string;
  label: string;
  color: string;
  days: string[];
  normalized: Array<number | null>;
  paceRatio: number | null;
  paceLevel: PaceLevel | null;
  topModels: Array<{ model: string; sharePct: number }>;
};

export type MemberClaudeQuota = UserClaudeQuota;

export type MemberSharedQuotaMeter = {
  label: string;
  pct: number | null;
  resets_at: string | null;
  estimated?: boolean;
};

export type MemberSharedQuotaCard = {
  id: "codex" | "google" | "grok" | "kimi";
  label: string;
  color: string;
  plan: string | null;
  meters: MemberSharedQuotaMeter[];
  asOf: string | null;
  stale: boolean;
};

export type MemberAppUsageSummary = {
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

export type MemberUsageSnapshot = {
  generated_at: string;
  cached: boolean;
  days_count: 7 | 14 | 30;
  claude: MemberClaudeQuota | null;
  sharedQuotas: MemberSharedQuotaCard[];
  relativePools: RelativePoolSeries[];
  myActivity: {
    periodDays: 1 | 7 | 30;
    totals: MemberAppUsageSummary;
    byModel: MemberAppUsageSummary[];
    daily: {
      days: string[];
      tokens: number[];
      calls: number[];
    };
  };
};

const SHARED_QUOTA_PROVIDERS = ["codex", "google", "grok", "kimi"] as const;
const RELATIVE_POOL_PROVIDERS = ["openrouter", "openai_api", "anthropic_api"] as const;
const PACE_ELAPSED_FLOOR = 0.25;

function tzLocalParts(
  date: Date,
  timeZone: string,
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(date);
    const map = Object.fromEntries(parts.map((p) => [p.type, Number(p.value)]));
    return {
      year: map.year,
      month: map.month,
      day: map.day,
      hour: map.hour % 24,
      minute: map.minute,
      second: map.second,
    };
  } catch {
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: date.getUTCHours(),
      minute: date.getUTCMinutes(),
      second: date.getUTCSeconds(),
    };
  }
}

function startOfCalendarDayUtc(ymd: string, timeZone: string): Date {
  const [y, m, d] = ymd.split("-").map(Number);
  const target = Date.UTC(y, m - 1, d, 0, 0, 0);
  let utc = target;
  for (let i = 0; i < 2; i += 1) {
    const p = tzLocalParts(new Date(utc), timeZone);
    const observed = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    utc += target - observed;
  }
  return new Date(utc);
}

function toSqliteUtc(date: Date): string {
  return date.toISOString().slice(0, 19).replace("T", " ");
}

function parseMessageTimestamp(raw: string): number {
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(raw)) {
    return Date.parse(`${raw.replace(" ", "T")}Z`);
  }
  return Date.parse(raw);
}

export function classifyPaceLevel(paceRatio: number | null): PaceLevel | null {
  if (paceRatio === null || !Number.isFinite(paceRatio)) return null;
  if (paceRatio < 0.6) return "quiet";
  if (paceRatio < 1.25) return "normal";
  if (paceRatio < 1.75) return "busy";
  return "heavy";
}

/**
 * Normalizes a spend series into dimensionless 0..100 peak-relative values,
 * today's pace vs prior-7d baseline, and model share percentages.
 * Returns null when the series has no positive activity.
 */
export function buildRelativePoolSeries(
  series: SpendSeries,
  days: string[],
  opts?: { timeZone?: string; now?: Date },
): RelativePoolSeries | null {
  if (!days.length) return null;
  const vals = days.map((_, i) => {
    const v = series.usd[i];
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
  });
  const positive = vals.filter((v): v is number => v !== null && v > 0);
  if (positive.length === 0) return null;

  const peak = Math.max(...positive);
  const normalized = vals.map((v) => (v === null ? null : Math.round((v / peak) * 100)));

  const todayVal = vals[vals.length - 1];
  const recentStart = Math.max(0, vals.length - 8);
  const recentPrior = vals.slice(recentStart, -1).filter((v): v is number => v !== null);
  const baseline = recentPrior.length >= 2
    ? recentPrior
    : vals.slice(0, -1).filter((v): v is number => v !== null);

  let paceRatio: number | null = null;
  if (todayVal !== null && baseline.length >= 1) {
    const baselineAvg = baseline.reduce((sum, v) => sum + v, 0) / baseline.length;
    if (baselineAvg > 0) {
      let scale = 1;
      if (opts?.timeZone) {
        const p = tzLocalParts(opts.now ?? new Date(), opts.timeZone);
        const elapsed = (p.hour * 3600 + p.minute * 60 + p.second) / 86400;
        scale = Math.max(PACE_ELAPSED_FLOOR, Math.min(1, elapsed));
      }
      const projectedToday = todayVal / scale;
      paceRatio = Math.round((projectedToday / baselineAvg) * 10) / 10;
    }
  }

  const rawModels = Object.entries(series.models || {}).filter(
    ([, val]) => typeof val === "number" && Number.isFinite(val) && val > 0,
  );
  const modelTotal = rawModels.reduce((sum, [, val]) => sum + val, 0);
  const topModels = modelTotal > 0
    ? rawModels
        .map(([model, val]) => ({ model, sharePct: Math.round((val / modelTotal) * 100) }))
        .filter((m) => m.sharePct > 0)
        .sort((a, b) => b.sharePct - a.sharePct || a.model.localeCompare(b.model))
        .slice(0, 6)
    : [];

  return {
    key: series.key,
    label: series.label,
    color: series.color,
    days: [...days],
    normalized,
    paceRatio,
    paceLevel: classifyPaceLevel(paceRatio),
    topModels,
  };
}

/** Extracts percentage-only shared provider quota cards for member visibility, hiding empty/unconfigured pools. */
export function buildSharedQuotaCards(
  snapshot: UsageSnapshot,
  config: UsageDashboardConfig,
): MemberSharedQuotaCard[] {
  const cards: MemberSharedQuotaCard[] = [];

  for (const id of SHARED_QUOTA_PROVIDERS) {
    const pCfg = config.providers[id];
    if (!pCfg?.enabled || !pCfg.visibleToMembers) continue;

    let card: MemberSharedQuotaCard;
    if (id === "codex") {
      const s = snapshot.subs.codex;
      const meters: MemberSharedQuotaMeter[] = [
        { label: "Weekly", pct: s.weekly_pct, resets_at: s.weekly_resets_at },
      ];
      if (s.five_hour_pct !== null) {
        meters.push({ label: "5-hour rolling", pct: s.five_hour_pct, resets_at: s.five_hour_resets_at });
      }
      card = {
        id: "codex",
        label: "Codex (OpenAI)",
        color: "#22c55e",
        plan: s.plan,
        meters,
        asOf: s.as_of,
        stale: s.stale,
      };
    } else if (id === "google") {
      const s = snapshot.subs.google;
      const meters: MemberSharedQuotaMeter[] = [
        {
          label: s.estimated ? "Weekly (est.)" : "Weekly",
          pct: s.weekly_pct,
          resets_at: s.weekly_resets_at,
          estimated: s.estimated,
        },
      ];
      if (s.five_hour_pct !== null) {
        meters.push({
          label: s.estimated ? "5-hour rolling (est.)" : "5-hour rolling",
          pct: s.five_hour_pct,
          resets_at: s.five_hour_resets_at,
          estimated: s.estimated,
        });
      }
      for (const sc of s.scoped || []) {
        meters.push({ label: sc.name, pct: sc.pct, resets_at: sc.resets_at });
      }
      card = {
        id: "google",
        label: "Google / Antigravity",
        color: "#3b82f6",
        plan: s.plan,
        meters,
        asOf: s.quota_as_of,
        stale: s.stale,
      };
    } else if (id === "grok") {
      const s = snapshot.subs.grok;
      const meters: MemberSharedQuotaMeter[] = [
        { label: "Monthly credits", pct: s.pct, resets_at: s.period_end },
      ];
      if (s.weekly) {
        meters.push({ label: "Weekly", pct: s.weekly.pct, resets_at: s.weekly.ends_at });
      }
      card = {
        id: "grok",
        label: "Grok (xAI)",
        color: "#06b6d4",
        plan: pCfg.planLabel,
        meters,
        asOf: null,
        stale: s.stale,
      };
    } else {
      const s = snapshot.subs.kimi;
      const meters: MemberSharedQuotaMeter[] = [
        { label: "Weekly quota", pct: s.pct, resets_at: s.weekly_resets_at },
      ];
      if (s.five_hour_pct !== null) {
        meters.push({ label: "5-hour rolling", pct: s.five_hour_pct, resets_at: s.five_hour_resets_at });
      }
      card = {
        id: "kimi",
        label: "Kimi",
        color: "#ec4899",
        plan: s.plan,
        meters,
        asOf: null,
        stale: s.stale,
      };
    }

    if (card.meters.some((m) => typeof m.pct === "number" && Number.isFinite(m.pct))) {
      cards.push(card);
    }
  }

  return cards;
}

/** Summarizes built-in chat assistant token usage strictly for `userId`. */
export function collectMemberAppUsage(
  userId: number,
  periodDays: 1 | 7 | 30,
  timeZone: string,
  now = new Date(),
): MemberUsageSnapshot["myActivity"] {
  const days = calendarDays(periodDays, timeZone, now);
  const daySet = new Set(days);
  const startUtc = startOfCalendarDayUtc(days[0], timeZone);
  const startMs = startUtc.getTime();
  const byModel = new Map<string, MemberAppUsageSummary>();
  const totals: MemberAppUsageSummary = {
    model: "all",
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  const dailyMap: Record<string, { tokens: number; calls: number }> = {};

  try {
    const since = toSqliteUtc(startUtc);
    const rows = getDb()
      .prepare(
        `SELECT m.created_at, m.usage
         FROM messages m
         JOIN threads t ON t.id = m.thread_id
         WHERE t.user_id = ? AND m.role = 'assistant' AND m.usage IS NOT NULL AND m.created_at >= ?`,
      )
      .all(userId, since) as Array<{ created_at: string; usage: string }>;

    for (const row of rows) {
      try {
        const ts = parseMessageTimestamp(row.created_at);
        if (!Number.isFinite(ts) || ts < startMs) continue;
        const day = tzDate(new Date(ts), timeZone);
        if (!daySet.has(day)) continue;

        const usage = JSON.parse(row.usage || "{}") as Partial<MemberAppUsageSummary>;
        const model = usage.model || "unknown";
        const inputTokens = Number(usage.inputTokens || 0);
        const outputTokens = Number(usage.outputTokens || 0);
        const cacheReadTokens = Number(usage.cacheReadTokens || 0);
        const cacheWriteTokens = Number(usage.cacheWriteTokens || 0);
        if (!Number.isFinite(inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens)) continue;

        const entry = byModel.get(model) || {
          model,
          calls: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        };
        entry.calls += 1;
        entry.inputTokens += inputTokens;
        entry.outputTokens += outputTokens;
        entry.cacheReadTokens += cacheReadTokens;
        entry.cacheWriteTokens += cacheWriteTokens;
        byModel.set(model, entry);

        totals.calls += 1;
        totals.inputTokens += inputTokens;
        totals.outputTokens += outputTokens;
        totals.cacheReadTokens += cacheReadTokens;
        totals.cacheWriteTokens += cacheWriteTokens;

        if (!dailyMap[day]) dailyMap[day] = { tokens: 0, calls: 0 };
        dailyMap[day].calls += 1;
        dailyMap[day].tokens += inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
      } catch {
        // Ignore malformed historical usage payloads.
      }
    }
  } catch {
    // DB unavailable (e.g. isolated unit test without DB).
  }

  return {
    periodDays,
    totals,
    byModel: [...byModel.values()].sort(
      (a, b) => (b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens) || a.model.localeCompare(b.model),
    ),
    daily: {
      days,
      tokens: days.map((d) => dailyMap[d]?.tokens ?? 0),
      calls: days.map((d) => dailyMap[d]?.calls ?? 0),
    },
  };
}

function hasAnySharedMemberProvider(cfg: UsageDashboardConfig): boolean {
  return [...SHARED_QUOTA_PROVIDERS, ...RELATIVE_POOL_PROVIDERS].some(
    (id) => Boolean(cfg.providers[id]?.enabled && cfg.providers[id]?.visibleToMembers),
  );
}

export async function getMemberUsageSnapshot(opts: {
  userId: number;
  role?: string;
  days?: 7 | 14 | 30;
  periodDays?: 1 | 7 | 30;
  forceUserClaude?: boolean;
  config?: UsageDashboardConfig;
  checkInvited?: (userId: number) => boolean;
  now?: Date;
}): Promise<MemberUsageSnapshot> {
  const cfg = opts.config ?? (await readUsageConfig());
  const now = opts.now ?? new Date();
  const daysCount: 7 | 14 | 30 = opts.days === 14 ? 14 : opts.days === 30 ? 30 : opts.days === 7 ? 7 : cfg.defaultDays;
  const periodDays: 1 | 7 | 30 = opts.periodDays === 1 ? 1 : opts.periodDays === 30 ? 30 : 7;

  let isInvited = false;
  if (opts.role !== "admin") {
    try {
      isInvited = (opts.checkInvited ?? isInvitedUser)(opts.userId);
    } catch {
      // Fail closed on DB/lookup error so outside collaborators cannot reach shared pools.
      isInvited = true;
    }
  }

  const wantsClaude = Boolean(cfg.providers.claude?.enabled && cfg.providers.claude?.visibleToMembers);
  const wantsShared = !isInvited && hasAnySharedMemberProvider(cfg);

  const [claude, sharedSnapshot] = await Promise.all([
    wantsClaude ? collectUserClaudeQuota(opts.userId, { force: Boolean(opts.forceUserClaude) }) : Promise.resolve(null),
    wantsShared ? getUsageSnapshot({ days: daysCount, force: false, config: cfg, userId: null }) : Promise.resolve(null),
  ]);

  const myActivity = collectMemberAppUsage(opts.userId, periodDays, cfg.timezone, now);

  const sharedQuotas = sharedSnapshot && !isInvited ? buildSharedQuotaCards(sharedSnapshot, cfg) : [];
  const relativePools: RelativePoolSeries[] = [];
  if (sharedSnapshot && !isInvited) {
    for (const id of RELATIVE_POOL_PROVIDERS) {
      if (!cfg.providers[id]?.enabled || !cfg.providers[id]?.visibleToMembers) continue;
      const series = sharedSnapshot.daily.series[id];
      if (!series) continue;
      const rel = buildRelativePoolSeries(series, sharedSnapshot.daily.days, { timeZone: cfg.timezone, now });
      if (rel) relativePools.push(rel);
    }
  }

  return {
    generated_at: now.toISOString(),
    cached: sharedSnapshot?.cached ?? false,
    days_count: daysCount,
    claude,
    sharedQuotas,
    relativePools,
    myActivity,
  };
}
