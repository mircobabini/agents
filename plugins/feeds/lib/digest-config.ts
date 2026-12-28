/**
 * Config for digest posts: markdown posts an agent writes from its own
 * reading history (agent_reads + agent_notes). Cadence is the scheduler
 * job's schedule; everything else lives in the job config parsed here.
 */

import { z } from "zod";

const slugPattern = /^[a-z0-9][a-z0-9-]*$/;

const frontmatterValue = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
]);

export const DIGEST_STYLE_PRESETS = ["notes", "digest", "briefing"] as const;
export type DigestStylePreset = (typeof DIGEST_STYLE_PRESETS)[number];

export const BRIEFING_DEFAULT_MIN_FEATURED = 2;
export const BRIEFING_DEFAULT_MAX_FEATURED = 3;

export const digestPostConfigSchema = z
  .object({
    agentSlug: z.string().min(1),
    stream: z.string().regex(slugPattern, "lowercase letters, digits, and hyphens"),
    name: z.string().min(1),
    model: z.string().min(1).optional(),
    cadence: z.object({
      minHoursBetweenPosts: z.number().nonnegative(),
      minNewItems: z.number().int().positive(),
      countCarryover: z.boolean(),
    }),
    selection: z.object({
      windowDays: z.number().positive().max(365),
      minInterest: z.number().min(0).max(10),
      maxCandidates: z.number().int().positive().max(100),
      depths: z.array(z.enum(["skim", "read", "deep"])).min(1),
      requireNotes: z.boolean(),
      excludeUrlPatterns: z.array(z.string().min(1)),
      feedUrlPatterns: z.array(z.string().min(1)),
      maxPublishedAgeDays: z.number().positive().max(3650).nullable(),
    }),
    style: z.object({
      preset: z.enum(DIGEST_STYLE_PRESETS),
      promptFile: z.string().min(1).optional(),
      instructions: z.string().optional(),
      voiceFiles: z.array(z.string().min(1)),
      media: z.boolean(),
      minItems: z.number().int().positive(),
      maxItems: z.number().int().positive(),
      minFeatured: z.number().int().positive().optional(),
      maxFeatured: z.number().int().positive().optional(),
    }),
    dedupe: z.object({
      scope: z.enum(["agent", "stream"]),
      days: z.number().int().nonnegative(),
      cooldownPosts: z.number().int().nonnegative(),
      cooldownDays: z.number().nonnegative(),
    }),
    output: z.object({
      dir: z.string().min(1).optional(),
      extension: z.enum(["md", "mdx"]),
      filename: z.string().min(1),
      timezone: z.string().min(1),
      titlePrefix: z.string().optional(),
      type: z.string().min(1).optional(),
      author: z.string().min(1).optional(),
      tags: z.array(z.string()),
      frontmatter: z.record(z.string(), frontmatterValue),
      postUrl: z.string().min(1).optional(),
    }),
  })
  .superRefine((config, ctx) => {
    if (config.style.minItems > config.style.maxItems) {
      ctx.addIssue({
        code: "custom",
        path: ["style", "minItems"],
        message: "minItems must be <= maxItems",
      });
    }
    if (
      config.style.minFeatured !== undefined &&
      config.style.maxFeatured !== undefined &&
      config.style.minFeatured > config.style.maxFeatured
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["style", "minFeatured"],
        message: "minFeatured must be <= maxFeatured",
      });
    }
    if (config.style.minFeatured !== undefined && config.style.minFeatured > config.style.maxItems) {
      ctx.addIssue({
        code: "custom",
        path: ["style", "minFeatured"],
        message: "minFeatured must be <= maxItems",
      });
    }
    if (config.style.maxFeatured !== undefined && config.style.maxFeatured > config.style.maxItems) {
      ctx.addIssue({
        code: "custom",
        path: ["style", "maxFeatured"],
        message: "maxFeatured must be <= maxItems",
      });
    }
    if (config.style.promptFile && !isSafeRelativePath(config.style.promptFile)) {
      ctx.addIssue({
        code: "custom",
        path: ["style", "promptFile"],
        message: "must be a relative path inside the agent context dir",
      });
    }
    for (const [i, file] of config.style.voiceFiles.entries()) {
      if (!isSafeRelativePath(file)) {
        ctx.addIssue({
          code: "custom",
          path: ["style", "voiceFiles", i],
          message: "must be a relative path inside the agent context dir",
        });
      }
    }
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: config.output.timezone });
    } catch {
      ctx.addIssue({
        code: "custom",
        path: ["output", "timezone"],
        message: "unknown IANA timezone",
      });
    }
  });

export type DigestPostConfig = z.infer<typeof digestPostConfigSchema>;

/** Defaults are a weekly roundup; a daily notes stream overrides selection + style. */
export const DIGEST_POST_DEFAULTS: Omit<DigestPostConfig, "agentSlug"> = {
  stream: "weekly-digest",
  name: "Weekly Reading Digest",
  cadence: { minHoursBetweenPosts: 0, minNewItems: 1, countCarryover: false },
  selection: {
    windowDays: 7,
    minInterest: 7,
    maxCandidates: 20,
    depths: ["skim", "read", "deep"],
    requireNotes: true,
    excludeUrlPatterns: [],
    feedUrlPatterns: [],
    maxPublishedAgeDays: null,
  },
  style: {
    preset: "digest",
    voiceFiles: ["identity.md", "soul.md"],
    media: true,
    minItems: 3,
    maxItems: 10,
  },
  dedupe: { scope: "agent", days: 0, cooldownPosts: 0, cooldownDays: 0 },
  output: {
    extension: "md",
    filename: "{date}-{slug}",
    timezone: "UTC",
    tags: [],
    frontmatter: {},
  },
};

function isSafeRelativePath(path: string): boolean {
  if (path.startsWith("/") || path.startsWith("\\")) return false;
  return !path.split(/[\\/]/).some((part) => part === "..");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function mergeDeep(base: Record<string, unknown>, over: Record<string, unknown>) {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) {
    if (value === undefined) continue;
    const prev = out[key];
    out[key] =
      isPlainObject(prev) && isPlainObject(value) && key !== "frontmatter"
        ? mergeDeep(prev, value)
        : value;
  }
  return out;
}

/** Nested defaults merge so a job config only has to name what it changes. */
export function withDigestPostDefaults(input: unknown): Record<string, unknown> {
  const supplied = isPlainObject(input) ? input : {};
  return mergeDeep(DIGEST_POST_DEFAULTS as unknown as Record<string, unknown>, supplied);
}

/** Effective featured-section bounds for the `briefing` preset (defaults 2-3, clamped to maxItems). */
export function briefingFeaturedBounds(style: DigestPostConfig["style"]): { min: number; max: number } {
  const max = Math.min(style.maxFeatured ?? BRIEFING_DEFAULT_MAX_FEATURED, style.maxItems);
  const min =
    style.minFeatured !== undefined
      ? Math.min(style.minFeatured, max)
      : Math.min(BRIEFING_DEFAULT_MIN_FEATURED, style.minItems, max);
  return { min, max };
}

export function parseDigestPostConfig(input: unknown): DigestPostConfig {
  return digestPostConfigSchema.parse(withDigestPostDefaults(input));
}
