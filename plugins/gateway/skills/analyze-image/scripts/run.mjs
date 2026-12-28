#!/usr/bin/env node
/**
 * analyze-image runner (bundled with Stranger Agents).
 *
 * Sends a local image file or image URL to a vision model and prints the
 * analysis as markdown.
 *
 * Model resolution, highest precedence first:
 *   --model <id>
 *   STRANGER_AGENTS_GATEWAY_IMAGE_ANALYSIS_MODEL   (deployment images.analysis_model)
 *   google/gemini-2.5-flash
 *
 * Transport is picked from the model id: a bare Google id (`gemini-...`) goes
 * to Google's Generative Language API, anything namespaced (`google/...`,
 * `openai/...`) goes to the OpenAI-compatible endpoint the gateway already
 * uses. So one config knob works whichever key a deployment has.
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";

const IMAGE_MIME_TYPES = new Map([
  [".avif", "image/avif"],
  [".bmp", "image/bmp"],
  [".gif", "image/gif"],
  [".heic", "image/heic"],
  [".heif", "image/heif"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
]);

// Inline image payload ceiling; base64 inflates bytes by ~4/3.
const MAX_IMAGE_BYTES = 14 * 1024 * 1024;
const DEFAULT_MODEL = process.env.STRANGER_AGENTS_GATEWAY_IMAGE_ANALYSIS_MODEL || "google/gemini-2.5-flash";
const OUT_ROOT = process.env.STRANGER_AGENTS_GATEWAY_IMAGE_ANALYSIS_DIR
  || join(process.env.AGENT_HOME || process.cwd(), "data/image-analysis");

const MODE_PROMPTS = {
  describe: `Describe this image so someone who cannot see it can reason about it.

# WHAT THIS IS
The kind of image (photo, screenshot, chart, diagram, document scan, artwork) and its apparent purpose.

# WHAT IS VISIBLE
People, objects, layout, colors, and composition. Transcribe any visible text verbatim.

# NOTABLE DETAILS
Anything a careful observer would flag: state, errors, oddities, quality problems.

# UNCERTAINTY
Anything you cannot determine from the image alone. Never guess.`,

  text: `Transcribe and interpret the text in this image.

# TRANSCRIPTION
Every piece of legible text, verbatim, preserving reading order and structure (headings, lists, tables, code). Mark illegible spots as [illegible].

# STRUCTURE
How the text is laid out (form fields, table columns, code blocks, UI labels).

# INTERPRETATION
What the text means in context, and any errors, warnings, or values that matter.`,

  ui: `Analyze this UI screenshot.

# SCREEN
The app/site/page, the area of the product, and the state it is in.

# VISIBLE ELEMENTS
Navigation, panels, forms, buttons, tables, and their labels and values. Transcribe visible text verbatim.

# STATE & PROBLEMS
Errors, warnings, empty states, misconfigurations, broken layout, or anything that looks wrong.

# UX READ
Whether the visible flow is clear, and what a user would plausibly do next or get stuck on.`,

  chart: `Read the data out of this chart or table.

# CHART TYPE
The visualization type and what it plots.

# AXES & SERIES
Axis labels, units, ranges, and each series or category with its label.

# VALUES
The concrete values (or best readable estimates, marked as estimates). Use a table when it fits.

# TREND & TAKEAWAY
What the data actually shows, plus any caveats (truncated axis, missing labels, unclear scale).`,

  deep: `Do a full visual audit of this image.

# SUMMARY
What it is and why it likely exists.

# FULL INVENTORY
Everything visible, region by region, with all text transcribed verbatim.

# TECHNICAL READ
Composition, quality, resolution artifacts, editing signs, and any metadata visible in the frame.

# ANALYSIS
What the image implies, what is notable, and what is missing or ambiguous.

# UNCERTAINTY
Explicitly list what cannot be determined from the image.`,
};

const USAGE = `Usage: run.mjs (--file <path> | --url <image-url>)
                [--mode describe|text|ui|chart|deep] [--prompt "question"]
                [--model <model-id>] [--out <dir>] [--json]`;

// Placeholder paths leak in from docs/examples — fail loudly rather than
// analyzing some unrelated file that happens to exist.
const PLACEHOLDER_PATHS = new Set([
  "attached image", "the image", "this image", "image", "screenshot",
  "the screenshot", "attached file", "<path>", "path/to/image.png",
]);

function parseArgs(argv) {
  const args = { mode: "describe", model: DEFAULT_MODEL, prompt: "", file: null, url: null, out: null, json: false };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === "--file") args.file = next();
    else if (arg === "--url") args.url = next();
    else if (arg === "--prompt") args.prompt = next();
    else if (arg === "--mode") args.mode = next();
    else if (arg === "--model") args.model = next();
    else if (arg === "--out") args.out = next();
    else if (arg === "--json") args.json = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

function mimeTypeFor(filePath) {
  return IMAGE_MIME_TYPES.get(extname(filePath).toLowerCase()) || null;
}

async function loadFromFile(rawPath) {
  const trimmed = String(rawPath).trim();
  if (PLACEHOLDER_PATHS.has(trimmed.toLowerCase()) || /[<>]/.test(trimmed)) {
    throw new Error(`"${trimmed}" is a placeholder, not a real path. Pass the saved absolute path of the image.`);
  }
  const filePath = resolve(trimmed);
  if (!existsSync(filePath)) throw new Error(`No such file: ${filePath}`);
  const mimeType = mimeTypeFor(filePath);
  if (!mimeType) {
    throw new Error(`Unsupported image extension: ${extname(filePath) || "(none)"} — supported: ${[...IMAGE_MIME_TYPES.keys()].join(", ")}`);
  }
  return { buffer: await readFile(filePath), mimeType, source: filePath, title: basename(filePath) };
}

/** Block loopback, private, link-local, CGNAT, and cloud-metadata addresses. */
function isBlockedAddress(address, family) {
  if (family === 6) {
    const ip = address.toLowerCase().replace(/^\[|\]$/g, "");
    if (ip === "::" || ip === "::1") return true;
    if (/^f[cd][0-9a-f]{2}:/.test(ip)) return true;        // fc00::/7 unique-local
    if (/^fe[89ab][0-9a-f]:/.test(ip)) return true;        // fe80::/10 link-local
    const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    return mapped ? isBlockedAddress(mapped[1], 4) : false;
  }
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;                 // link-local + 169.254.169.254 metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;       // CGNAT
  if (a >= 224) return true;                               // multicast / reserved
  return false;
}

