import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildConversationMessages,
  buildMessagesForModel,
} from "../src/runtime/turn-handler.js";
import {
  clearImageDescriptionCache,
  collectTurnImages,
  describeImage,
  findTurnImage,
  resolveImageAnalysisModel,
} from "../src/runtime/image-analysis.js";
import { buildTools } from "../src/runtime/tools.js";

const png = Buffer.from("fake-png-bytes");
const jpg = Buffer.from("fake-jpg-bytes");

function threadWithImage() {
  return [
    {
      role: "user",
      content: "look at this chart",
      user_name: "alex",
      images: [{ id: "F123", name: "chart.png", url: "https://files.slack.com/F123", mediaType: "image/png", buffer: png }],
    },
    { role: "assistant", content: "Nice chart." },
  ];
}

test("text-only model gets thread images as references, never image parts", () => {
  const messages = buildMessagesForModel({
    systemParts: { stable: "sys", dynamic: "" },
    history: threadWithImage(),
    text: "what was the takeaway?",
    context: {},
    modelDefinition: { provider: "openai-compatible", supportsImages: false },
    images: [],
  });
  const imageParts = messages.flatMap((message) =>
    Array.isArray(message.content) ? message.content.filter((part) => part.type === "image") : [],
  );
  assert.equal(imageParts.length, 0, "no image parts may reach a text-only model");
  const referenced = messages.find((message) => String(message.content).includes("chart.png"));
  assert.ok(referenced, "the image should survive as a text reference");
});

test("image-capable model still gets thread images as image parts", () => {
  const messages = buildMessagesForModel({
    systemParts: { stable: "sys", dynamic: "" },
    history: threadWithImage(),
    text: "what was the takeaway?",
    context: {},
    modelDefinition: { provider: "openai", supportsImages: true },
    images: [],
  });
  const imageParts = messages.flatMap((message) =>
    Array.isArray(message.content) ? message.content.filter((part) => part.type === "image") : [],
  );
  assert.equal(imageParts.length, 1);
  assert.equal(imageParts[0].image, png);
});

test("current-turn images degrade to references when parts are disallowed", () => {
  const messages = buildConversationMessages([], "what is this?", {
    images: [{ name: "shot.png", mediaType: "image/png", buffer: png }],
    allowImageParts: false,
  });
  const last = messages[messages.length - 1];
  assert.equal(typeof last.content, "string");
  assert.match(last.content, /shot\.png/);
});

test("collectTurnImages numbers thread images before current attachments and dedupes", () => {
  const history = threadWithImage();
  history[0].images.push({ id: "F123", name: "chart.png", mediaType: "image/png", buffer: png }); // dupe id
  const turnImages = collectTurnImages({
    history,
    images: [{ name: "new.jpg", mediaType: "image/jpeg", buffer: jpg }],
  });
  assert.deepEqual(turnImages.map((image) => [image.ref, image.name, image.source]), [
    [1, "chart.png", "thread"],
    [2, "new.jpg", "current"],
  ]);
});

test("findTurnImage resolves by ref number, exact name, partial name, and defaults to newest", () => {
  const turnImages = collectTurnImages({
    history: threadWithImage(),
    images: [{ name: "new.jpg", mediaType: "image/jpeg", buffer: jpg }],
  });
  assert.equal(findTurnImage(turnImages, "1").name, "chart.png");
  assert.equal(findTurnImage(turnImages, "new.jpg").name, "new.jpg");
  assert.equal(findTurnImage(turnImages, "chart").name, "chart.png");
  assert.equal(findTurnImage(turnImages, "").name, "new.jpg");
  assert.equal(findTurnImage(turnImages, "nope.png"), null);
});

