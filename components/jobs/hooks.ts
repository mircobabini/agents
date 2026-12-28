import { addFilter, registeredHookGroups } from "@/lib/plugins/hooks";
import type { PluginMenuItem, PluginView } from "@/lib/plugins/types";

/** Core Jobs page: admins, and members granted any jobs:<pattern> capability, while the `jobs` feature is on. */
export function registerJobsHooks() {
  if (registeredHookGroups.has("jobs:ui")) return;
  registeredHookGroups.add("jobs:ui");

  addFilter("sidebar:menuItems", (items: (PluginMenuItem & { capabilityPrefix?: string })[]) => [
    ...items,
    { id: "jobs", label: "Jobs", icon: "layers", position: 16.5, capabilityPrefix: "jobs:", feature: "jobs" },
  ]);

  addFilter("sidebar:views", (views: PluginView[]) => [...views, { id: "jobs", component: "jobs/View", feature: "jobs" }]);
}

registerJobsHooks();
