import { createHash } from "node:crypto";
import { generateText } from "ai";
import { getLanguageModel } from "../providers/language-model.js";
import { getModelDefinition } from "../providers/catalog.js";

// Vision analysis for models that can't take image input.
//
// A text-only model (GLM, etc.) gets images as text references plus the
// analyze_image tool; calling it runs one image through a vision model and
// returns a text description the caller can quote and reason over. This is the
// disclosed, deterministic vision hop — it never swaps the answering model.

const DEFAULT_ANALYSIS_MODELS = ["google/gemini-2.5-flash", "openai/gpt-5.4-mini", "claude-sonnet-4-6"];
const DESCRIPTION_CACHE_MAX = 200;
const descriptionCache = new Map();

const SYSTEM_PROMPT = [
  "You are a vision analyst serving another model that cannot see images.",
  "Describe what is actually in the image with enough specificity that the reader can answer questions about it without seeing it.",
  "Transcribe visible text, labels, numbers, code, and error messages verbatim.",
  "For screenshots: name the app/page, the visible UI elements, and any state (errors, selections, values).",
  "For charts: state the chart type, axes, series, and the concrete values or trend.",
  "Report only what is visible. Mark anything uncertain as uncertain. Never invent detail.",
].join(" ");

function isImageCapable(modelId) {
  try {
    return Boolean(getModelDefinition(modelId)?.supportsImages);
  } catch {
    return false;
  }
}

/**
 * Pick the model that answers analyze_image calls.
 *
 * Order: deployment `images.analysis_model` → the policy's `vision_model` →
 * the policy's image-capable tier models (top first) → built-in defaults.
 * Every candidate is checked against the catalog, so a stale config id falls
 * through instead of failing the tool call.
 */
export function resolveImageAnalysisModel({ deployment = {}, policy = {} } = {}) {
  const tierModels = ["top", "mid", "base"].map((tier) => {
    const entry = policy?.tiers?.[tier];
    return typeof entry === "string" ? entry : entry?.model;
  });
  const candidates = [
    deployment.images?.analysis_model,
    policy.vision_model,
    ...tierModels,
    ...DEFAULT_ANALYSIS_MODELS,
  ];
  for (const candidate of candidates) {
    if (candidate && isImageCapable(candidate)) return candidate;
  }
  return null;
}

function imageKey(image) {
  if (image?.id) return String(image.id);
  if (image?.url) return String(image.url);
  if (Buffer.isBuffer(image?.buffer)) {
    return createHash("sha256").update(image.buffer).digest("hex").slice(0, 32);
  }
  return String(image?.name || "unknown");
}

function cacheSet(key, value) {
  if (descriptionCache.size >= DESCRIPTION_CACHE_MAX) {
    descriptionCache.delete(descriptionCache.keys().next().value);
  }
  descriptionCache.set(key, value);
}

export function clearImageDescriptionCache() {
  descriptionCache.clear();
}

/**
 * Describe one image with a vision model.
 *
 * Results are cached per image + model + question so a multi-turn thread pays
 * for a given look once. Returns { ok, description, model, cached } or
 * { ok: false, error }.
 */
export async function describeImage({
  image,
  question = "",
  modelId,
  maxOutputTokens = 900,
  generate = generateText,
  resolveModel = getLanguageModel,
} = {}) {
  if (!image?.buffer || !image?.mediaType) {
    return { ok: false, error: "No image data available to analyze." };
  }
  if (!modelId) {
    return { ok: false, error: "No image-capable analysis model is configured (images.analysis_model)." };
  }

  const normalizedQuestion = String(question || "").trim();
  const cacheKey = `${imageKey(image)}:${modelId}:${normalizedQuestion.toLowerCase()}`;
  const cached = descriptionCache.get(cacheKey);
  if (cached) return { ...cached, cached: true };

  const promptText = normalizedQuestion
    ? `Question about this image: ${normalizedQuestion}\n\nAnswer the question, then add any other visible detail that matters.`
    : "Describe this image.";

  try {
    const result = await generate({
      model: resolveModel(modelId),
      system: SYSTEM_PROMPT,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: promptText },
            { type: "image", image: image.buffer, mediaType: image.mediaType },
          ],
        },
      ],
      maxOutputTokens,
    });
    const description = String(result?.text || "").trim();
    if (!description) return { ok: false, error: `Analysis model ${modelId} returned no description.` };
    const value = { ok: true, description, model: modelId };
    cacheSet(cacheKey, value);
    return { ...value, cached: false };
  } catch (error) {
    return { ok: false, error: `Image analysis failed via ${modelId}: ${error.message}` };
  }
}

/**
 * Flatten a turn's images (thread history oldest-first, then this message's
 * attachments) into a stable, 1-indexed list the analyze_image tool and the
 * text-reference note both address by `ref`.
 */
export function collectTurnImages({ history = [], images = [] } = {}) {
  const collected = [];
  const seen = new Set();
  const push = (image, source) => {
    if (!image?.buffer) return;
    const key = imageKey(image);
    if (seen.has(key)) return;
    seen.add(key);
    collected.push({
      ref: collected.length + 1,
      name: image.name || `image-${collected.length + 1}`,
      source,
      id: image.id || null,
      url: image.url || null,
      mediaType: image.mediaType,
      buffer: image.buffer,
    });
  };
  for (const entry of history) {
    for (const image of entry?.images || []) push(image, "thread");
  }
  for (const image of images) push(image, "current");
  return collected;
}

/** Match a user/model-supplied image selector against a collected image list. */
export function findTurnImage(turnImages = [], selector) {
  if (!turnImages.length) return null;
  const raw = String(selector ?? "").trim();
  if (!raw) return turnImages[turnImages.length - 1];
  if (/^\d+$/.test(raw)) return turnImages.find((image) => image.ref === Number(raw)) || null;
  const lower = raw.toLowerCase();
  return (
    turnImages.find((image) => image.name?.toLowerCase() === lower) ||
    turnImages.find((image) => image.id === raw) ||
    turnImages.find((image) => image.name?.toLowerCase().includes(lower)) ||
    null
  );
}
