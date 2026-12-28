import { z } from "zod";
import { pruneIdleWorkspaces } from "@/lib/workspaces";
import type { SchedulerJobType } from "@/lib/scheduler/types";

export const workspacePruneJobType: SchedulerJobType = {
  id: "workspace:prune",
  label: "Workspace prune",
  description:
    "Archives idle managed workspaces after snapshotting their artifacts.",
  sourcePath: "lib/workspaces.ts",
  configSchema: z.object({}),
  defaults: {},
  maxRuntimeMs: 10 * 60 * 1000,
  async run() {
    const ids = pruneIdleWorkspaces(
      Number.parseInt(process.env.WORKSPACE_TTL_DAYS || "7", 10),
    );
    return {
      summary: `Pruned ${ids.length} workspace${ids.length === 1 ? "" : "s"}${ids.length ? `: ${ids.join(", ")}` : ""}`,
    };
  },
};
