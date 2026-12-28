import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildTierClassifierPrompt,
  buildTierDecisionRequest,
  normalizeClassifierGuidance,
  resolveModelPolicy,
  stickyTierToPromote,
} from "../src/runtime/model-policy.js";
import { shouldVerify } from "../src/runtime/verification.js";

const AUTO_POLICY = {
  strategy: "auto",
  // no classifier_model → regex path, deterministic for tests
  tiers: { base: "model-base", mid: "model-mid", top: "model-top" },
};

test("regex tier routing carries a verify hint", async () => {
  // top-tier signal → verify
  const debug = await resolveModelPolicy({ policy: AUTO_POLICY, text: "can you debug this checkout failure?" });
  assert.equal(debug.tier, "top");
  assert.equal(debug.verify, true);

  // factual/technical ask without a top signal → verify
  const docs = await resolveModelPolicy({ policy: AUTO_POLICY, text: "is there a docs page for the stripe gateway?" });
  assert.equal(docs.verify, true);

  // chitchat → skip
  const chat = await resolveModelPolicy({ policy: AUTO_POLICY, text: "thanks, sounds good!" });
  assert.equal(chat.tier, "base");
  assert.equal(chat.verify, false);
});

test("image turns route top tier and verify", async () => {
  const result = await resolveModelPolicy({ policy: AUTO_POLICY, text: "ok", hasImages: true });
  assert.equal(result.tier, "top");
  assert.equal(result.verify, true);
});

test("plain string tier value resolves without reasoning effort", async () => {
  const result = await resolveModelPolicy({
    policy: AUTO_POLICY,
    text: "debug why this fails",
  });

  assert.equal(result.modelId, "model-top");
  assert.equal(result.reasoningEffort, undefined);
});

test("object tier value resolves model and reasoning effort", async () => {
  const result = await resolveModelPolicy({
    policy: {
      ...AUTO_POLICY,
      tiers: {
        ...AUTO_POLICY.tiers,
        top: { model: "model-top-reasoning", reasoning_effort: "high" },
      },
    },
    text: "debug why this fails",
  });

  assert.equal(result.modelId, "model-top-reasoning");
  assert.equal(result.reasoningEffort, "high");
});

test("object tier value missing model throws", async () => {
  await assert.rejects(
    resolveModelPolicy({
      policy: {
        ...AUTO_POLICY,
        tiers: {
          ...AUTO_POLICY.tiers,
          top: { reasoning_effort: "high" },
        },
      },
      text: "debug why this fails",
    }),
    /No model configured for tier "top"/,
  );
});

test("sticky tier floors future auto routing without hiding proposed tier", async () => {
  const result = await resolveModelPolicy({
    policy: AUTO_POLICY,
    text: "thanks, sounds good!",
    stickyTier: "top",
  });

  assert.equal(result.proposedTier, "base");
  assert.equal(result.tier, "top");
  assert.equal(result.reason, "default+sticky-top");
});

test("policy minimum tier and sticky tier both act as floors", async () => {
  const result = await resolveModelPolicy({
    policy: { ...AUTO_POLICY, minimum_tier: "mid" },
    text: "thanks, sounds good!",
    stickyTier: "top",
  });

  assert.equal(result.proposedTier, "base");
  assert.equal(result.tier, "top");
});

test("fixed strategy still produces a verify hint", async () => {
  const fixed = { strategy: "fixed", model: "model-fixed" };
  const technical = await resolveModelPolicy({ policy: fixed, text: "what version deprecated this shortcode?" });
  assert.equal(technical.method, "fixed");
  assert.equal(technical.verify, true);
  const casual = await resolveModelPolicy({ policy: fixed, text: "good morning" });
  assert.equal(casual.verify, false);
});

test("shouldVerify gates by mode and per-turn hint", () => {
  const on = { enabled: true, mode: "on" };
  const auto = { enabled: true, mode: "auto" };
  const off = { enabled: false, mode: "off" };

  assert.equal(shouldVerify(on, false), true); // "on" ignores the hint
  assert.equal(shouldVerify(auto, true), true);
  assert.equal(shouldVerify(auto, false), false);
  assert.equal(shouldVerify(auto, undefined), true); // missing hint → fail toward accuracy
  assert.equal(shouldVerify(off, true), false);
  assert.equal(shouldVerify(null, true), false);
});

test("image_routing defaults to upgrading image turns to the top tier", async () => {
  const decision = await resolveModelPolicy({ policy: AUTO_POLICY, text: "what is this?", hasImages: true });
  assert.equal(decision.tier, "top");
  assert.equal(decision.reason, "image-attached");
});

