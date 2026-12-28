/**
 * Video job types: animatic (plan → N parallel option builds → review page),
 * revise, deliver. Pure apart from the injected deps, so schemas, prompt
 * rendering, fan-out, and the publish step are unit-testable without the app.
 *
 *   video:animatic ──children──▶ video:option × N   (parallel, one option each, render slot)
 *          └──afterChildren──▶ video:review          (review page; app publishes it)
 *   video:revise / video:deliver                     (same project workspace; republish same code)
 */
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import type { JobChildSpec, JobCompleteContext, JobMount, JobResult, JobTypeDefinition } from "../../lib/jobs/types";

export type VideoPublishResult = { shortCode: string; url: string; created: boolean; files: string[]; totalBytes: number };

export type VideoJobDeps = {
  /** Read-only mounts that put the scripts and WORKER.md into the jail (see tools.ts videoMounts). */
  mounts(): JobMount[];
  /** Publish a workspace folder to a bundle; the same code on later calls for the same folder. */
  publish(req: { workspaceId: string; dir: string; title: string; userId: number; threadId: string | null }): Promise<VideoPublishResult>;
  /** Parse a workspace JSON file (no-follow, size-capped), null when missing, invalid, or a symlink. */
  readJson(workspaceId: string, rel: string): Promise<unknown>;
  /** Folder with the prompt templates. */
  promptsDir: string;
  /** Media bundle caps, quoted to the worker. */
  caps: { bundleBytes: number; fileBytes: number };
};

const MODEL = "claude-opus-5-5";
/** Member profiles that may queue video jobs (they still need a jobs:video:* capability). */
export const VIDEO_PROFILES = ["chat", "team", "team-plus", "owner"];
const WORKSPACE = { mode: "thread" as const, template: "video-studio" };
const REVIEW_DIR = "artifacts/review";

const slug = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/, "a short lowercase slug like a-prism");

const songField = z
  .string()
  .trim()
  .max(2000)
  .refine((v) => v === "none" || /^https?:\/\/\S+$/.test(v) || isSafeRel(v), "a URL, a workspace-relative file path, or \"none\"");

function isSafeRel(p: string): boolean {
  if (!p || p.startsWith("/") || p.includes("\0") || /^[A-Za-z]:/.test(p)) return false;
  return p.split("/").every((seg) => seg && seg !== "." && seg !== "..");
}

export const animaticInput = z.object({
  brief: z.string().trim().min(1).max(8000).describe("What the video is, in the user's words: purpose, beats, what lands where"),
  song: songField.default("none").describe('Song: a URL (YouTube or direct audio), a workspace-relative path to an uploaded file, or "none"'),
  assets: z.array(z.string().trim().url().max(500)).max(12).default([]).describe("Logo or asset sources: company site URLs or direct image URLs, in on-screen order"),
  length: z.number().min(1).max(600).optional().describe("Target length in seconds"),
  options: z.number().int().min(1).max(5).default(4).describe("How many distinct directions to make (1-5, default 4)"),
  style: z.string().trim().max(2000).optional().describe("Style notes: background, palette, mood, references"),
});
export type AnimaticInput = z.infer<typeof animaticInput>;

export const optionInput = z.object({
  name: slug.describe("Option folder name, e.g. a-prism"),
  title: z.string().trim().min(1).max(120).describe("Display title, e.g. A: Prism turn"),
  direction: z.string().trim().min(1).max(4000).describe("The creative direction and everything needed to build it"),
});

const reviewOption = z.object({
  name: slug,
  title: z.string().max(120),
  status: z.string().max(40),
  video: z.string().max(500).nullable().optional(),
  sheet: z.string().max(500).nullable().optional(),
  summary: z.string().max(2000).nullable().optional(),
  error: z.string().max(1000).nullable().optional(),
});
export const reviewInput = z.object({ options: z.array(reviewOption).min(1).max(5) });

export const reviseInput = z.object({
  option: slug.describe("Which option to revise, e.g. a-prism"),
  note: z.string().trim().min(1).max(4000).describe("The change, in the user's words"),
});

export const deliverInput = z.object({
  option: slug.describe("Which option to deliver, e.g. a-prism"),
  resolutions: z.array(z.enum(["1080p", "4k"])).min(1).max(2).default(["1080p", "4k"]).describe("Resolutions to render natively"),
  zip: z.boolean().default(true).describe("Package a delivery zip (videos, assets, music clip, project, README)"),
});

// ─── Prompt templates ───

