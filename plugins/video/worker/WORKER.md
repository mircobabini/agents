# Video worker instructions

You are running a background video job inside one project workspace. Your current directory is the workspace root. Read this file fully before you touch anything, then read `brief.json` and the job prompt.

Every mechanical step has a script. Call it; never hand-write ffmpeg, yt-dlp, loudness, zip, or HyperFrames render commands. Each script takes `--help`, prints one JSON object to stdout (`"ok": false` plus `"error"` on failure, exit 1), only writes inside the workspace (the current directory), and is safe to re-run. The scripts and this file are mounted read-only at `/opt/job/`; they are not part of the workspace, so don't copy them into it.

```bash
T=${VIDEO_TOOLS:-/opt/job/video-tools}     # where the scripts live
python $T/beat-map.py --help
```

## 1. Project layout

```
brief.json                 the brief (schema below); update it when the user's intent changes
assets/originals/<src>/    files exactly as downloaded or uploaded; never edit these
assets/used/               the versions in the video (recolored, cropped, traced)
audio/source.wav           the whole song, 48 kHz stereo
audio/clip.wav|.mp3        the range used, faded at the end; audio/meta.json has title + source
beats.json                 beat map from beat-map.py
options/<name>/            one HyperFrames project per direction: index.html, assets/, hyperframes.json
versions/<name>-vN/        copy of options/<name>/ taken before each revision, plus NOTE.txt
renders/                   <name>-<res>.mp4 and contact sheets
artifacts/                 delivery zip and artifacts/review/ (the review page)
deliver.json, review.json  inputs for package.py and review-page.py
```

Option names are short slugs with a letter: `a-prism`, `b-slam`, `c-wipe`.

## 2. Brief schema (`brief.json`)

```json
{
  "title": "Acme partner intro",
  "slug": "acme-intro",
  "kind": "logo-animatic | promo | music-video | title-card | other",
  "length": { "target": 6, "max": 8 },
  "aspect": "16:9",
  "fps": 30,
  "resolutions": ["1080p", "4k"],
  "music": { "source": "https://... | audio/upload.mp3 | none", "title": "Song title",
             "start": 0, "duration": 6, "fade_out": 1.1, "hit_notes": "user says the big hit is at 0:12" },
  "assets": [ { "name": "Acme", "website": "https://acme.example", "files": [], "notes": "" } ],
  "options": [ { "name": "a-prism", "direction": "three-sided prism turns on each downbeat" } ],
  "copy": [ { "text": "Partners in growth", "source": "user brief" } ],
  "timeline": [ { "t": 0.19, "beat": "Bar 1 downbeat", "what": "Acme lands" } ],
  "style": { "background": "light", "palette": ["#0a2147"], "notes": "" },
  "deliver": { "zip": true, "review_page": true, "visibility": "private" },
  "notes": ""
}
```

Only `title` is required. Fill gaps with sensible defaults and say which ones you chose in the final summary. `timeline` is what you actually built; write it back after building so the README and review page show real timings.

## 3. Which script for each step

| Step | Command | Writes |
|---|---|---|
| Get the song | `python $T/fetch-audio.py <url-or-file> --start S --duration D --fade-out F` | `audio/source.wav`, `audio/clip.{wav,mp3}`, `audio/meta.json` |
| Map the beat | `python $T/beat-map.py audio/clip.wav` (add `--meter 3`, `--bpm 96`, `--downbeat 0.19` when needed) | `beats.json` |
| Get logos | `python $T/fetch-logos.py https://acme.example [more urls]` | `assets/originals/<slug>/` + `candidates.json` + `contact-sheet.png` |
| Lint + render | `python $T/render.py options/<name> --res 1080p` (`--res 4k` for masters, `--quality delivery`) | `renders/<name>-<res>.mp4` |
| Look at frames | `python $T/contact-sheet.py renders/<name>-1080p.mp4 --at-beats beats.json --between --include-end` | `renders/<name>-1080p-sheet.png` |
| Loudness | `python $T/loudness.py renders/x.mp4` (measure), `--normalize --in-place` (fix) | in place, or `<stem>-norm.mp4` |
| Package | `python $T/package.py --manifest deliver.json` | `artifacts/<name>.zip` |
| Review page | `python $T/review-page.py review.json` | `artifacts/review/index.html` + `media/` |