test("image_routing: keep routes image turns on their text like any other turn", async () => {
  const policy = { ...AUTO_POLICY, image_routing: "keep" };
  const chitchat = await resolveModelPolicy({ policy, text: "nice, thanks", hasImages: true });
  assert.notEqual(chitchat.tier, "top", "an image alone must not force the top tier");
  assert.notEqual(chitchat.reason, "image-attached");

  // Text signals still route normally with images present.
  const hard = await resolveModelPolicy({ policy, text: "debug why this checkout fails", hasImages: true });
  assert.equal(hard.tier, "top");
  assert.equal(hard.reason !== "image-attached", true);
});

test("resolveImageRouting accepts booleans and aliases, defaulting to upgrade", async () => {
  const { resolveImageRouting } = await import("../src/runtime/model-policy.js");
  assert.equal(resolveImageRouting({}), "upgrade");
  assert.equal(resolveImageRouting({ image_routing: "" }), "upgrade");
  assert.equal(resolveImageRouting({ image_routing: "upgrade" }), "upgrade");
  assert.equal(resolveImageRouting({ image_routing: true }), "upgrade");
  assert.equal(resolveImageRouting({ image_routing: "keep" }), "keep");
  assert.equal(resolveImageRouting({ image_routing: "KEEP" }), "keep");
  assert.equal(resolveImageRouting({ image_routing: "none" }), "keep");
  assert.equal(resolveImageRouting({ image_routing: false }), "keep");
  // Unknown values keep the safe default rather than silently dropping images.
  assert.equal(resolveImageRouting({ image_routing: "banana" }), "upgrade");
});

test("image_routing: keep still lets a minimum_tier floor apply", async () => {
  const policy = { ...AUTO_POLICY, image_routing: "keep", minimum_tier: "mid" };
  const decision = await resolveModelPolicy({ policy, text: "hi", hasImages: true });
  assert.equal(decision.tier, "mid");
});

test("uniform tiers skip the classifier and keep the regex verify hint", async () => {
  const policy = {
    strategy: "auto",
    classifier_model: "typesafe/jev-1.14",
    tiers: {
      base: { model: "model-same", reasoning_effort: "high" },
      mid: { model: "model-same", reasoning_effort: "high" },
      top: { model: "model-same", reasoning_effort: "high" },
    },
  };
  const result = await resolveModelPolicy({ policy, text: "can you debug this checkout failure?" });
  assert.equal(result.method, "uniform-tiers");
  assert.equal(result.reason, "uniform-tiers");
  assert.equal(result.modelId, "model-same");
  assert.equal(result.reasoningEffort, "high");
  assert.equal(result.verify, true);

  const chat = await resolveModelPolicy({ policy, text: "thanks, sounds good!" });
  assert.equal(chat.method, "uniform-tiers");
  assert.equal(chat.verify, false);
});

test("tiers sharing a model but not a reasoning effort fall through to normal tier routing", async () => {
  const policy = {
    strategy: "auto",
    tiers: {
      base: "model-same",
      mid: "model-same",
      top: { model: "model-same", reasoning_effort: "high" },
    },
  };
  const result = await resolveModelPolicy({ policy, text: "can you debug this checkout failure?" });
  assert.equal(result.method, "regex");
  assert.equal(result.tier, "top");
  assert.equal(result.reasoningEffort, "high");
});

test("tiers inheriting the policy reasoning effort count as uniform", async () => {
  const policy = {
    strategy: "auto",
    reasoning_effort: "high",
    tiers: {
      base: "model-same",
      mid: "model-same",
      top: { model: "model-same", reasoning_effort: "high" },
    },
  };
  const result = await resolveModelPolicy({ policy, text: "can you debug this checkout failure?" });
  assert.equal(result.method, "uniform-tiers");
});

test("uniform-tier check ignores reasoning effort case", async () => {
  const policy = {
    strategy: "auto",
    tiers: {
      base: { model: "model-same", reasoning_effort: "high" },
      mid: { model: "model-same", reasoning_effort: "High" },
      top: { model: "model-same", reasoning_effort: "HIGH" },
    },
  };
  const result = await resolveModelPolicy({ policy, text: "thanks!" });
  assert.equal(result.method, "uniform-tiers");
});

test("uniform-tier turns never promote a sticky tier; routed turns do", async () => {
  const uniform = await resolveModelPolicy({
    policy: { strategy: "auto", tiers: { base: "model-same", mid: "model-same", top: "model-same" } },
    text: "can you debug this checkout failure?",
  });
  assert.equal(uniform.tier, "top");
  assert.equal(stickyTierToPromote(uniform), null);

  const routed = await resolveModelPolicy({ policy: AUTO_POLICY, text: "can you debug this checkout failure?" });
  assert.equal(stickyTierToPromote(routed), "top");

  const floored = await resolveModelPolicy({ policy: AUTO_POLICY, text: "thanks!", stickyTier: "top" });
  assert.equal(floored.tier, "top");
  assert.equal(stickyTierToPromote(floored), "base");
});