/** Fill {{name}} placeholders; every placeholder must have a value. */
export function fillTemplate(template: string, values: Record<string, string>): string {
  const missing = new Set<string>();
  const out = template.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_, key: string) => {
    if (!(key in values)) {
      missing.add(key);
      return "";
    }
    return values[key];
  });
  if (missing.size) throw new Error(`prompt template is missing values for ${[...missing].join(", ")}`);
  return out;
}

const mb = (n: number) => `${Math.floor(n / (1024 * 1024))} MB`;

function loadTemplate(deps: VideoJobDeps, name: string): string {
  return readFileSync(join(deps.promptsDir, `${name}.md`), "utf8");
}

function common(deps: VideoJobDeps, title: string | null): Record<string, string> {
  return {
    job_title: title || "untitled",
    bundle_cap: mb(deps.caps.bundleBytes),
    file_cap: mb(deps.caps.fileBytes),
  };
}

const list = (items: string[]) => (items.length ? items.map((s) => `- ${s}`).join("\n") : "- none given");

// ─── Results → review page ───

type Obj = Record<string, unknown>;
const asObj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const asStr = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

export type OptionInfo = { name: string; title: string; video: string | null; sheet: string | null; status: string; summary: string | null; error: string | null };

/** What one option child produced (its result.data.option, falling back to its input). */
export function optionFromChild(child: JobCompleteContext["children"][number]): OptionInfo {
  const input = asObj(child.input);
  const data = asObj(child.result?.data);
  const opt = asObj(data.option);
  const name = asStr(opt.name) ?? asStr(input.name) ?? `option-${child.id}`;
  return {
    name,
    title: asStr(opt.title) ?? asStr(input.title) ?? name,
    video: asStr(opt.video) ?? `renders/${name}-1080p.mp4`,
    sheet: asStr(opt.sheet) ?? null,
    status: child.status,
    summary: child.result?.summary?.slice(0, 2000) ?? null,
    error: child.error?.slice(0, 1000) ?? null,
  };
}

export type VideoPreview = { url: string; title: string | null; items: Array<{ label: string; video: string | null; poster: string | null }> };

/**
 * Job-card preview from the published files: each option's video as the review
 * page copied it (media/<file>), else every published mp4.
 */
export function buildPreview(pub: VideoPublishResult, title: string | null, options: Array<{ name: string; title: string; video: string | null }>): VideoPreview {
  const files = new Set(pub.files);
  const base = `/artifacts/${pub.shortCode}`;
  // Published file names come from the workspace: encode every segment (and markdown's parens) in the URL.
  const url = (file: string) =>
    `${base}/${file.split("/").map((seg) => encodeURIComponent(seg).replace(/[()'!*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)).join("/")}`;
  const poster = (file: string) => {
    const p = `media/${basename(file).replace(/\.[^.]+$/, "")}-poster.jpg`;
    return files.has(p) ? url(p) : null;
  };
  const items: VideoPreview["items"] = [];
  const used = new Set<string>();
  for (const o of options) {
    if (!o.video) continue;
    const file = `media/${basename(o.video)}`;
    if (!files.has(file) || used.has(file)) continue;
    used.add(file);
    items.push({ label: o.title, video: url(file), poster: poster(file) });
  }
  if (!items.length) {
    for (const f of pub.files) {
      if (!/\.(mp4|webm|mov|m4v)$/i.test(f) || used.has(f)) continue;
      items.push({ label: basename(f), video: url(f), poster: poster(f) });
    }
  }
  return { url: `${base}/`, title, items: items.slice(0, 12) };
}

function reviewDirOf(result: JobResult): string {
  const dir = asStr(asObj(result.data).review_dir);
  return dir && isSafeRel(dir.replace(/^\.\/+/, "").replace(/\/+$/, "")) ? dir.replace(/^\.\/+/, "").replace(/\/+$/, "") : REVIEW_DIR;
}

async function projectTitle(deps: VideoJobDeps, ctx: JobCompleteContext): Promise<string> {
  const brief = ctx.workspaceId ? asObj(await deps.readJson(ctx.workspaceId, "brief.json")) : {};
  return asStr(brief.title) ?? ctx.title ?? "Video review";
}

/** Options listed in a run's own result (review/revise/deliver write data.options or data.option). */
function optionsInResult(result: JobResult): Array<{ name: string; title: string; video: string | null }> {
  const data = asObj(result.data);
  const raw = Array.isArray(data.options) ? data.options : data.option ? [data.option] : [];
  return raw
    .map(asObj)
    .map((o) => ({ name: asStr(o.name) ?? "", title: asStr(o.title) ?? asStr(o.name) ?? "", video: asStr(o.video) }))
    .filter((o) => o.name || o.video);
}

