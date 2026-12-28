// Delegate worker routing (lib/delegate/router.ts), profile resolution
// (lib/delegate/profiles.ts) and per-task resource limits (lib/delegate/complexity.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as RouterModule from "../lib/delegate/router";
import type * as ProfilesModule from "../lib/delegate/profiles";
import type * as ComplexityModule from "../lib/delegate/complexity";

const dataDir = mkdtempSync(join(tmpdir(), "delegate-routing-"));
process.env.DATA_DIR = dataDir;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { routeProfile }: typeof RouterModule = await import("../lib/delegate/router" + ".ts");
const { resolveProfile, genericProfile, ROUTABLE_PROFILES }: typeof ProfilesModule = await import(
  "../lib/delegate/profiles" + ".ts"
);
const { analyzeComplexity }: typeof ComplexityModule = await import("../lib/delegate/complexity" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

function writeProfile(slug: string, body: unknown) {
  const dir = join(dataDir, "context", "agents", slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "profile.json"), typeof body === "string" ? body : JSON.stringify(body));
}

test("auto-routing can only pick profiles without files/shell tools", () => {
  assert.deepEqual(ROUTABLE_PROFILES.map((p) => p.slug).sort(), ["analyst", "researcher", "writer"]);
  for (const profile of ROUTABLE_PROFILES) {
    assert.ok(!profile.toolsets.includes("files") && !profile.toolsets.includes("shell"), profile.slug);
  }
});

test("routeProfile sends research, writing and analysis tasks to their profiles", () => {
  assert.equal(routeProfile("Research background on acme's pricing and gather sources").slug, "researcher");
  assert.equal(routeProfile("Draft a newsletter intro for botley").slug, "writer");
  assert.equal(routeProfile("Evaluate the trade-offs and compare competitor positioning").slug, "analyst");
});

test("routeProfile matches signals case-insensitively", () => {
  assert.equal(routeProfile("REWRITE THIS EMAIL").slug, "writer");
});

test("routeProfile falls back to generic for empty, unmatched or tied tasks", () => {
  assert.equal(routeProfile("").slug, "generic");
  assert.equal(routeProfile(undefined as unknown as string).slug, "generic");
  assert.equal(routeProfile("ping the build server").slug, "generic");
  // "search" (researcher) vs "draft" (writer): one signal each.
  assert.equal(routeProfile("search then draft").slug, "generic");
});

test("routeProfile never auto-selects developer or reviewer, even for code tasks", () => {
  for (const task of ["refactor the auth module and fix the failing tests", "review this pull request diff"]) {
    assert.ok(!["developer", "reviewer"].includes(routeProfile(task).slug), task);
  }
});

test("resolveProfile: empty slug is generic, built-ins resolve, unknown slugs fall back to generic", () => {
  assert.deepEqual(resolveProfile(null), genericProfile());
  assert.deepEqual(resolveProfile(""), genericProfile());
  assert.equal(resolveProfile("developer").slug, "developer");
  assert.equal(resolveProfile("no-such-agent").slug, "generic");
});

test("resolveProfile: a valid disk profile overrides the built-in and gets schema defaults", () => {
  writeProfile("writer", { description: "Acme house style writer", modelTier: "top" });
  const profile = resolveProfile("writer");
  assert.deepEqual(profile, {
    slug: "writer",
    description: "Acme house style writer",
    modelTier: "top",
    toolsets: [],
    systemPromptExtra: "",
  });
});

test("resolveProfile: a disk profile can add a new agent slug", () => {
  writeProfile("botley", { description: "Botley helper", modelTier: "base", toolsets: ["web"] });
  assert.equal(resolveProfile("botley").slug, "botley");
  assert.deepEqual(resolveProfile("botley").toolsets, ["web"]);
});

test("resolveProfile: invalid disk profiles are ignored, not partially applied", () => {
  writeProfile("analyst", { description: "x", modelTier: "ultra" });
  assert.equal(resolveProfile("analyst").modelTier, "top");
  assert.equal(resolveProfile("analyst").description, "Strategy and deep analysis");

  writeProfile("researcher", { description: "x", modelTier: "base", toolsets: ["delegate"] });
  assert.deepEqual(resolveProfile("researcher").toolsets, ["web", "memory"]);

  writeProfile("broken", "{ not json");
  assert.equal(resolveProfile("broken").slug, "generic");
});

test("analyzeComplexity: short factual questions are trivial with the smallest budget", () => {
  assert.deepEqual(analyzeComplexity("What is the capital of France?"), {
    level: "trivial", maxRounds: 5, timeoutMs: 30_000, maxTokens: 2_000,
  });
});

test("analyzeComplexity: a trivial-looking question over 80 chars is not trivial", () => {
  const task = `What ${"x".repeat(90)}`;
  assert.equal(analyzeComplexity(task).level, "simple");
});

test("analyzeComplexity: plain tasks scale with length", () => {
  assert.equal(analyzeComplexity("Tidy up the acme release notes").level, "simple");
  assert.equal(analyzeComplexity("Tidy up ".repeat(25)).level, "moderate");
  assert.equal(analyzeComplexity("Tidy up ".repeat(60)).level, "complex");
  assert.equal(analyzeComplexity("Tidy up ".repeat(110)).level, "extensive");
});

test("analyzeComplexity: multi-step and research-then-build tasks are complex", () => {
  assert.equal(analyzeComplexity("This is a multi-step job").level, "complex");
  assert.equal(analyzeComplexity("Research competitors and then draft a summary").level, "complex");
  assert.equal(analyzeComplexity("compare plan A and plan B").level, "complex");
});

test("analyzeComplexity: exhaustive or whole-codebase tasks get the largest budget", () => {
  assert.deepEqual(analyzeComplexity("Do a deep dive on onboarding"), {
    level: "extensive", maxRounds: 40, timeoutMs: 300_000, maxTokens: 16_000,
  });
  assert.equal(analyzeComplexity("refactor the entire codebase").level, "extensive");
  assert.equal(analyzeComplexity("check every endpoint for auth").level, "extensive");
});

test("analyzeComplexity: extensive signals win over trivial ones", () => {
  assert.equal(analyzeComplexity("What is a thorough definition of done?").level, "extensive");
});

test("analyzeComplexity: empty and whitespace-only tasks are simple", () => {
  assert.equal(analyzeComplexity("").level, "simple");
  assert.equal(analyzeComplexity("   \n ").level, "simple");
  assert.equal(analyzeComplexity(undefined as unknown as string).level, "simple");
});
