/**
 * Tool requirements: the config a tool needs before it can work (env vars,
 * binaries on PATH, or a plugin's own check).
 *
 * A tool whose requirement isn't met is left out of the model's tool list, so
 * chats don't spend turns on calls that can only fail, and admins see why in
 * the dashboard's Attention Needed widget and at GET /api/health/tools.
 *
 * Plugins declare their own requirements:
 *   addFilter("tools:requirements", (list) => [...list, {
 *     id: "example-api", label: "Example API", plugin: "example",
 *     tools: ["exampleSearch"], env: ["EXAMPLE_API_KEY"],
 *   }])
 *
 * Reports name what's missing (env var or binary names), never values.
 */

import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { applyFilters } from "@/lib/plugins/hooks";

export type ToolRequirement = {
  /** Stable id, e.g. "read-url". */
  id: string;
  /** Human label for admin reports. */
  label: string;
  /** Plugin that owns the tools ("core" for built-ins). */
  plugin?: string;
  /** Tool names hidden while this requirement is unmet. */
  tools: string[];
  /** Env vars that must be set and non-empty. */
  env?: string[];
  /** Executables that must be on PATH. */
  bins?: string[];
  /** Names of anything else missing, for config a plugin resolves itself (e.g. a ~/.env fallback). */
  missing?: () => string[];
  /** One line on how to fix it, shown to admins. */
  hint?: string;
};

export type ToolRequirementStatus = {
  id: string;
  label: string;
  plugin: string;
  tools: string[];
  ok: boolean;
  missing: string[];
  hint: string | null;
};

const CORE_REQUIREMENTS: ToolRequirement[] = [
  {
    id: "read-url",
    label: "Read URL (read-url CLI)",
    plugin: "core",
    tools: ["readUrl"],
    bins: ["read-url"],
    hint: "Install the read skill with a read-url wrapper on the app's PATH. The Feeds plugin's read_url tool works without it.",
  },
];

const CACHE_TTL_MS = 30_000;
let cache: { at: number; statuses: ToolRequirementStatus[] } | null = null;
const warned = new Set<string>();

/** True when an executable named `bin` is on `pathEnv`. */
export function findOnPath(bin: string, pathEnv: string = process.env.PATH || ""): boolean {
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, bin);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return true;
    } catch {
      // not here
    }
  }
  return false;
}

const isStringList = (value: unknown) => Array.isArray(value) && value.every((item) => typeof item === "string");

function isRequirement(value: unknown): value is ToolRequirement {
  const req = value as ToolRequirement | null;
  return Boolean(
    req
      && typeof req.id === "string"
      && typeof req.label === "string"
      && isStringList(req.tools)
      && (req.env === undefined || isStringList(req.env))
      && (req.bins === undefined || isStringList(req.bins))
      && (req.missing === undefined || typeof req.missing === "function"),
  );
}

/** Core requirements plus every plugin's, minus malformed entries. */
export function listToolRequirements(): ToolRequirement[] {
  try {
    const list = applyFilters("tools:requirements", [...CORE_REQUIREMENTS]) as unknown;
    return Array.isArray(list) ? list.filter(isRequirement) : [...CORE_REQUIREMENTS];
  } catch (err) {
    console.warn("[tools] tools:requirements filter failed; checking core requirements only:", err instanceof Error ? err.message : err);
    return [...CORE_REQUIREMENTS];
  }
}

// A failed check reports a fixed string: plugin error messages can carry URLs or config values.
const CHECK_FAILED = "check failed";

function missingFor(req: ToolRequirement): string[] {
  try {
    const missing: string[] = [];
    for (const name of req.env ?? []) {
      if (!process.env[name]?.trim()) missing.push(name);
    }
    for (const bin of req.bins ?? []) {
      if (!findOnPath(bin)) missing.push(`${bin} (not on PATH)`);
    }
    if (req.missing) {
      const extra = req.missing();
      if (Array.isArray(extra)) missing.push(...extra.filter((item) => typeof item === "string" && item));
    }
    return [...new Set(missing)];
  } catch (err) {
    console.warn(`[tools] requirement "${req.id}" check threw (${err instanceof Error ? err.name : typeof err}); hiding its tools`);
    return [CHECK_FAILED];
  }
}

/** Status of every declared requirement; cached for 30 s so chat turns don't re-stat PATH. */
export function evaluateToolRequirements(options: { fresh?: boolean } = {}): ToolRequirementStatus[] {
  const now = Date.now();
  if (!options.fresh && cache && now - cache.at < CACHE_TTL_MS) return cache.statuses;
  const statuses = listToolRequirements().map((req) => {
    const missing = missingFor(req);
    return {
      id: req.id,
      label: req.label,
      plugin: req.plugin || "core",
      tools: [...req.tools],
      ok: missing.length === 0,
      missing,
      hint: req.hint || null,
    };
  });
  cache = { at: now, statuses };
  return statuses;
}

/** Tool names that should not reach the model right now. */
export function unconfiguredToolNames(statuses = evaluateToolRequirements()): Set<string> {
  const names = new Set<string>();
  for (const status of statuses) {
    if (!status.ok) status.tools.forEach((name) => names.add(name));
  }
  return names;
}

export function isToolConfigured(name: string): boolean {
  return !unconfiguredToolNames().has(name);
}

/** Drop tools whose requirements aren't met; logs once per requirement per process. */
export function hideUnconfiguredTools<T extends Record<string, unknown>>(tools: T): T {
  const statuses = evaluateToolRequirements();
  const hidden = unconfiguredToolNames(statuses);
  if (!Object.keys(tools).some((name) => hidden.has(name))) return tools;
  for (const status of statuses) {
    if (status.ok || warned.has(status.id) || !status.tools.some((name) => name in tools)) continue;
    warned.add(status.id);
    console.warn(`[tools] Hiding ${status.tools.join(", ")} (${status.label}): missing ${status.missing.join(", ")}`);
  }
  const out: Record<string, unknown> = {};
  for (const [name, definition] of Object.entries(tools)) {
    if (!hidden.has(name)) out[name] = definition;
  }
  return out as T;
}

/** One admin-facing warning per unmet requirement. */
export function toolRequirementWarnings(statuses = evaluateToolRequirements()): string[] {
  return statuses
    .filter((status) => !status.ok)
    .map((status) => `Hidden tools: ${status.tools.join(", ")} (${status.label}). Missing ${status.missing.join(", ")}.${status.hint ? ` ${status.hint}` : ""}`);
}

/** Test hook: forget cached statuses and logged warnings. */
export function resetToolRequirementCache(): void {
  cache = null;
  warned.clear();
}