/** onComplete for steps that (re)build the review page: publish it and attach the link + preview. */
export async function publishReviewStep(
  deps: VideoJobDeps,
  result: JobResult,
  ctx: JobCompleteContext,
): Promise<JobResult> {
  if (ctx.status !== "ok" || !ctx.workspaceId || !ctx.userId) return result;
  // preview/published are the app's to set; drop anything the worker wrote there.
  const { preview: _preview, published: _published, ...data } = asObj(result.data);
  void _preview;
  void _published;
  result = { ...result, data };
  const dir = reviewDirOf(result);
  const title = await projectTitle(deps, ctx);
  let pub: VideoPublishResult;
  try {
    pub = await deps.publish({ workspaceId: ctx.workspaceId, dir, title, userId: ctx.userId, threadId: ctx.threadId });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ...result,
      summary: `${result.summary ?? ""}\n\nThe review page could not be published: ${reason}`.trim(),
      data: { ...data, publishError: reason.slice(0, 500) },
    };
  }
  const preview = buildPreview(pub, title, optionsInResult(result));
  return {
    ...result,
    artifacts: [...new Set([...(result.artifacts ?? []), pub.shortCode])],
    files: [...new Set([`${dir}/index.html`, ...(result.files ?? [])])],
    data: { ...data, review_dir: dir, published: { code: pub.shortCode, url: pub.url, created: pub.created, bytes: pub.totalBytes }, preview },
  };
}

