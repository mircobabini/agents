/**
 * Pure usage-threshold alert computation shared by the left-rail Usage icon and tests.
 * Kept free of Node built-ins so client components can import it safely.
 */
import type { UsageDashboardConfig, UsageSnapshot } from "./admin-usage";
import type { MemberUsageSnapshot } from "./member-usage";

export const USAGE_WARN_PCT = 65;
export const USAGE_CRITICAL_PCT = 85;
export const OPENROUTER_RUNWAY_WARN_DAYS = 7;
export const OPENROUTER_RUNWAY_CRITICAL_DAYS = 2;
export const OPENROUTER_BALANCE_WARN_USD = 5;

export type UsageAlertLevel = "normal" | "warn" | "critical";

export type UsageAlert = {
  level: UsageAlertLevel;
  dotColor: string | null;
  maxPct: number | null;
  summary: string;
  hotMeters: Array<{ label: string; pct: number }>;
  flags: string[];
};

export function computeUsageAlert(
  snapshot: UsageSnapshot | null | undefined,
  config?: UsageDashboardConfig | null,
): UsageAlert {
  if (!snapshot) {
    return { level: "normal", dotColor: null, maxPct: null, summary: "Usage & Quotas", hotMeters: [], flags: [] };
  }
  const on = (id: keyof UsageDashboardConfig["providers"]) => (config ? config.providers[id]?.enabled !== false : true);
  const candidates: Array<{ label: string; pct: number; warn: number; critical: number }> = [];
  const flags: Array<{ level: Exclude<UsageAlertLevel, "normal">; text: string }> = [];
  const push = (label: string, pct: number | null | undefined, warn = USAGE_WARN_PCT, critical = USAGE_CRITICAL_PCT) => {
    if (typeof pct === "number" && Number.isFinite(pct)) {
      candidates.push({ label, pct: Math.round(pct), warn, critical });
    }
  };

  if (on("claude")) {
    push("Claude 5h", snapshot.subs.claude.five_hour_pct);
    push("Claude Wk", snapshot.subs.claude.weekly_pct);
    for (const s of snapshot.subs.claude.scoped ?? []) push(`Claude ${s.name}`, s.pct);
  }
  if (on("codex")) {
    push("Codex 5h", snapshot.subs.codex.five_hour_pct);
    push("Codex Wk", snapshot.subs.codex.weekly_pct);
  }
  if (on("google")) {
    push("Google 5h", snapshot.subs.google.five_hour_pct);
    push("Google Wk", snapshot.subs.google.weekly_pct);
  }
  if (on("grok")) {
    push("Grok Mo", snapshot.subs.grok.pct);
    push("Grok Wk", snapshot.subs.grok.weekly?.pct);
  }
  if (on("kimi")) {
    push("Kimi 5h", snapshot.subs.kimi.five_hour_pct);
    push("Kimi Wk", snapshot.subs.kimi.pct);
  }
  if (on("openrouter")) {
    const interval = snapshot.openrouter_limit?.reset_interval;
    const suffix = interval === "monthly" ? "Mo" : interval === "weekly" ? "Wk" : interval === "daily" ? "Day" : "key";
    push(`OpenRouter ${suffix}`, snapshot.openrouter_limit?.pct_used);
    // Prepaid balance alerts on days left at the recent burn rate, or on a dollar floor when the rate is unknown.
    const remaining = snapshot.openrouter_credits?.remaining;
    const daysLeft = snapshot.openrouter_credits?.days_left;
    if (typeof remaining === "number" && remaining <= 0) {
      flags.push({ level: "critical", text: "OpenRouter balance empty" });
    } else if (typeof daysLeft === "number" && Number.isFinite(daysLeft)) {
      const lvl = daysLeft <= OPENROUTER_RUNWAY_CRITICAL_DAYS ? "critical" : daysLeft <= OPENROUTER_RUNWAY_WARN_DAYS ? "warn" : null;
      if (lvl) flags.push({ level: lvl, text: `OpenRouter balance ~${daysLeft}d left` });
    } else if (typeof remaining === "number" && remaining < OPENROUTER_BALANCE_WARN_USD) {
      flags.push({ level: "warn", text: `OpenRouter balance $${remaining.toFixed(2)} left` });
    }
  }

  let level: UsageAlertLevel = "normal";
  let maxPct: number | null = null;
  const hotMeters: UsageAlert["hotMeters"] = [];
  for (const c of candidates) {
    if (maxPct === null || c.pct > maxPct) maxPct = c.pct;
    if (c.pct >= c.critical) {
      level = "critical";
      hotMeters.push({ label: c.label, pct: c.pct });
    } else if (c.pct >= c.warn) {
      if (level === "normal") level = "warn";
      hotMeters.push({ label: c.label, pct: c.pct });
    }
  }
  hotMeters.sort((a, b) => b.pct - a.pct);
  for (const f of flags) {
    if (f.level === "critical") level = "critical";
    else if (level === "normal") level = "warn";
  }
  const flagLines = [...flags].sort((a, b) => (a.level === b.level ? 0 : a.level === "critical" ? -1 : 1)).map((f) => f.text);

  const dotColor = level === "critical" ? "#ef4444" : level === "warn" ? "#f59e0b" : null;
  const meterLines = (hotMeters.length ? hotMeters : [...candidates].sort((a, b) => b.pct - a.pct)).map((m) => `${m.label} ${m.pct}%`);
  const topLines = [...flagLines, ...meterLines].slice(0, 3);
  const summary = topLines.length ? `Usage · ${topLines.join(" · ")}` : "Usage & Quotas";

  return { level, dotColor, maxPct, summary, hotMeters, flags: flagLines };
}

