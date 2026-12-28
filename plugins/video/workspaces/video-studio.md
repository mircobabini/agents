---
name: Video Studio
description: Video project workspace for beat-synced animatics, logo intros, promos, and music videos built with HyperFrames. One project per workspace; background video jobs render, review, and package it.
base_repo: null

# Installs can override this whole template with DATA_DIR/workspaces/templates/video-studio.md
# (data templates win over plugin templates). Use the override to set default_agent to your
# studio agent and to add refs to your own playbooks, e.g.
#   refs:
#     - { src: /path/to/house-style.md, dst: house-style.md, why: "Brand and editing rules for this install" }
#   default_agent:
#     slug: your-studio-agent

plugins:
  grok:
    tools: [grokSearch]
    context: [grok-tools]
  perplexity:
    tools: [perplexitySearch]
    context: [perplexity-tools]

tools_policy:
  allow:
    - readFile
    - listDirectory
    - writeFile
    - patchFile
    - runCommand
    - webSearch
    - webFetch
    - readUrl
    - currentDate
    - recallMemory
    - storeMemory
    - recallReads
    - updateArtifact
    - patchArtifact
    - queueJob
    - getJob
    - listJobs
    - cancelJob

skills_policy:
  allow: []

posture: writable
---

# Video Studio Workspace

One video project lives here: the brief, the song, the assets, every composition option, every version, and the renders. Background video jobs work in this same folder, so a later "make option 2 faster" is a revision of what is already here, not a fresh start.

## Layout

| Path | What it holds |
|---|---|
| `brief.json` | The brief: title, kind, length, music, assets, options, on-screen copy, timeline (schema in `WORKER.md`) |
| `assets/originals/<source>/` | Files exactly as downloaded or uploaded, with `candidates.json` and a `contact-sheet.png` |
| `assets/used/` | The versions actually used in the video (cropped, recolored, traced) |
| `audio/` | `source.wav`, the clip as used (`clip.wav` / `clip.mp3`), `meta.json` with title and source |
| `beats.json` | Beat map: tempo, downbeats, bars, energy, section changes |
| `options/<name>/` | One HyperFrames composition per creative direction (`index.html`, `assets/`) |
| `versions/` | A copy of a composition saved before every revision, with a one-line note of what changed |
| `renders/` | Rendered MP4s and contact sheets |
| `artifacts/` | Deliverables: the zip, the review page (`artifacts/review/`) |

## Rules

- A revision changes only what the note asks for. Save the current composition to `versions/` first.
- Music plays uninterrupted from a section start and only fades at the end. Length is absorbed at the end card.
- Picture follows the music: hits land on downbeats from `beats.json`, after checking the grid against the onsets.
- Only verified claims and names go on screen. Logos come from the companies' own sites or the user's uploads.
- Renders, contact sheets, packaging, and the review page are produced by the video scripts (mounted read-only at `/opt/job/video-tools/` in a job's jail; usage in `/opt/job/WORKER.md`), not hand-rolled ffmpeg.
- Heavy work (rendering several options, 4K masters, packaging) runs as a background job. In chat, plan, look at contact sheets, and answer questions.

## Output

- Review page: `artifacts/review/index.html` (hero video, options grid, downloads, timing, assets).
- Delivery zip: `artifacts/<name>.zip` (videos, original and as-used assets, music clip, project source, README).
