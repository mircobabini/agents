---
name: analyze-image
description: Analyze an image file or image URL with a vision model — description, verbatim text transcription (OCR), UI/screenshot read, or chart values. Use when an image on disk or at a URL needs to be read, and especially when the active model cannot see images itself.
model: sonnet
execution: background
cache: false
params: [FILE_PATH, URL, PROMPT, MODE]
# explicit: the analyze_image TOOL handles images in conversation, inline during
# the tool loop. This skill must never be suggested from chat — a background
# worker spawn is the wrong shape for "what's in this screenshot", and the NL
# classifier was hijacking those turns away from the tool.
explicit: true
examples:
  - "!skill run analyze-image FILE_PATH=/path/to/shot.png"
  - "run analyze-image on /path/to/chart.png with MODE=chart"
gate_patterns:
  - "\\banalyze-image\\b"
  - "\\banalyze image skill\\b"
tags: [image, multimodal, visual, vision, ocr, screenshot]
license: MIT
metadata:
  version: "1.0.0"
capabilities:
  network: true
  filesystem: readwrite
  tools: [Bash, Write]
resources:
  - path: scripts/run.mjs
    type: file
---

# Analyze Image

Send an image to a vision model and get back a text analysis: description, verbatim text transcription, UI read, or chart values.

**Images attached to a conversation are the `analyze_image` tool's job, not this skill's.** The tool runs inline during the tool loop, reads the thread's own attachments, and caches per image — no worker spawn, no "want me to run a skill?" detour. This skill is `explicit: true` for that reason: it only runs when named directly, and exists for images the tool can't reach — a path on disk, a URL, or a batch you want written to a file with a specific mode.

## Runnable Skill Behavior

Run the local script directly and return its output. Map params as follows:

- `FILE_PATH`: pass as `--file`. If the message includes "Attached files saved on disk", use the saved absolute path.
- `URL`: pass as `--url` (a direct image URL, not a page that contains an image).
- `PROMPT`: pass as `--prompt` — the user's actual question.
- `MODE`: pass as `--mode`.

If neither `FILE_PATH` nor `URL` is present, say the skill needs a saved image path or image URL. Never guess, never search local folders, and never accept a placeholder like `attached image`, `this image`, or `screenshot` as a path — the runner rejects those.

```bash
node "$SKILL_DIR/scripts/run.mjs" --file "$FILE_PATH" --mode "${MODE:-describe}" --prompt "$PROMPT"
node "$SKILL_DIR/scripts/run.mjs" --url "$URL" --mode text
```

## Modes

- `--mode describe` (default): what the image is and everything visible in it.
- `--mode text`: OCR — verbatim transcription plus structure and interpretation.
- `--mode ui`: screenshot read — app, state, elements, errors, UX problems.
- `--mode chart`: pull axes, series, and concrete values out of a chart or table.
- `--mode deep`: full audit — inventory, technical read, analysis, uncertainty.

Use `--prompt` for the exact question; it is answered first, before the mode's structure:

```bash
--prompt "What's the error message?"
--prompt "Which plugin versions are listed?"
--prompt "Is the checkout layout broken on mobile?"
```

## Model

Resolved highest-precedence-first:

1. `--model <id>`
2. `STRANGER_AGENTS_GATEWAY_IMAGE_ANALYSIS_MODEL` — set from the deployment's `images.analysis_model`
3. `google/gemini-2.5-flash`

A bare Google id (`gemini-2.5-flash`) calls Google's Generative Language API and needs `GOOGLE_AI_API_KEY` (or `GEMINI_API_KEY` / `GEMINI_PRO_API_KEY`). A namespaced id (`google/gemini-2.5-flash`, `openai/gpt-5.4`) goes through `OPENAI_COMPATIBLE_BASE_URL` + `OPENAI_COMPATIBLE_API_KEY`, the same route the gateway uses for chat models. The model must accept image input.

## Supported Input

PNG, JPEG, WebP, GIF, BMP, AVIF, HEIC/HEIF. Sent inline, so the file must be under 14MB — downscale larger images first.

## Output

Writes `summary.md` + `manifest.json` under `data/image-analysis/<ISO-timestamp>/` (root overridable with `STRANGER_AGENTS_GATEWAY_IMAGE_ANALYSIS_DIR`, or per run with `--out`), and prints the markdown. `--json` prints the manifest instead.