async function assertPublicHost(hostname) {
  // A bare IP literal is checked directly; a name is resolved and every answer
  // must be public, so a DNS record pointing inward is rejected too.
  const { lookup } = await import("node:dns/promises");
  const literal = hostname.replace(/^\[|\]$/g, "");
  if (/^[\d.]+$/.test(literal) && isBlockedAddress(literal, 4)) {
    throw new Error(`Refusing to fetch a private/loopback address: ${hostname}`);
  }
  if (literal.includes(":") && isBlockedAddress(literal, 6)) {
    throw new Error(`Refusing to fetch a private/loopback address: ${hostname}`);
  }
  let answers;
  try {
    answers = await lookup(literal, { all: true });
  } catch (error) {
    throw new Error(`Could not resolve ${hostname}: ${error.message}`);
  }
  for (const answer of answers) {
    if (isBlockedAddress(answer.address, answer.family)) {
      throw new Error(`Refusing to fetch ${hostname} — it resolves to a private/loopback address (${answer.address}).`);
    }
  }
}

async function loadFromUrl(rawUrl) {
  const url = new URL(rawUrl);
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error(`Unsupported URL scheme "${url.protocol}" — only http and https are allowed.`);
  }
  await assertPublicHost(url.hostname);

  // Follow redirects by hand so every hop is re-validated: `redirect: "follow"`
  // would happily land on an internal address after a public first hop.
  let current = url;
  let res;
  for (let hop = 0; ; hop += 1) {
    if (hop > 5) throw new Error(`Too many redirects fetching ${url}`);
    res = await fetch(current, { redirect: "manual", signal: AbortSignal.timeout(20_000) });
    if (![301, 302, 303, 307, 308].includes(res.status)) break;
    const location = res.headers.get("location");
    if (!location) break;
    current = new URL(location, current);
    if (!["http:", "https:"].includes(current.protocol)) {
      throw new Error(`Redirect to unsupported scheme "${current.protocol}" — refusing.`);
    }
    await assertPublicHost(current.hostname);
  }
  if (!res.ok) throw new Error(`Image download failed (HTTP ${res.status}) for ${current}`);

  const headerType = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const mimeType = [...IMAGE_MIME_TYPES.values()].includes(headerType) ? headerType : mimeTypeFor(current.pathname);
  if (!mimeType) throw new Error(`URL did not return a supported image (content-type: ${headerType || "unknown"})`);

  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
    throw new Error(`Image is ${(declared / 1024 / 1024).toFixed(1)}MB — over the ${MAX_IMAGE_BYTES / 1024 / 1024}MB cap.`);
  }
  // Stream so an unbounded (or lying) response can't be read into memory whole.
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > MAX_IMAGE_BYTES) {
      throw new Error(`Image exceeds the ${MAX_IMAGE_BYTES / 1024 / 1024}MB cap — aborted mid-download.`);
    }
    chunks.push(Buffer.from(chunk));
  }

  return {
    buffer: Buffer.concat(chunks),
    mimeType,
    source: current.toString(),
    title: basename(current.pathname) || current.hostname,
  };
}

