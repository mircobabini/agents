/**
 * Managed workers launch with an explicit model and effort: a worker never silently gets the
 * workspace default or its orchestrator's model. Plain session starts keep the workspace defaults.
 */
import * as herdr from "@/lib/sessions/herdr.js";
import { type CatalogHarness, effortFromModelId } from "@/lib/sessions/workspace-config";

type CatalogEntry = Omit<CatalogHarness, "models"> & { args?: string[]; models: Array<{ id: string; args?: string[] }> };

/** The effort a harness's launch template fixes for this model (its flag, or pi's ":<level>" model suffix), or null. */
function catalogFixedEffort(entry: CatalogHarness, model: string): string | null {
  const e = entry as unknown as CatalogEntry;
  const template = e.models.find((m) => m.id === model)?.args ?? e.args ?? [];
  return herdr.fixedEffort(entry.kind, template.map((a) => (a === "{model}" ? model : a)));
}

export type PinRefusal = { code: "model_required" | "effort_required"; message: string };

/** Why a managed worker start lacks its model·effort pin, or null when it's pinned (or the harness takes neither, like Shell). */
export function managedWorkerPinRefusal(harness: string, model: string | null, effort: string | null, catalog: CatalogHarness[] = herdr.harnessCatalog() as CatalogHarness[]): PinRefusal | null {
  const entry = catalog.find((h) => h.id === harness);
  if (!entry?.kind) return null;
  if (!model?.trim()) return { code: "model_required", message: "Managed workers need an explicit model (e.g. a Claude, Codex, pi, or Antigravity model id); they never inherit a default" };
  // Antigravity's model id names its effort ("gemini-4-neon-high"), and a catalog entry whose args fix one pins it too.
  if (!effort?.trim() && !(entry.kind === "agy" && effortFromModelId(model.trim())) && !catalogFixedEffort(entry, model.trim())) return { code: "effort_required", message: "Managed workers need an explicit effort: low, medium, high, xhigh, or max" };
  return null;
}
