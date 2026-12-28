import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { canRunJobType, checkMounts, normalizeJobType } from "../lib/jobs/define.ts";
import type { JobCompleteContext, JobRenderContext, JobTypeDefinition } from "../lib/jobs/types.ts";
import {
  animaticInput,
  buildPreview,
  deliverInput,
  escapeMd,
  fillTemplate,
  optionInput,
  optionLines,
  reviewInput,
  reviseInput,
  videoJobTypes,
  type VideoJobDeps,
  type VideoPublishResult,
} from "../plugins/video/job-types.ts";
import { VIDEO_TOOLS_PATH, VIDEO_WORKER_DOC_PATH, videoMounts } from "../plugins/video/tools.ts";

const ROOT = join(import.meta.dirname, "..");
const published: Array<Record<string, unknown>> = [];
let publishImpl: (req: Record<string, unknown>) => Promise<VideoPublishResult> = async () => ({
  shortCode: "abc23456",
  url: "/artifacts/abc23456",
  created: true,
  totalBytes: 1234,
  files: ["index.html", "media/a-prism-1080p.mp4", "media/a-prism-1080p-poster.jpg", "media/b-slam-1080p.mp4"],
});
const deps: VideoJobDeps = {
  mounts: () => videoMounts({ scriptsDir: join(ROOT, "plugins", "video", "scripts"), workerDoc: join(ROOT, "plugins", "video", "worker", "WORKER.md") }),
  publish: async (req) => {
    published.push(req);
    return publishImpl(req);
  },
  readJson: async (_ws, rel) => (rel === "brief.json" ? { title: "Acme partner intro" } : null),
  promptsDir: join(ROOT, "plugins", "video", "jobs"),
  caps: { bundleBytes: 250 * 1024 * 1024, fileBytes: 100 * 1024 * 1024 },
};
const types = new Map(videoJobTypes(deps).map((t) => [t.id, t] as const));
const get = (id: string) => types.get(id) as JobTypeDefinition;

const render: JobRenderContext = { runId: 7, attempt: 1, threadId: "t1", workspaceId: "ws1", workspacePath: "/work", agentSlug: null, userId: 3, title: "Acme intro" };
const complete = (over: Partial<JobCompleteContext> = {}): JobCompleteContext => ({ ...render, status: "ok", children: [], ...over });
const child = (id: number, type: string, status: string, input: unknown, result: unknown = null, trigger = "child") =>
  ({ id, type, title: null, input, status, result, error: status === "ok" ? null : "render failed", trigger }) as JobCompleteContext["children"][number];

test("video job types normalize with the render slot, jail caps, thread workspaces, and member profiles", () => {
  assert.deepEqual([...types.keys()], ["video:animatic", "video:option", "video:review", "video:revise", "video:deliver"]);
  for (const def of types.values()) {
    const t = normalizeJobType(def);
    assert.equal(t.executor, "claude");
    assert.equal(t.model, "claude-opus-5-5");
    assert.equal(t.jail, true);
    assert.deepEqual(t.workspace, { mode: "thread", template: "video-studio" });
    assert.ok(t.allowedProfiles.includes("chat") && t.allowedProfiles.includes("team"));
    assert.equal(t.prepare, undefined, "no app-side writes into the workspace");
    assert.equal(typeof t.mounts, "function");
  }
  assert.deepEqual(normalizeJobType(get("video:animatic")).spawns, ["video:option", "video:review"]);
  for (const id of ["video:option", "video:review", "video:revise", "video:deliver"]) assert.deepEqual(normalizeJobType(get(id)).spawns, [], id);
  assert.deepEqual(normalizeJobType(get("video:option")).requires, ["claude", "render"]);
  assert.deepEqual(normalizeJobType(get("video:revise")).requires, ["claude", "render"]);
  assert.deepEqual(normalizeJobType(get("video:deliver")).requires, ["claude", "render"]);
  assert.deepEqual(normalizeJobType(get("video:animatic")).requires, ["claude"]);
  assert.equal(normalizeJobType(get("video:deliver")).mem, "12G");
  assert.equal(get("video:option").promptHidden, true);
  assert.equal(get("video:review").promptHidden, true);
  assert.notEqual(get("video:animatic").promptHidden, true);
});

