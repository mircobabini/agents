import { z } from "zod";
import { getUsageSnapshot } from "@/lib/admin-usage";
import type { SchedulerJobType } from "@/lib/scheduler/types";

export const usageSnapshotJobType: SchedulerJobType = {
  id: "usage:snapshot",
  label: "Snapshot provider usage & spend",
  description:
    "Refreshes provider subscription quotas and writes a rolling delta-ledger sample so daily and monthly spend stay complete even on days nobody opens the dashboard.",
  sourcePath: "lib/admin-usage.ts",
  feature: "dashboard.usage_spend",
  configSchema: z.object({}),
  defaults: {},
  maxRuntimeMs: 2 * 60 * 1000,
  async run(_config, ctx) {
    const snap = await getUsageSnapshot({ force: true });
    if (snap.errors.length) {
      ctx.log(`Collector warnings: ${snap.errors.join("; ")}`);
    }
    const week = snap.totals.week_usd !== null ? `$${snap.totals.week_usd.toFixed(2)}` : "—";
    const mtd = snap.totals.mtd_usd !== null ? `$${snap.totals.mtd_usd.toFixed(2)}` : "—";
    return {
      status: snap.errors.length ? "partial" : "ok",
      summary: `Captured usage snapshot (7d ${week}, MTD ${mtd}${snap.errors.length ? `, ${snap.errors.length} warning${snap.errors.length === 1 ? "" : "s"}` : ""})`,
    };
  },
};