function buildPrompt(mode, userPrompt) {
  const base = MODE_PROMPTS[mode];
  if (!base) throw new Error(`Unknown mode "${mode}" — use one of: ${Object.keys(MODE_PROMPTS).join(", ")}`);
  return userPrompt ? `${base}\n\n# THE ASK\nAnswer this directly and lead with it: ${userPrompt}` : base;
}

/** Bare `gemini-*` ids mean Google direct; anything namespaced goes OpenAI-compatible. */
function isGoogleDirectModel(modelId) {
  return /^gemini-/.test(modelId);
}

function googleApiKey() {
  const key = process.env.GOOGLE_AI_API_KEY || process.env.GEMINI_API_KEY || process.env.GEMINI_PRO_API_KEY;
  if (!key) throw new Error("Google direct model requires GOOGLE_AI_API_KEY (or GEMINI_API_KEY / GEMINI_PRO_API_KEY).");
  return key;
}

async function postJson(url, { headers = {}, body }) {
  const retryDelaysMs = [2000, 5000, 15000];
  for (let attempt = 0; ; attempt += 1) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    if (res.ok) return res.json();
    const errText = await res.text();
    if ([429, 500, 502, 503].includes(res.status) && attempt < retryDelaysMs.length) {
      console.error(`[analyze-image] HTTP ${res.status}, retrying in ${retryDelaysMs[attempt] / 1000}s (attempt ${attempt + 1}/${retryDelaysMs.length})`);
      await new Promise((r) => setTimeout(r, retryDelaysMs[attempt]));
      continue;
    }
    throw new Error(`Vision request failed (HTTP ${res.status}): ${errText.slice(0, 500)}`);
  }
}