test("members need a jobs:video:* grant and a normal profile", () => {
  const animatic = normalizeJobType(get("video:animatic"));
  assert.equal(canRunJobType({ role: "member", toolProfile: null, capabilities: ["jobs:video:*"] }, animatic).ok, true);
  assert.equal(canRunJobType({ role: "member", toolProfile: "team", capabilities: ["jobs:video:animatic"] }, animatic).ok, true);
  assert.equal(canRunJobType({ role: "member", toolProfile: "team", capabilities: [] }, animatic).ok, false);
  assert.equal(canRunJobType({ role: "member", toolProfile: "guest", capabilities: ["jobs:video:*"] }, animatic).ok, false);
  assert.equal(canRunJobType({ role: "admin", toolProfile: null, capabilities: [] }, animatic).ok, true);
});

test("animatic input defaults and validation", () => {
  const parsed = animaticInput.parse({ brief: "A 5s logo intro" });
  assert.equal(parsed.options, 4);
  assert.equal(parsed.song, "none");
  assert.deepEqual(parsed.assets, []);
  assert.equal(animaticInput.safeParse({ brief: "x", song: "https://www.youtube.com/watch?v=abc" }).success, true);
  assert.equal(animaticInput.safeParse({ brief: "x", song: "audio/upload/song.wav" }).success, true);
  for (const song of ["../song.wav", "/etc/passwd", "ftp://x", "a//b"]) {
    assert.equal(animaticInput.safeParse({ brief: "x", song }).success, false, song);
  }
  assert.equal(animaticInput.safeParse({ brief: "x", options: 6 }).success, false);
  assert.equal(animaticInput.safeParse({ brief: "x", options: 0 }).success, false);
  assert.equal(animaticInput.safeParse({ brief: "" }).success, false);
  assert.equal(animaticInput.safeParse({ brief: "x", assets: ["not a url"] }).success, false);
  assert.equal(optionInput.safeParse({ name: "A Prism", title: "A", direction: "d" }).success, false);
  assert.equal(optionInput.safeParse({ name: "a-prism", title: "A: Prism", direction: "d" }).success, true);
  assert.deepEqual(deliverInput.parse({ option: "a-prism" }), { option: "a-prism", resolutions: ["1080p", "4k"], zip: true });
  assert.equal(deliverInput.safeParse({ option: "a-prism", resolutions: ["8k"] }).success, false);
  assert.equal(reviseInput.safeParse({ option: "a-prism", note: "" }).success, false);
});