test("resolveImageAnalysisModel prefers config, then vision_model, then image-capable tiers", () => {
  assert.equal(
    resolveImageAnalysisModel({
      deployment: { images: { analysis_model: "google/gemini-3.5-flash" } },
      policy: { vision_model: "claude-sonnet-4-6" },
    }),
    "google/gemini-3.5-flash",
  );
  assert.equal(
    resolveImageAnalysisModel({ deployment: {}, policy: { vision_model: "claude-sonnet-4-6" } }),
    "claude-sonnet-4-6",
  );
  // A text-only configured id is skipped rather than returned.
  assert.equal(
    resolveImageAnalysisModel({
      deployment: { images: { analysis_model: "z-ai/glm-5.2" } },
      policy: { tiers: { base: "z-ai/glm-5.2", top: "openai/gpt-5.4" } },
    }),
    "openai/gpt-5.4",
  );
});

test("describeImage caches per image + question and reports failures as text", async () => {
  clearImageDescriptionCache();
  // Stub the provider lookup so the test does not depend on provider env vars.
  const resolveModel = (id) => ({ modelId: id });
  let calls = 0;
  const generate = async () => {
    calls += 1;
    return { text: "A bar chart with three bars." };
  };
  const image = { id: "F123", name: "chart.png", mediaType: "image/png", buffer: png };
  const first = await describeImage({ image, question: "what type of chart?", modelId: "google/gemini-3.5-flash", generate, resolveModel });
  const second = await describeImage({ image, question: "what type of chart?", modelId: "google/gemini-3.5-flash", generate, resolveModel });
  assert.equal(first.ok, true);
  assert.equal(first.cached, false);
  assert.equal(second.cached, true);
  assert.equal(calls, 1, "a repeat look at the same image must not re-bill the vision model");

  const different = await describeImage({ image, question: "how many bars?", modelId: "google/gemini-3.5-flash", generate, resolveModel });
  assert.equal(different.cached, false);
  assert.equal(calls, 2);

  const failed = await describeImage({
    image,
    modelId: "google/gemini-3.5-flash",
    generate: async () => { throw new Error("upstream 500"); },
    resolveModel,
  });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /upstream 500/);

  const noModel = await describeImage({ image, modelId: null, generate, resolveModel });
  assert.equal(noModel.ok, false);
  assert.match(noModel.error, /analysis model/i);
});

const acl = { tools: { enabled: true, allow: ["analyze_image"] } };
const deployment = { deployment: { id: "test" }, memory: {}, history: {} };
const context = { platform: "slack", workspace: "acme", userId: "U1" };

test("analyze_image is registered only when the turn has unviewable images", () => {
  const without = buildTools({ context, profile: {}, deployment, acl });
  assert.equal(without, undefined, "no images: nothing in the allow-list is buildable");

  const turnImages = collectTurnImages({ history: threadWithImage(), images: [] });
  const withImages = buildTools({
    context,
    profile: {},
    deployment,
    acl,
    turnImages,
    imageAnalysisModel: "google/gemini-3.5-flash",
  });
  assert.ok(withImages?.analyze_image, "images present: the tool is offered");
  assert.match(withImages.analyze_image.description, /chart\.png/, "the description lists available images");
});

test("analyze_image stays out of reach when the ACL denies it", () => {
  const turnImages = collectTurnImages({ history: threadWithImage(), images: [] });
  const tools = buildTools({
    context,
    profile: {},
    deployment,
    acl: { tools: { enabled: true, allow: ["recall_memory"], deny: ["analyze_image"] } },
    turnImages,
    imageAnalysisModel: "google/gemini-3.5-flash",
  });
  assert.equal(tools?.analyze_image, undefined);
});

test("analyze_image reports a bad selector instead of guessing an image", async () => {
  const turnImages = collectTurnImages({ history: threadWithImage(), images: [] });
  const tools = buildTools({
    context,
    profile: {},
    deployment,
    acl,
    turnImages,
    imageAnalysisModel: "google/gemini-3.5-flash",
  });
  const output = await tools.analyze_image.execute({ image: "nope.png" });
  assert.match(String(output?.output ?? output), /No image matched/);
});

// ─── bundled skill discovery ───

test("the bundled analyze-image skill is discoverable with no deployment skills dir", async () => {
  const { discoverSkills, BUNDLED_SKILLS_DIR } = await import("../src/runtime/skills/discover.js");
  const skills = await discoverSkills(undefined);
  const skill = skills.find((entry) => entry.name === "analyze-image");
  assert.ok(skill, "analyze-image ships with the repo");
  assert.ok(skill.filename.startsWith(BUNDLED_SKILLS_DIR));
  assert.ok(skill.params.includes("FILE_PATH"));
  assert.ok(skill.gate_patterns.length > 0);
});

