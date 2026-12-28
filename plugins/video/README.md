# Video plugin

The mechanical half of video production for Stranger Agents: a `video-studio` workspace template, a set of scripts that do every repeatable step (fetch the song, map the beat, pull logos, render, look at frames, check loudness, package, build the review page), and the instructions a background worker reads before it starts (`worker/WORKER.md`).

The creative half (choosing directions, writing HyperFrames compositions, judging the result) is done by a model in a background job. The job prompt says "read WORKER.md", and the worker calls these scripts instead of re-deriving ffmpeg or HyperFrames flags.

To use it, the app needs the `jobs` feature on (Settings → Features → Background jobs), `"video"` in `config/plugins.json`, and a worker with the `claude` and `render` capabilities and the jail toolchain (`worker/jail/README.md`). It is not in `config/plugins.example.json`, so installs that don't list it never load it.

## Contents

```
plugins/video/
  index.ts                     plugin registration (job types through jobs:types)
  job-types.ts                 video job types: schemas, prompts, fan-out, publish step
  jobs/*.md                    job prompt templates
  tools.ts                     videoMounts() / videoScriptsDir() (read-only mounts into the jail)
  workspaces/video-studio.md   workspace template (layout, rules, tools policy)
  worker/WORKER.md             worker instructions: layout, brief schema, scripts, house rules, result.json
  scripts/*.py                 the mechanical steps (below)
  tests/test_scripts.py        offline tests
```

## Requirements

- Python 3.10+ with `numpy`, `librosa`, `soundfile`, `Pillow` (and `scipy`, which librosa pulls in)
- `ffmpeg` and `ffprobe` with `librsvg` (for SVG logos) and `libmp3lame`
- `yt-dlp` (plus a JS runtime such as `deno` for YouTube) for URL audio
- `hyperframes` CLI and a Chrome headless shell for renders (`HYPERFRAMES_BIN`, `HYPERFRAMES_BROWSER_PATH`)

## Scripts

All scripts run with the toolchain `python`, take `--help`, resolve the workspace from `--workspace` / `$VIDEO_WORKSPACE` / the current directory, refuse to write outside it, print one JSON object to stdout (`--json-out FILE` saves it too), and are safe to re-run. Failures print `{"ok": false, "error": "..."}` and exit 1. Long steps append a line to `$JOB_PROGRESS_FILE` when it is set.

| Script | Purpose |
|---|---|
| `fetch-audio.py` | URL (yt-dlp, including YouTube) or local file to `audio/source.wav`; optional clip (`--start`, `--duration`, `--fade-out`) as wav + mp3; `audio/meta.json` with title, duration, source |
| `beat-map.py` | `beats.json`: tempo, beat grid shifted onto the real onsets, downbeats and bars (first strong onset, checked against bar accents; `--meter`, `--bpm`, `--downbeat`), RMS energy per 0.5 s, section-change candidates, a summary line |
| `fetch-logos.py` | Company URLs to `assets/originals/<slug>/`: inline header/nav SVGs, logo `<img>`s (largest srcset), JSON-LD logo, og:image, touch icons; dimensions, format, transparency, dominant colors in `candidates.json`; `contact-sheet.png` on gray |
| `contact-sheet.py` | Tiled PNG of frames at `--times`, `--every N`, or `--at-beats beats.json`, with timestamps burned in; `--between` adds midpoints, `--include-end` the last frame |
| `render.py` | `hyperframes check` then `hyperframes render` for a composition dir to `renders/<name>-<res>.mp4` (`--res 1080p|4k`, `--fps`, `--quality`, `--workers` defaulting to the cgroup CPU quota or nproc); reports duration, size, and EBU R128 loudness |
| `loudness.py` | Measure integrated LUFS / true peak / LRA; `--normalize` runs two-pass loudnorm to -14 LUFS / -1.5 dBTP (configurable), copying video untouched |
| `package.py` | Deterministic delivery zip from `deliver.json`: videos, original and as-used assets, music clip, project source (no renders, caches, or `.jail-home`), generated `README.txt` with timings and sources |
| `review-page.py` | `artifacts/review/index.html` from `review.json`: hero, downloads, contents, timing table, options grid, asset cards, notes. Self-contained, light/dark, phone-safe; videos load through blob URLs; posters made from the last frame |