test("prompts render from the jobs/*.md templates with the input", () => {
  const input = animaticInput.parse({
    brief: "Land three logos on the beat {{not_a_placeholder}}",
    song: "https://www.youtube.com/watch?v=abc",
    assets: ["https://acme.example/", "https://botley.example/"],
    length: 5,
    options: 3,
  });
  const p = get("video:animatic").prompt!(input, render);
  assert.match(p, /read `\/opt\/job\/WORKER\.md`/i);
  assert.match(p, /Land three logos on the beat \{\{not_a_placeholder\}\}/, "user text is not re-templated");
  assert.match(p, /- https:\/\/acme\.example\//);
  assert.match(p, /Length target: 5 s/);
  assert.match(p, /exactly 3/);
  assert.match(p, /"type": "video:option"/);
  assert.doesNotMatch(p.replace("{{not_a_placeholder}}", ""), /\{\{\s*[a-z_]+\s*\}\}/);

  const o = get("video:option").prompt!({ name: "b-slam", title: "B: Slam", direction: "Logos slam in on each downbeat" }, render);
  assert.match(o, /options\/b-slam\//);
  assert.match(o, /Logos slam in on each downbeat/);
  const r = get("video:review").prompt!({ options: [{ name: "a-prism", title: "A", status: "ok" }] }, render);
  assert.match(r, /"name": "a-prism"/);
  assert.match(r, /250 MB/);
  const v = get("video:revise").prompt!({ option: "a-prism", note: "remove the box" }, render);
  assert.match(v, /versions\/a-prism-vN/);
  assert.match(v, /> remove the box/);
  const d = get("video:deliver").prompt!(deliverInput.parse({ option: "a-prism" }), render);
  assert.match(d, /Resolutions: 1080p, 4k\. Delivery zip: yes\./);
  for (const text of [o, r, v, d]) assert.doesNotMatch(text, /\{\{\s*[a-z_]+\s*\}\}/);

  assert.throws(() => fillTemplate("Hello {{name}} {{other}}", { name: "x" }), /missing values for other/);
});

test("video jobs get the scripts and WORKER.md as read-only mounts under /opt/job", () => {
  const mounts = checkMounts(get("video:option").mounts!());
  assert.deepEqual(mounts.map((m) => m.target), [VIDEO_TOOLS_PATH, VIDEO_WORKER_DOC_PATH]);
  assert.ok(mounts.every((m) => existsSync(m.source)));
  assert.ok(existsSync(join(mounts[0].source, "render.py")) && existsSync(join(mounts[0].source, "_common.py")));
  assert.throws(() => checkMounts([{ source: "/tmp/x", target: "/work/.video-tools" }]), /under \/opt\/job/);
  assert.throws(() => checkMounts([{ source: "/tmp/x", target: "/opt/job/../etc" }]), /under \/opt\/job/);
  assert.throws(() => checkMounts([{ source: "relative", target: "/opt/job/x" }]), /absolute/);
  for (const name of ["animatic", "option", "review", "revise", "deliver"]) {
    const text = get(`video:${name}`).prompt!(
      name === "animatic" ? animaticInput.parse({ brief: "b" }) : name === "option" ? { name: "a-x", title: "A", direction: "d" } : name === "review" ? { options: [{ name: "a-x", title: "A", status: "ok" }] } : { option: "a-x", note: "n", resolutions: ["1080p"], zip: true },
      render,
    );
    assert.match(text, /\/opt\/job\/WORKER\.md/, name);
    assert.doesNotMatch(text, /\.video-tools|WORKER\.md` in the workspace/, name);
  }
});

test("option lines escape worker-supplied titles and errors and link only app-built URLs", () => {
  assert.equal(escapeMd("A](https://evil.example)"), "A\\]\\(https://evil.example\\)");
  const lines = optionLines(
    { url: "/artifacts/abc23456/", title: null, items: [{ label: "x", video: "/artifacts/abc23456/media/a%20b.mp4", poster: null }] },
    [
      { name: "a-x", title: "**A** [x](https://evil.example)", video: "renders/a b.mp4", sheet: null, status: "ok", summary: null, error: null },
      { name: "b-x", title: "B", video: null, sheet: null, status: "error", summary: null, error: "boom [y](https://evil.example)" },
    ],
  );
  assert.equal(lines[0], "- **\\*\\*A\\*\\* \\[x\\]\\(https://evil.example\\)**: [video](/artifacts/abc23456/media/a%20b.mp4)");
  assert.doesNotMatch(lines[1], /\]\(https/);
});

test("animatic fans in to one review step once at least one option finished", async () => {
  const animatic = get("video:animatic");
  const options = [
    child(10, "video:option", "ok", { name: "a-prism", title: "A: Prism" }, { summary: "good", data: { option: { name: "a-prism", title: "A: Prism", video: "renders/a-prism-1080p.mp4" } } }),
    child(11, "video:option", "error", { name: "b-slam", title: "B: Slam" }),
  ];
  const spec = await animatic.afterChildren!({}, complete({ status: "waiting_children", children: options }));
  assert.ok(spec);
  assert.equal(spec!.type, "video:review");
  const parsed = reviewInput.parse(spec!.input);
  assert.deepEqual(parsed.options.map((o) => [o.name, o.status, o.video]), [
    ["a-prism", "ok", "renders/a-prism-1080p.mp4"],
    ["b-slam", "error", "renders/b-slam-1080p.mp4"],
  ]);
  const none = await animatic.afterChildren!({}, complete({ children: [options[1]] }));
  assert.equal(none, null);
});

test("review step publishes the review dir and attaches link + option videos", async () => {
  published.length = 0;
  const review = get("video:review");
  const result = await review.onComplete!(
    { summary: "A is strongest", files: ["review.json"], data: { review_dir: "artifacts/review", options: [{ name: "a-prism", title: "A: Prism", video: "renders/a-prism-1080p.mp4" }, { name: "b-slam", title: "B: Slam", video: "renders/b-slam-1080p.mp4" }] } },
    complete(),
  );
  assert.deepEqual(published, [{ workspaceId: "ws1", dir: "artifacts/review", title: "Acme partner intro", userId: 3, threadId: "t1" }]);
  assert.ok(result);
  assert.deepEqual(result!.artifacts, ["abc23456"]);
  assert.equal(result!.files![0], "artifacts/review/index.html");
  const data = result!.data as { preview: { url: string; items: Array<{ label: string; video: string; poster: string | null }> } };
  assert.equal(data.preview.url, "/artifacts/abc23456/");
  assert.deepEqual(data.preview.items, [
    { label: "A: Prism", video: "/artifacts/abc23456/media/a-prism-1080p.mp4", poster: "/artifacts/abc23456/media/a-prism-1080p-poster.jpg" },
    { label: "B: Slam", video: "/artifacts/abc23456/media/b-slam-1080p.mp4", poster: null },
  ]);

  // A failed run publishes nothing; a bad review_dir falls back to artifacts/review.
  published.length = 0;
  await review.onComplete!({ summary: "x" }, complete({ status: "error" }));
  assert.equal(published.length, 0);
  await review.onComplete!({ data: { review_dir: "../../etc" } }, complete());
  assert.equal(published[0].dir, "artifacts/review");
});

test("publish failures are reported in the summary, not thrown", async () => {
  const saved = publishImpl;
  publishImpl = async () => {
    throw new Error("artifacts/review exceeds the bundle cap");
  };
  try {
    const result = await get("video:revise").onComplete!({ summary: "Removed the box." }, complete());
    assert.match(result!.summary!, /could not be published: artifacts\/review exceeds the bundle cap/);
    assert.equal(result!.artifacts, undefined);
  } finally {
    publishImpl = saved;
  }
});

test("animatic completion lists the review page and each option's video", async () => {
  const preview = buildPreview(
    { shortCode: "abc23456", url: "/artifacts/abc23456", created: true, totalBytes: 1, files: ["index.html", "media/a-prism-1080p.mp4"] },
    "Acme",
    [{ name: "a-prism", title: "A: Prism", video: "renders/a-prism-1080p.mp4" }],
  );
  const children = [
    child(10, "video:option", "ok", { name: "a-prism", title: "A: Prism" }, { data: { option: { video: "renders/a-prism-1080p.mp4" } } }),
    child(11, "video:option", "error", { name: "b-slam", title: "B: Slam" }),
    child(12, "video:review", "ok", { options: [] }, { summary: "Go with A.", data: { review_dir: "artifacts/review", preview, published: { code: "abc23456" } } }, "after"),
  ];
  const result = await get("video:animatic").onComplete!({ summary: "planned", files: ["brief.json", "lots", "of", "files"] }, complete({ children }));
  const summary = result!.summary!;
  assert.match(summary, /\*\*1 of 2 options are up:\*\* \[review page\]\(\/artifacts\/abc23456\/\)/);
  assert.match(summary, /- \*\*A: Prism\*\*: \[video\]\(\/artifacts\/abc23456\/media\/a-prism-1080p\.mp4\)/);
  assert.match(summary, /- \*\*B: Slam\*\*: error \(render failed\)/);
  assert.match(summary, /Go with A\./);
  assert.deepEqual(result!.files, ["artifacts/review/index.html", "renders/a-prism-1080p.mp4"]);
  assert.equal((result!.data as { preview: unknown }).preview, preview);
});

test("buildPreview falls back to every published video", () => {
  const p = buildPreview({ shortCode: "c", url: "/artifacts/c", created: false, totalBytes: 1, files: ["index.html", "media/x.mp4", "dl.zip"] }, null, []);
  assert.deepEqual(p.items, [{ label: "x.mp4", video: "/artifacts/c/media/x.mp4", poster: null }]);
});

test("a worker-written preview never survives the publish step", async () => {
  const saved = publishImpl;
  publishImpl = async () => {
    throw new Error("disk full");
  };
  try {
    const result = await get("video:review").onComplete!({ data: { preview: { url: "/artifacts/someoneelse/" }, published: { code: "x" } } }, complete());
    const data = result!.data as Record<string, unknown>;
    assert.equal(data.preview, undefined);
    assert.equal(data.published, undefined);
    assert.equal(data.publishError, "disk full");
  } finally {
    publishImpl = saved;
  }
});