test("classifier_guidance accepts a string or a list and drops empty entries", (t) => {
  const logged = [];
  t.mock.method(console, "error", (message) => logged.push(message));
  assert.equal(normalizeClassifierGuidance("  Rule A.  "), "Rule A.");
  assert.equal(normalizeClassifierGuidance(undefined), "");
  assert.equal(normalizeClassifierGuidance([]), "");
  assert.deepEqual(logged, [], "missing or empty guidance is not an error");
});

test("classifier_guidance logs each non-string entry it drops", (t) => {
  const logged = [];
  t.mock.method(console, "error", (message) => logged.push(message));
  // `- top: drafts for project-alpha` in YAML parses as a map, not a string.
  const guidance = ["Rule A.", "", 42, { top: "drafts for project-alpha" }, "  Rule B."];
  assert.equal(normalizeClassifierGuidance(guidance), "Rule A.\nRule B.");
  assert.deepEqual(logged, [
    "[model-policy] classifier_guidance entry ignored (expected string)",
    "[model-policy] classifier_guidance entry ignored (expected string)",
  ]);
});

test("chat classifier prompt carries deployment rules before the conversation", () => {
  const prompt = buildTierClassifierPrompt("draft the notice for project-alpha", "USER: hi", {
    tiers: { base: "model-base", mid: "model-mid", top: "model-top" },
    guidance: ["Turns that draft text an external reader will receive go to top."],
  });
  const rules = prompt.indexOf("Deployment routing rules.");
  assert.ok(rules > prompt.indexOf("Pick the LOWEST tier"), "rules follow the generic tier guidance");
  assert.ok(rules < prompt.indexOf("Recent conversation:"), "rules precede the conversation");
  assert.match(prompt, /take precedence over the tier descriptions and the lowest-tier preference/);
  assert.match(prompt, /Turns that draft text an external reader will receive go to top\./);
});

// The chat classifier prompt as it was before classifier_guidance existed
// (no tier models, empty conversation). Pinned so an edit to the prompt is a
// deliberate change, not a side effect.
const PROMPT_WITHOUT_GUIDANCE = [
  "Pick the best response tier for the next assistant turn, and whether the reply should get a claims-verification pass.",
  "Return JSON only: {\"tier\":\"base|mid|top\",\"verify\":true|false,\"reason\":\"short reason\"}",
  "",
  "Pick the LOWEST tier that can do the job well. Only escalate when the task genuinely needs it. When torn between two tiers, choose the lower one.",
  "",
  "base: simple chat, acknowledgements, lightweight Q&A.",
  "mid: writing, editing, normal technical help, and single-step factual lookups — including ones that call a tool to fetch and report a value (e.g. \"how many unique visits last week via GA4\", reading a file, looking up one doc). Using a tool does NOT by itself mean top.",
  "top: multi-step reasoning, debugging, architecture, or synthesizing across several sources/documents into one coherent answer (e.g. \"how do I sell a private coaching program with drip content + payment gating\" must combine memberships, drip, access plans, and recurring billing — that is top).",
  "",
  "verify=true when the reply will likely assert checkable factual claims: how a product/plugin/API behaves, code or configuration guidance, versions, links/docs, troubleshooting an error. Questions about the assistant's own capabilities, skills, or access also count — self-descriptions are checkable claims (2026-06-09 replay: a capability answer fabricated a skill list).",
  "verify=false for chitchat, acknowledgements, opinions, scheduling, copy-editing requests, and purely creative writing.",
  "",
  "Recent conversation:",
  "(none)",
  "",
  "Latest user message:",
  "hello",
].join("\n");

test("chat classifier prompt is unchanged without guidance", () => {
  assert.equal(buildTierClassifierPrompt("hello", "", {}), PROMPT_WITHOUT_GUIDANCE);
  assert.equal(buildTierClassifierPrompt("hello", "", { guidance: ["", "  "] }), PROMPT_WITHOUT_GUIDANCE);
});

test("Decisions request carries deployment rules only when configured", () => {
  const { state } = buildTierDecisionRequest("draft the notice", "", {
    guidance: "Turns that draft text an external reader will receive go to top.",
  });
  assert.equal(state.deployment_rules, "Turns that draft text an external reader will receive go to top.");
  assert.match(state.deployment_rules_precedence, /lowest-tier preference/);

  const { state: plain } = buildTierDecisionRequest("draft the notice", "", {});
  assert.equal("deployment_rules" in plain, false);
});