## Job types

Registered from `index.ts` through the `jobs:types` hook (`job-types.ts`, prompts in `jobs/*.md`). All are `claude` jobs on `claude-opus-5-5`, jailed, in the thread's workspace (mode `thread`, template `video-studio`), so one chat keeps one project. Admins can run them; members need a `jobs:video:*` (or narrower) capability and one of the `chat`, `team`, `team-plus`, `owner` profiles.

```
video:animatic ──children──▶ video:option × N     (parallel, requires "render")
       └──afterChildren──▶ video:review            (review page; the app publishes it)
video:revise, video:deliver                        (same workspace, same published link)
```

| Type | Input | What it does |
|---|---|---|
| `video:animatic` | `brief`, `song` (URL, workspace path, or `none`), `assets` (site/image URLs), `length`, `options` (1-5, default 4), `style` | Writes `brief.json`, fetches the song, maps the beat, picks logos, plans N directions, and returns one `video:option` child per direction. When they finish, a `video:review` step builds `artifacts/review/` and the app publishes it. |
| `video:option` (internal) | `name`, `title`, `direction` | Builds, renders at 1080p, contact-sheets, loudness-checks and fixes one option. |
| `video:review` (internal) | the options' results | Judges the options, writes `review.json`, runs `review-page.py`. |
| `video:revise` | `option`, `note` | Copies the option to `versions/<name>-vN/`, changes only what the note asks, re-renders, updates the review page. |
| `video:deliver` | `option`, `resolutions` (`1080p`, `4k`), `zip` | Native renders, loudness, delivery zip, downloads on the review page. |

How a run gets the scripts: every video type declares `mounts` (`videoMounts()` in `tools.ts`), so the worker binds `scripts/` read-only at `/opt/job/video-tools` and `worker/WORKER.md` at `/opt/job/WORKER.md` inside the jail. Nothing is copied into the workspace: it is job-writable, and an app-side copy could be redirected through a symlink an earlier job left there. A re-claim always sees the current scripts. Video jobs need the jail (with `JAIL_RUN=passthrough` the `/opt/job` paths don't exist).

Rendering on a shared CPU: option, revise and deliver runs require the `render` capability, so a worker's `WORKER_CONCURRENCY=render=N` bounds how many run per box, and `render.py` holds a per-project lock (`renders/.render.lock`) so parallel options author at the same time but render one at a time. Inside the jail `render.py` sizes `--workers` from `JOB_CPU_QUOTA`/`JOB_MEM_MAX` (set by `jail-run.sh`). Jail caps: 400% CPU / 8 GB (deliver: 600% / 12 GB).

Publishing: after `video:review`, `video:revise`, and `video:deliver`, the app copies `review_dir` (default `artifacts/review`) into a private published artifact, the same short code every time for this workspace (`lib/jobs/publish.ts`; caps `PUBLISHED_MEDIA_MAX_BYTES`, default 250 MB, and `PUBLISHED_MEDIA_MAX_FILE_BYTES`, default 95 MB). The completion message links the page and each option's video, and the job card shows them. Workers never hold an artifact key.

## Overriding the template

Data templates win over plugin templates. To customize for one install, copy `workspaces/video-studio.md` to `DATA_DIR/workspaces/templates/video-studio.md` and edit it there, for example to set `default_agent`, add `refs` to your own playbooks or brand guides, or change the tools policy. The plugin copy stays generic.

## Tests

```bash
python -m unittest discover -s plugins/video/tests -v
```

The tests use synthetic inputs only (a numpy click track, ffmpeg `testsrc` video, a generated PNG and an HTML page read with `--html`), so they need no network. They cover `--help` for every script, beat-map tempo / downbeat / pickup / meter / override, contact sheets, loudness normalization, the review page, package determinism and exclusions, offline logo extraction, and local audio clipping. Set `VIDEO_PYTHON` to run the scripts with a different interpreter than the one running the tests.

The job types (input schemas, prompt rendering, fan-out, the publish step) are covered by `test/video-jobs.test.ts`, and publishing a workspace folder by `test/publish-dir.test.ts`: `node --test test/*.test.ts`.
