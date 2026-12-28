// Pure flag resolution for lib/features.ts (no DB or plugin imports, so it's
// unit-testable).

export type FeatureStage = "stable" | "beta" | "experimental" | "deprecated";

export type FeatureMeta = {
  id: string;
  label: string;
  description?: string;
  stage: FeatureStage;
  parent?: string;
  default?: boolean;
};

export type FeatureRow = { enabled: number | null; grandfathered: number };

export type FeatureState = FeatureMeta & {
  default: boolean;
  /** Effective state, including the parent chain. */
  enabled: boolean;
  /** The admin's explicit choice, or null when following the default. */
  override: boolean | null;
};

/** Parse STRANGER_AGENTS_FEATURES ("a,+b,-c") into id → on/off. */
export function parseFeatureEnv(raw: string | undefined): Map<string, boolean> {
  const map = new Map<string, boolean>();
  for (const part of (raw || "").split(",")) {
    const token = part.trim();
    if (!token) continue;
    if (token.startsWith("-")) map.set(token.slice(1), false);
    else map.set(token.replace(/^\+/, ""), true);
  }
  return map;
}

export function resolveFeatureStates(
  defs: FeatureMeta[],
  rows: Map<string, FeatureRow>,
  env: Map<string, boolean>,
): FeatureState[] {
  const own = new Map<string, boolean>();
  const parents = new Map(defs.map((d) => [d.id, d.parent]));
  const states = defs.map((def) => {
    const row = rows.get(def.id);
    const declared = def.default ?? def.stage === "stable";
    const override = row?.enabled == null ? null : row.enabled === 1;
    own.set(def.id, override ?? env.get(def.id) ?? (declared || row?.grandfathered === 1));
    return { def, declared, override };
  });

  const resolve = (id: string, seen: Set<string>): boolean => {
    if (!own.has(id) || seen.has(id)) return false;
    seen.add(id);
    const parent = parents.get(id);
    return own.get(id)! && (!parent || resolve(parent, seen));
  };

  return states.map(({ def, declared, override }) => ({
    id: def.id,
    label: def.label,
    description: def.description,
    stage: def.stage,
    parent: def.parent,
    default: declared,
    enabled: resolve(def.id, new Set()),
    override,
  }));
}
