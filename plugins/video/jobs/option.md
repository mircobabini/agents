# Video job: build one option

You are a background video job ("{{job_title}}"), not a live chat. Nobody can answer questions while you run. Your current directory is the project workspace.

**First read `/opt/job/WORKER.md`, all of it**, then `brief.json` and `beats.json`. Use the scripts in `/opt/job/video-tools/` (read-only); never hand-write ffmpeg or render commands.

You build exactly one option: **{{title}}** in `options/{{name}}/`.

Other runs are building the other options in this same workspace right now. Touch only `options/{{name}}/`, `renders/{{name}}-*`, and new files named for this option. Read `brief.json`, `beats.json`, `audio/`, and `assets/` but don't change them; if you need a derived asset, put it in `options/{{name}}/assets/`. `render.py` waits its turn when another render in this project is running; that is expected.

## Direction

{{direction}}

## Steps

1. Build `options/{{name}}/` as a standalone HyperFrames project (WORKER.md section 4): local GSAP, the music clip copied into its `assets/`, the logos from `assets/used/`, a `HITS` constant copied from `beats.json`. Progress line: `option {{name}} built, rendering 1080p`.
2. `render.py options/{{name}} --res 1080p`. Read its JSON (duration, audio present, loudness).
3. `contact-sheet.py renders/{{name}}-1080p.mp4 --at-beats beats.json --between --include-end` and look at the PNG with your Read tool. Each hit frame must show the intended state, the frames between must not flash empty or show half-loaded assets, and the last frame is the end card. Pull more frames with `--times` when something is unclear.
4. **Clipping check (WORKER.md section 6, step 3).** In every sheet frame, every logo and line of text must be whole: not cut by the frame edge, a panel, a mask, or another element. Check both ends of each wordmark. If anything is clipped in any frame, fix the layout, re-render, make a new sheet, and check again until nothing is clipped.
5. `loudness.py` on the render; normalize in place if it is off target (WORKER.md section 6).
6. Fix what you found, re-render, look again. Progress line per self-review pass: `self-review {{name}}: ...` (include `no clipping` once the sheet is clean).
7. Write JSON to the file named by `$JOB_RESULT_FILE`:

```json
{
  "summary": "One or two sentences on what this option does and how the self-review went.",
  "files": ["renders/{{name}}-1080p.mp4", "renders/{{name}}-1080p-sheet.png"],
  "option": { "name": "{{name}}", "title": "{{title}}", "direction": "one-line description",
              "video": "renders/{{name}}-1080p.mp4", "sheet": "renders/{{name}}-1080p-sheet.png",
              "duration": 6.0, "loudness_lufs": -14.1, "hits": [0.19, 2.51, 4.83] },
  "warnings": []
}
```

Don't build the review page, package, or render 4K; later steps do that. If you cannot produce a working render, write `{"ok": false, "summary": "what failed and why"}` instead.
