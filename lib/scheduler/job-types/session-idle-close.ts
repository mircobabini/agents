import { z } from "zod";
import { closeIdleSessions } from "@/lib/sessions/service";
import type { SchedulerJobType } from "@/lib/scheduler/types";

const hours = z.number().positive().max(24 * 365);
const cap = z.number().int().positive().max(100).nullable();

const configSchema = z.object({
  // Older form of idleHours; used when idleHours isn't set.
  idleDays: z.number().positive().max(365).default(3),
  idleHours: hours.optional(),
  // At most this many open sessions per person on a server (off when unset).
  maxOpenPerUser: cap.optional(),
  // Per herdr server ("default" for the default one): idleHours and maxOpenPerUser.
  servers: z.record(z.string(), z.object({ idleHours: hours.optional(), maxOpenPerUser: cap.optional() })).optional(),
  // Share of a server's memory limit (cgroup memory.high, else memory.max) that ends every session idle over minIdleMinutes (off when unset).
  pressureRatio: z.number().min(0.5).max(1).nullable().optional(),
  minIdleMinutes: z.number().min(5).max(24 * 60).default(60),
  // Close harness panes herdr brought back for sessions the app had already ended.
  closeOrphans: z.boolean().default(false),
});

export const sessionIdleCloseJobType: SchedulerJobType = {
  id: "sessions:idle_close",
  label: "End idle sessions",
  description:
    "Ends harness sessions (Claude Code, Codex, pi) that nobody has used in a while, so their terminals stop holding memory. Skips any that are working, waiting on an answer, or running shell commands. The chat and its transcript stay, and the session can be resumed. Optional: a per-person cap, ending sessions sooner when a server nears its memory limit, and closing panes herdr brought back for chats that had already ended.",
  sourcePath: "lib/sessions/service.ts",
  feature: "sessions",
  configSchema,
  defaults: { idleDays: 3 },
  maxRuntimeMs: 5 * 60 * 1000,
  async run(config, ctx) {
    const c = configSchema.parse(config ?? {});
    const { closed, busy, failed, orphans } = await closeIdleSessions({
      idleHours: c.idleHours ?? c.idleDays * 24,
      maxOpenPerUser: c.maxOpenPerUser ?? null,
      servers: c.servers,
      pressureRatio: c.pressureRatio ?? null,
      minIdleMinutes: c.minIdleMinutes,
      closeOrphans: c.closeOrphans,
    }, (line) => ctx.log(line));
    // Keeping a busy session is the expected outcome; only real failures make the run partial.
    return {
      status: failed.length ? "partial" : "ok",
      summary: `Ended ${closed.length} idle session${closed.length === 1 ? "" : "s"}${orphans.length ? `; closed ${orphans.length} orphan pane${orphans.length === 1 ? "" : "s"}` : ""}${busy.length ? `; kept ${busy.length} busy` : ""}${failed.length ? `; ${failed.length} failed` : ""}`,
    };
  },
};