/** Escape markdown metacharacters in worker-supplied text (titles, errors) placed into app-written markdown. */
export function escapeMd(text: string): string {
  return text.replace(/[\\`*_{}[\]()<>#+!|~]/g, (c) => `\\${c}`).replace(/\r?\n/g, " ");
}

/** Markdown lines linking each option's published video (links only to app-built /artifacts/ URLs). */
export function optionLines(preview: VideoPreview | null, options: OptionInfo[]): string[] {
  const items = preview?.items ?? [];
  return options.map((o) => {
    const title = escapeMd(o.title);
    if (o.status !== "ok") return `- **${title}**: ${escapeMd(o.status)}${o.error ? ` (${escapeMd(o.error.slice(0, 160))})` : ""}`;
    const file = o.video ? basename(o.video) : null;
    const video = items.find((i) => file && i.video && decodeURIComponent(basename(i.video)) === file)?.video ?? items.find((i) => i.label === o.title)?.video;
    return `- **${title}**${video && video.startsWith("/artifacts/") ? `: [video](${video})` : ""}`;
  });
}

function withLink(summary: string | undefined, preview: VideoPreview | null, lead: string): string {
  const parts = [preview ? `${lead} [review page](${preview.url})` : lead.replace(/:$/, "."), summary?.trim()].filter(Boolean);
  return parts.join("\n\n");
}

// ─── Job types ───

export function videoJobTypes(deps: VideoJobDeps): JobTypeDefinition[] {
  const mounts = () => deps.mounts();
  const jail = { jail: true, cpu: "400%", mem: "8G" };

  const animatic: JobTypeDefinition<AnimaticInput> = {
    id: "video:animatic",
    label: "Video animatic",
    description:
      "Beat-synced animatic options from a brief: fetches the song and logos, maps the beat, builds N distinct directions in parallel, renders and self-reviews each, and posts a private review page.",
    input: animaticInput,
    executor: "claude",
    model: MODEL,
    effort: "high",
    timeoutMs: 30 * 60_000,
    maxAttempts: 2,
    allowedProfiles: VIDEO_PROFILES,
    ...jail,
    workspace: WORKSPACE,
    mounts,
    spawns: ["video:option", "video:review"],
    prompt: (input, ctx) =>
      fillTemplate(loadTemplate(deps, "animatic"), {
        ...common(deps, ctx.title),
        brief: input.brief,
        song: input.song,
        assets: list(input.assets),
        length: input.length ? `${input.length} s` : "not given (choose from the brief; WORKER.md default rules apply)",
        options: String(input.options),
        style: input.style || "none given",
      }),
    afterChildren: (_input, ctx): JobChildSpec | null => {
      const options = ctx.children.filter((c) => c.type === "video:option").map(optionFromChild);
      if (!options.some((o) => o.status === "ok")) return null;
      return { type: "video:review", title: "Review page", input: { options } };
    },
    onComplete: (result, ctx) => {
      const options = ctx.children.filter((c) => c.type === "video:option").map(optionFromChild);
      const review = ctx.children.find((c) => c.type === "video:review");
      const reviewData = asObj(review?.result?.data);
      const preview = (reviewData.preview as VideoPreview | undefined) ?? null;
      const okCount = options.filter((o) => o.status === "ok").length;
      const lead = preview
        ? `**${okCount} of ${options.length} options are up:** [review page](${preview.url})`
        : options.length
          ? `**${okCount} of ${options.length} options built**, but no review page was published${review ? ` (review step ${review.status})` : ""}.`
          : "No options were planned.";
      const summary = [lead, optionLines(preview, options).join("\n"), review?.result?.summary?.trim()].filter(Boolean).join("\n\n");
      const files = [
        ...(preview ? [`${asStr(reviewData.review_dir) ?? REVIEW_DIR}/index.html`] : []),
        ...options.filter((o) => o.status === "ok" && o.video).map((o) => o.video!),
      ];
      return {
        ...result,
        summary: summary.slice(0, 4000),
        files,
        data: { ...asObj(result.data), options, review_dir: asStr(reviewData.review_dir) ?? REVIEW_DIR, published: reviewData.published ?? null, preview },
      };
    },
  };

  const option: JobTypeDefinition<z.infer<typeof optionInput>> = {
    id: "video:option",
    label: "Video option",
    description: "Builds, renders, and self-reviews one creative direction of a video project (queued by video:animatic).",
    promptHidden: true,
    input: optionInput,
    executor: "claude",
    model: MODEL,
    effort: "high",
    requires: ["render"],
    timeoutMs: 45 * 60_000,
    maxAttempts: 2,
    allowedProfiles: VIDEO_PROFILES,
    ...jail,
    workspace: WORKSPACE,
    mounts,
    prompt: (input, ctx) =>
      fillTemplate(loadTemplate(deps, "option"), { ...common(deps, ctx.title), name: input.name, title: input.title, direction: input.direction }),
  };

  const review: JobTypeDefinition<z.infer<typeof reviewInput>> = {
    id: "video:review",
    label: "Video review page",
    description: "Builds the review page for a video project's options (queued after video:animatic's options); the app publishes it.",
    promptHidden: true,
    input: reviewInput,
    executor: "claude",
    model: MODEL,
    effort: "medium",
    timeoutMs: 20 * 60_000,
    maxAttempts: 2,
    allowedProfiles: VIDEO_PROFILES,
    ...jail,
    workspace: WORKSPACE,
    mounts,
    prompt: (input, ctx) =>
      fillTemplate(loadTemplate(deps, "review"), { ...common(deps, ctx.title), options_json: JSON.stringify(input.options, null, 2) }),
    onComplete: (result, ctx) => publishReviewStep(deps, result, ctx),
  };

  const revise: JobTypeDefinition<z.infer<typeof reviseInput>> = {
    id: "video:revise",
    label: "Video revision",
    description:
      "Surgical revision of one option in this chat's video project: saves the current version, changes only what the note asks, re-renders, and republishes the review page at the same link.",
    input: reviseInput,
    executor: "claude",
    model: MODEL,
    effort: "high",
    requires: ["render"],
    timeoutMs: 40 * 60_000,
    maxAttempts: 2,
    allowedProfiles: VIDEO_PROFILES,
    ...jail,
    workspace: WORKSPACE,
    mounts,
    prompt: (input, ctx) => fillTemplate(loadTemplate(deps, "revise"), { ...common(deps, ctx.title), option: input.option, note: input.note }),
    onComplete: async (result, ctx) => {
      const next = await publishReviewStep(deps, result, ctx);
      const preview = (asObj(next.data).preview as VideoPreview | undefined) ?? null;
      return { ...next, summary: withLink(next.summary, preview, "Revision is up:").slice(0, 4000) };
    },
  };

  const deliver: JobTypeDefinition<z.infer<typeof deliverInput>> = {
    id: "video:deliver",
    label: "Video delivery",
    description:
      "Final delivery of one option in this chat's video project: native 1080p/4K renders, a delivery zip, and download links on the review page (same link).",
    input: deliverInput,
    executor: "claude",
    model: MODEL,
    effort: "medium",
    requires: ["render"],
    timeoutMs: 45 * 60_000,
    maxAttempts: 2,
    allowedProfiles: VIDEO_PROFILES,
    jail: true,
    cpu: "600%",
    mem: "12G",
    workspace: WORKSPACE,
    mounts,
    prompt: (input, ctx) =>
      fillTemplate(loadTemplate(deps, "deliver"), {
        ...common(deps, ctx.title),
        option: input.option,
        resolutions: input.resolutions.join(", "),
        zip: input.zip ? "yes" : "no",
      }),
    onComplete: async (result, ctx) => {
      const next = await publishReviewStep(deps, result, ctx);
      const preview = (asObj(next.data).preview as VideoPreview | undefined) ?? null;
      return { ...next, summary: withLink(next.summary, preview, "Delivery is up:").slice(0, 4000) };
    },
  };

  return [animatic, option, review, revise, deliver];
}