async function analyzeViaGoogle(model, image, prompt) {
  const data = await postJson(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${googleApiKey()}`,
    {
      body: {
        contents: [{
          parts: [
            { inlineData: { mimeType: image.mimeType, data: image.buffer.toString("base64") } },
            { text: prompt },
          ],
        }],
      },
    },
  );
  // Thinking models may emit a non-text part first — join every text part.
  const text = data.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("").trim();
  if (!text) throw new Error(`No text in Google response: ${JSON.stringify(data).slice(0, 500)}`);
  return text;
}

async function analyzeViaOpenAICompatible(model, image, prompt) {
  const baseUrl = process.env.OPENAI_COMPATIBLE_BASE_URL;
  const apiKey = process.env.OPENAI_COMPATIBLE_API_KEY;
  if (!baseUrl || !apiKey) {
    throw new Error(`Model "${model}" needs OPENAI_COMPATIBLE_BASE_URL and OPENAI_COMPATIBLE_API_KEY.`);
  }
  const endpoint = /\/chat\/completions$/.test(baseUrl) ? baseUrl : `${baseUrl.replace(/\/$/, "")}/chat/completions`;
  const data = await postJson(endpoint, {
    headers: { Authorization: `Bearer ${apiKey}` },
    body: {
      model,
      messages: [{
        role: "user",
        content: [
          { type: "text", text: prompt },
          { type: "image_url", image_url: { url: `data:${image.mimeType};base64,${image.buffer.toString("base64")}` } },
        ],
      }],
    },
  });
  const text = String(data.choices?.[0]?.message?.content || "").trim();
  if (!text) throw new Error(`No text in response: ${JSON.stringify(data).slice(0, 500)}`);
  return text;
}

function buildMarkdown({ ts, model, mode, prompt, input, analysis }) {
  return [
    `# Image Analysis — ${input.title}`,
    "",
    `- **Source:** ${input.source}`,
    `- **Type:** ${input.mimeType} (${(input.buffer.length / 1024).toFixed(0)} KB)`,
    `- **Model:** ${model}`,
    `- **Mode:** ${mode}`,
    ...(prompt ? [`- **Ask:** ${prompt}`] : []),
    `- **Analyzed:** ${ts}`,
    "",
    "---",
    "",
    analysis,
    "",
  ].join("\n");
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv);
  } catch (err) {
    console.error(`${err.message}\n\n${USAGE}`);
    process.exitCode = 1;
    return;
  }
  if (args.help) {
    console.log(USAGE);
    return;
  }
  if (!args.file && !args.url) {
    console.error(`This skill needs an image: pass --file <absolute path> or --url <image url>.\n\n${USAGE}`);
    process.exitCode = 1;
    return;
  }

  try {
    const input = args.file ? await loadFromFile(args.file) : await loadFromUrl(args.url);
    if (input.buffer.length > MAX_IMAGE_BYTES) {
      throw new Error(`Image is ${(input.buffer.length / 1024 / 1024).toFixed(1)}MB — over the ${MAX_IMAGE_BYTES / 1024 / 1024}MB inline cap. Downscale it first.`);
    }

    const prompt = buildPrompt(args.mode, args.prompt);
    const ts = new Date().toISOString();
    console.error(`[analyze-image] ${input.title} (${input.mimeType}) via ${args.model}, mode=${args.mode}`);
    const analysis = isGoogleDirectModel(args.model)
      ? await analyzeViaGoogle(args.model, input, prompt)
      : await analyzeViaOpenAICompatible(args.model, input, prompt);

    const outDir = args.out ? resolve(args.out) : join(OUT_ROOT, ts.replace(/[:.]/g, "-"));
    await mkdir(outDir, { recursive: true });
    const manifest = {
      timestamp: ts,
      outDir,
      model: args.model,
      mode: args.mode,
      prompt: args.prompt,
      input: { source: input.source, title: input.title, mimeType: input.mimeType, bytes: input.buffer.length },
      analysis,
    };
    await writeFile(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));

    if (args.json) {
      console.log(JSON.stringify(manifest, null, 2));
      return;
    }
    const md = buildMarkdown({ ts, model: args.model, mode: args.mode, prompt: args.prompt, input, analysis });
    await writeFile(join(outDir, "summary.md"), md);
    console.log(md);
  } catch (err) {
    console.error("FATAL:", err.stack || err.message);
    process.exitCode = 1;
  }
}

main();