function shortProviderLabel(id: "codex" | "google" | "grok" | "kimi"): string {
  switch (id) {
    case "codex":
      return "Codex";
    case "google":
      return "Google";
    case "grok":
      return "Grok";
    case "kimi":
      return "Kimi";
  }
}

function shortMeterLabel(label: string): string {
  if (/^5-hour/i.test(label)) return "5h";
  if (/^Weekly/i.test(label)) return "Wk";
  if (/^Monthly/i.test(label)) return "Mo";
  return label;
}

export function computeMemberUsageAlert(snapshot: MemberUsageSnapshot | null | undefined): UsageAlert {
  if (!snapshot) {
    return { level: "normal", dotColor: null, maxPct: null, summary: "Usage & Quotas", hotMeters: [], flags: [] };
  }

  const candidates: Array<{ label: string; pct: number; warn: number; critical: number }> = [];
  const push = (label: string, pct: number | null | undefined, warn = USAGE_WARN_PCT, critical = USAGE_CRITICAL_PCT) => {
    if (typeof pct === "number" && Number.isFinite(pct)) {
      candidates.push({ label, pct: Math.round(pct), warn, critical });
    }
  };

  if (snapshot.claude?.connected) {
    push("Claude 5h", snapshot.claude.five_hour_pct);
    push("Claude Wk", snapshot.claude.weekly_pct);
    for (const s of snapshot.claude.scoped ?? []) push(`Claude ${s.name}`, s.pct);
  }

  for (const card of snapshot.sharedQuotas) {
    const prefix = shortProviderLabel(card.id);
    for (const m of card.meters) {
      push(`${prefix} ${shortMeterLabel(m.label)}`, m.pct);
    }
  }

  let level: UsageAlertLevel = "normal";
  let maxPct: number | null = null;
  const hotMeters: Array<{ label: string; pct: number }> = [];
  for (const c of candidates) {
    if (maxPct === null || c.pct > maxPct) maxPct = c.pct;
    if (c.pct >= c.critical) {
      level = "critical";
      hotMeters.push({ label: c.label, pct: c.pct });
    } else if (c.pct >= c.warn) {
      if (level === "normal") level = "warn";
      hotMeters.push({ label: c.label, pct: c.pct });
    }
  }
  hotMeters.sort((a, b) => b.pct - a.pct);

  const dotColor = level === "critical" ? "#ef4444" : level === "warn" ? "#f59e0b" : null;
  const topLines = (hotMeters.length ? hotMeters : [...candidates].sort((a, b) => b.pct - a.pct).map(({ label, pct }) => ({ label, pct })))
    .slice(0, 3)
    .map((m) => `${m.label} ${m.pct}%`);
  const summary = topLines.length ? `Usage · ${topLines.join(" · ")}` : "Usage & Quotas";

  return { level, dotColor, maxPct, summary, hotMeters, flags: [] };
}
