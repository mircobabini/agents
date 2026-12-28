import "@/lib/plugins/registry";
import { applyFilters } from "@/lib/plugins/hooks";
import { builtinJobTypes } from "./builtin";
import { normalizeJobType } from "./define";
import type { JobTypeDefinition, NormalizedJobType } from "./types";

let registry: Map<string, NormalizedJobType> | null = null;

/** Built-in + plugin (`jobs:types` filter) job types. Invalid types are logged and skipped. */
export function getJobTypes(): Map<string, NormalizedJobType> {
  if (!registry) {
    const raw = applyFilters<JobTypeDefinition[]>("jobs:types", [...builtinJobTypes]);
    const map = new Map<string, NormalizedJobType>();
    for (const def of raw) {
      try {
        const type = normalizeJobType(def);
        if (map.has(type.id)) {
          console.warn(`[jobs] duplicate job type ${type.id}; keeping the first`);
          continue;
        }
        map.set(type.id, type);
      } catch (error) {
        console.error(`[jobs] ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    registry = map;
  }
  return registry;
}

export function getJobType(id: string): NormalizedJobType | null {
  return getJobTypes().get(id) ?? null;
}
