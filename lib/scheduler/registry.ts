import "@/lib/plugins/registry";
import { applyFilters } from "@/lib/plugins/hooks";
import { workspacePruneJobType } from "@/lib/scheduler/job-types/workspace-prune";
import { sessionIdleCloseJobType } from "@/lib/scheduler/job-types/session-idle-close";
import { usageSnapshotJobType } from "@/lib/scheduler/job-types/usage-snapshot";
import { recordingsPruneJobType } from "@/lib/scheduler/job-types/recordings-prune";
import type { SchedulerJobType } from "@/lib/scheduler/types";

let registry: Map<string, SchedulerJobType> | null = null;

export function getSchedulerJobTypes() {
  if (!registry) {
    const types = applyFilters<SchedulerJobType[]>("scheduler:jobTypes", [
      workspacePruneJobType,
      sessionIdleCloseJobType,
      usageSnapshotJobType,
      recordingsPruneJobType,
    ]);
    registry = new Map(types.map((type) => [type.id, type]));
  }
  return registry;
}

export function getSchedulerJobType(id: string) {
  return getSchedulerJobTypes().get(id) ?? null;
}
