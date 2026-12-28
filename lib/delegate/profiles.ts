/**
 * Delegate agent profiles.
 *
 * A profile is a named specialization for a subagent worker: which model tier
 * it runs at, which tool groups it gets, and an extra system-prompt fragment.
 *
 * Built-in profiles live in code. An admin can override a built-in or define a
 * brand-new one by dropping a `profile.json` in the agent's context folder
 * (DATA_DIR/context/agents/<slug>/profile.json) — same place identity.md and
 * soul.md already live. Disk wins over built-in for the same slug.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { appConfig } from "@/config/app";
import type { AutoTier } from "@/lib/models";

/** Tool groups a worker may be granted. Workers never get `delegate` (depth = 1). */
export const WORKER_TOOLSETS = ["web", "memory", "files", "shell"] as const;
export type WorkerToolset = (typeof WORKER_TOOLSETS)[number];

export type DelegateProfile = {
  slug: string;
  description: string;
  modelTier: AutoTier;
  toolsets: WorkerToolset[];
  systemPromptExtra: string;
};

const profileSchema = z.object({
  slug: z.string().min(1).optional(),
  description: z.string().min(1),
  modelTier: z.enum(["base", "mid", "top"]),
  toolsets: z.array(z.enum(WORKER_TOOLSETS)).default([]),
  systemPromptExtra: z.string().default(""),
});

const GENERIC_SLUG = "generic";

/** Built-in profiles. Keyed by slug. */
const BUILT_IN: Record<string, DelegateProfile> = {
  researcher: {
    slug: "researcher",
    description: "Web research and information synthesis",
    modelTier: "base",
    toolsets: ["web", "memory"],
    systemPromptExtra:
      "You are a research worker. Find and synthesize information efficiently. " +
      "Lead with the answer, cite the sources you used, and keep it concise.",
  },
  writer: {
    slug: "writer",
    description: "Drafting and editing prose",
    modelTier: "mid",
    toolsets: [],
    systemPromptExtra:
      "You are a writing worker. Produce clean, well-structured prose. " +
      "Return the finished text only — no preamble about what you're about to write.",
  },
  analyst: {
    slug: "analyst",
    description: "Strategy and deep analysis",
    modelTier: "top",
    toolsets: ["web", "memory"],
    systemPromptExtra:
      "You are an analysis worker. Reason rigorously, surface the key trade-offs, " +
      "and end with a clear, defensible recommendation.",
  },
  developer: {
    slug: "developer",
    description: "Code implementation and multi-file edits",
    modelTier: "top",
    toolsets: ["files", "shell", "web"],
    systemPromptExtra:
      "You are a developer worker. Implement the requested change in the workspace, " +
      "keep the diff focused, and end with a short summary of what you changed and why.",
  },
  reviewer: {
    slug: "reviewer",
    description: "Code review and security audit",
    modelTier: "top",
    toolsets: ["files", "shell"],
    systemPromptExtra:
      "You are a review worker. Audit the code for bugs, regressions, security issues, " +
      "and dead code. Report findings with file:line references — do not change code unless asked.",
  },
  [GENERIC_SLUG]: {
    slug: GENERIC_SLUG,
    description: "General-purpose worker (fallback)",
    modelTier: "mid",
    toolsets: ["web"],
    systemPromptExtra:
      "You are a general-purpose worker. Complete the task and return a concise summary of the result.",
  },
};

/**
 * Slugs the auto-router may choose from. developer/reviewer are excluded — they
 * carry files/shell tools and should be requested by name, not auto-selected
 * from task text.
 */
export const ROUTABLE_PROFILES: DelegateProfile[] = [
  BUILT_IN.researcher,
  BUILT_IN.writer,
  BUILT_IN.analyst,
];

export function genericProfile(): DelegateProfile {
  return BUILT_IN[GENERIC_SLUG];
}

/** Load + validate a disk profile override, or null if absent/invalid. */
function loadDiskProfile(slug: string): DelegateProfile | null {
  try {
    const path = join(appConfig.paths.dataDir, "context", "agents", slug, "profile.json");
    if (!existsSync(path)) return null;
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    const parsed = profileSchema.parse(raw);
    return {
      slug: parsed.slug || slug,
      description: parsed.description,
      modelTier: parsed.modelTier,
      toolsets: parsed.toolsets,
      systemPromptExtra: parsed.systemPromptExtra,
    };
  } catch {
    // Invalid profiles are skipped — fall back to built-in / generic.
    return null;
  }
}

/**
 * Resolve a profile by slug: disk override → built-in → generic fallback.
 * `null`/empty slug yields the generic profile.
 */
export function resolveProfile(slug?: string | null): DelegateProfile {
  if (!slug) return genericProfile();
  return loadDiskProfile(slug) || BUILT_IN[slug] || genericProfile();
}