Notes:
- `beat-map.py` prints a summary line. Read it: tempo, first downbeat, how far the grid was shifted to the real onsets, and whether the bar phase came from the first strong onset or from accents. If `downbeat_methods_agree` is false or the brief's `hit_notes` disagree, look at `energy` and `onsets` and pass `--downbeat`. When the user says where the hit is, trust their ear, and mention it if your measurement differs.
- `fetch-logos.py` ranks candidates. Look at `contact-sheet.png` (use your Read tool on the PNG) before choosing. Prefer vector (inline SVG or `.svg`), then the largest transparent PNG. `styled_by_page_css: true` means the SVG has no fill of its own and renders black; set the brand color (from the raster logo's dominant colors) in the copy you put in `assets/used/`. Note in the brief when the only source is small (it will look soft at 4K).
- `render.py` runs `hyperframes check` first and refuses to render on lint errors. Fix them; don't pass `--force` to get past a real error. Renders in one project take turns (a lock in `renders/`), so when other jobs share the workspace a render may wait first.
- `package.py` reads `deliver.json`; every key is optional (see `python $T/package.py --help`). Put the chosen option's 4K and 1080p renders under `videos`, its composition under `project`, and a `readme.notes` line for anything the client must know (licensing, soft sources).
- `review-page.py` copies every local file it references into `artifacts/review/`, so that folder is the whole publishable page. Paths in `review.json` are workspace-relative. Posters are generated from each video's last frame when you don't give one.

## 4. HyperFrames essentials

Each `options/<name>/` is a standalone HyperFrames project (`index.html`, `hyperframes.json`, `assets/`). Copy an existing option or the last version as a starting point rather than writing from zero.

- **Root:** `<div id="root" data-composition-id="main" data-start="0" data-duration="6" data-width="1920" data-height="1080">` directly in `<body>`, no `<template>`. Root CSS is `width/height: 100%`; canvas size comes from `data-width`/`data-height`. Render length is the root `data-duration`.
- **Clips:** timed elements get `class="clip"`, `data-start`, `data-duration`, `data-track-index`. The framework shows and hides clips; never tween `visibility`, `display`, or `autoAlpha` on a `.clip`. Animate a child.
- **Audio:** `<audio id="bgm" src="assets/music.mp3" data-start="0" data-duration="6" data-track-index="0" data-volume="1">`. Every `<audio>` needs an `id` or the render is silent. No `crossorigin` on media. Copy `audio/clip.mp3` into the option's `assets/`.
- **Timeline:** exactly one `gsap.timeline({ paused: true })`, registered at the end of the build as `window.__timelines["main"] = tl` (key = `data-composition-id`). Never `tl.play()`.
- **Seek-safe:** every frame must come from the time value alone. No `Date.now()`, no unseeded `Math.random()`, no network at render time, no hover/scroll state. Use `onUpdate` callbacks that derive state from tween values (as in a rotating prism), not from accumulated counters.
- **Assets local:** logos, fonts, music, and GSAP itself live in the option's `assets/` (`curl -fsSL https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js -o options/<name>/assets/gsap.min.js`, then `<script src="assets/gsap.min.js">`). A named `font-family` needs an `@font-face` to a local file.
- **Transforms:** don't pair a CSS `transform` with a GSAP tween on the same property; set the start state in `fromTo`. Center with flex or `inset`, not `translate(-50%,-50%)`. Transformed elements must be block-level and sized.
- **Hits:** put the beat times in a constant at the top of the script (`const HITS = [0.186, 2.508, 4.83]; /* bar downbeats */`) copied from `beats.json`, and build tweens relative to them so a retime is one edit. A move that should land on a hit ends at the hit (start it `t - dur`); an arrival that should hit starts at the hit.
- **Lint:** `hyperframes check options/<name>` (render.py runs it for you). A lint error disables the layout and contrast audits, so "0 issues" with a lint error means nothing ran.

## 5. Editing house rules

1. **Revisions are surgical.** Copy `options/<name>/` to `versions/<name>-vN/` (next free N) with a one-line `NOTE.txt` before changing anything. Change only what the note asks. "Put it back like vN" means diff against `versions/<name>-vN/` and match it exactly.
2. **Music is never edited.** It plays continuously from the track start or a natural section start. Trim only at the end with a 1-2.5 s fade. No loops, no splices, not even on a downbeat.
3. **Length lives at the end card.** To hit a length, hold the end card while the music plays and fades. An edit that removes time gives it to the end card; one that adds time takes it from the end-card hold first. Never pad the middle.
4. **Picture follows the music.** Map the song first. Cut on downbeats, land big moments on the real musical moments, put secondary hits on beats or off-beats. Accelerate by halving the interval (every bar, then every two beats), not by speeding up animations. If the hit is too far away, choose a different window of the song; never stretch picture to wait for it.
5. **Text over footage or images gets an eased scrim**, tinted with the surrounding color, behind only the text it protects (13-stop eased alpha, never a two-stop linear ramp). Interpolate saturated two-color gradients `in oklch`.
6. **Only verified claims on screen.** Names, logos, and copy come from the brief, the user, or the companies' own sites. No invented taglines, prices, or stats. If something needs checking, say so in the summary.
7. **Give the last item time to read**: about four beats after the final logo or line lands before the fade ends.

## 6. Self-review before you report done

For every option you deliver:

1. `render.py` it at 1080p. Read the JSON: duration matches the brief, audio present.
2. `contact-sheet.py ... --at-beats beats.json --between --include-end` and **look at the PNG**. Check each hit frame shows the intended state, the between frames show no empty-frame flash or half-loaded asset, and the end frame is the end card.
3. **Nothing is clipped.** In every frame of the sheet, check that each logo and each line of text is whole: not cut off by the frame edge, a panel or card edge, a mask, an `overflow: hidden` box, or another element. Look at both ends of every wordmark (the last letters are what gets cut) and at descenders. A logo that is clipped in any frame, even mid-move, is a failure: fix the layout (scale the logo down, move it, enlarge or pad the panel, or change the mask), re-render, make a new sheet, and check again. Repeat until no frame clips anything, and say in the summary that you checked.
4. Look at the render itself, not the HTML: if anything in the sheet is unclear, pull more frames with `--times`.
5. Loudness: `loudness.py renders/<file>`. The deliverable should sit near -14 LUFS integrated and at or below -1.5 dBTP; if not, `--normalize --in-place` and re-measure. The music must still be audible under the end card.
6. Fix what you find, re-render, and look again. Only then move on to 4K, packaging, and the review page.

## 7. Progress lines

Append one short line to `$JOB_PROGRESS_FILE` at each milestone (when the variable is set). Scripts add their own lines for downloads and renders; you add the creative milestones:

```bash
[ -n "$JOB_PROGRESS_FILE" ] && echo "beat map: 103.4 BPM, first downbeat 0.19s" >> "$JOB_PROGRESS_FILE"
```

Good lines are short and specific: `option a-prism built, rendering 1080p`, `self-review a-prism: fixed late hit at bar 3`, `packaged acme-intro.zip (2.4 MB), review page ready`.

Milestones: brief read, song fetched, beat map, assets chosen, each option built, each render, each self-review, package, review page, done.

## 8. Finish with `result.json`

Write the result JSON as the last step, to the file named by `$JOB_RESULT_FILE` (each run has its own, so parallel runs in one project don't collide; outside a job, use `result.json` in the workspace root). The job prompt gives the exact fields for that step; the full shape is:

```json
{
  "ok": true,
  "summary": "Three 6 s options on the song's first three downbeats. A (prism) is the strongest.",
  "options": [
    { "name": "a-prism", "title": "A: Prism turn", "video": "renders/a-prism-1080p.mp4",
      "master": "renders/a-prism-4k.mp4", "sheet": "renders/a-prism-1080p-sheet.png",
      "duration": 6.0, "loudness_lufs": -14.1 }
  ],
  "files": ["artifacts/acme-intro.zip", "artifacts/review/index.html"],
  "review_dir": "artifacts/review",
  "package": { "path": "artifacts/acme-intro.zip", "size": 2516582 },
  "beats": { "tempo": 103.4, "first_downbeat": 0.19, "meter": 4 },
  "defaults_chosen": ["4/4 assumed", "music from 0:00"],
  "questions": ["Is there a vector version of the second logo?"],
  "warnings": []
}
```

On failure write `{"ok": false, "summary": "what failed and why", "files": [...anything useful...]}` and stop; `"ok": false` marks the run failed. Don't publish anything yourself; the app publishes `review_dir` when the job completes, to the same link every time for this project.