test("a deployment skill shadows the bundled skill of the same name", async () => {
  const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { discoverSkills } = await import("../src/runtime/skills/discover.js");

  const dir = await mkdtemp(join(tmpdir(), "skills-shadow-"));
  await mkdir(join(dir, "analyze-image"), { recursive: true });
  await writeFile(
    join(dir, "analyze-image", "SKILL.md"),
    "---\nname: analyze-image\nexecution: background\ndescription: local override\n---\n\nlocal body\n",
  );

  const skills = await discoverSkills(dir);
  const matches = skills.filter((entry) => entry.name === "analyze-image");
  assert.equal(matches.length, 1, "a name resolves once");
  assert.equal(matches[0].description, "local override");
});

test("the bundled analyze-image skill never enters the NL suggestion pool", async () => {
  // Regression: its gate patterns matched "what's in this screenshot", so the
  // classifier hijacked image turns into a 40s background skill run instead of
  // letting the model call the analyze_image tool inline.
  const { discoverSkills } = await import("../src/runtime/skills/discover.js");
  const skills = await discoverSkills(undefined);
  const skill = skills.find((entry) => entry.name === "analyze-image");
  assert.equal(skill.explicit, true, "must be explicit so NL detection skips it");

  const nlSkills = skills.filter((entry) => !entry.explicit);
  assert.equal(nlSkills.some((entry) => entry.name === "analyze-image"), false);

  // Nothing left that a plain image question can trip.
  for (const pattern of skill.gate_patterns) {
    const re = new RegExp(pattern, "i");
    assert.equal(re.test("what's in this screenshot?"), false, `pattern ${pattern} still matches chat`);
    assert.equal(re.test("describe this image"), false, `pattern ${pattern} still matches chat`);
  }
});

// ─── council review fixes (PR #154) ───

test("image_routing: keep is not overridden by a configured vision_model", async () => {
  const { resolveImageRouting } = await import("../src/runtime/model-policy.js");
  // The turn-handler gates the vision swap on this exact condition.
  const keepPolicy = { image_routing: "keep", vision_model: "claude-sonnet-4-6" };
  assert.equal(resolveImageRouting(keepPolicy) === "upgrade", false, "keep must not permit a vision swap");
  const upgradePolicy = { vision_model: "claude-sonnet-4-6" };
  assert.equal(resolveImageRouting(upgradePolicy) === "upgrade", true);
});

test("a model with undefined supportsImages is treated as text-only on both paths", () => {
  // A deployment-registered model missing the field used to get thread image
  // parts attached while routing assumed it was blind — bug 1 all over again.
  const messages = buildMessagesForModel({
    systemParts: { stable: "sys", dynamic: "" },
    history: threadWithImage(),
    text: "what did that show?",
    context: {},
    modelDefinition: { provider: "openai-compatible" }, // no supportsImages
    images: [],
  });
  const imageParts = messages.flatMap((message) =>
    Array.isArray(message.content) ? message.content.filter((part) => part.type === "image") : [],
  );
  assert.equal(imageParts.length, 0);
});

test("a non-background deployment file cannot shadow a bundled skill of the same name", async () => {
  const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { discoverSkills } = await import("../src/runtime/skills/discover.js");

  const dir = await mkdtemp(join(tmpdir(), "skills-shadow2-"));
  await mkdir(join(dir, "analyze-image"), { recursive: true });
  // Context-only (no `execution: background`) — must not claim the name.
  await writeFile(join(dir, "analyze-image", "SKILL.md"), "---\nname: analyze-image\ndescription: notes only\n---\n\nnotes\n");

  const skills = await discoverSkills(dir);
  const match = skills.find((entry) => entry.name === "analyze-image");
  assert.ok(match, "the bundled skill must still be found");
  assert.ok(match.filename.includes("plugins/gateway/skills"), `expected the bundled copy, got ${match.filename}`);
});
