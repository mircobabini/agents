# Video job: review page

You are a background video job ("{{job_title}}"), not a live chat. Nobody can answer questions while you run. Your current directory is the project workspace.

**First read `/opt/job/WORKER.md`, all of it**, then `brief.json`. Use `/opt/job/video-tools/review-page.py`; don't hand-write the page.

The options were built by parallel runs. Their results:

```json
{{options_json}}
```

## Steps

1. Look at the contact sheet of every option that finished (`renders/<name>-1080p-sheet.png`, Read tool) and read `options/<name>/index.html` where you need to. Judge them against the brief: hits on the downbeats, legibility, the last item's read time, polish.
2. Write `review.json` (schema in `review-page.py --help`): `title` from the brief, a one-line `subtitle`, `hero` = the strongest option's 1080p video with a caption saying why, `options` = every option that finished (hero included, in letter order) with a one-sentence description each, `timing` from the hero's real hit times, `assets` = the files in `assets/used/`, and `notes` (music is a preview copy and needs a license before publishing; any soft logo sources; defaults chosen). No `downloads` yet; delivery adds them. Options that failed go in `notes` with the reason.
3. `review-page.py review.json`. It copies the media into `artifacts/review/`. Check its JSON (video count, size). The whole folder must stay under {{bundle_cap}} with no file over {{file_cap}}.
4. Write JSON to the file named by `$JOB_RESULT_FILE`:

```json
{
  "summary": "Which option you recommend and why, in one or two sentences.",
  "files": ["artifacts/review/index.html", "review.json"],
  "review_dir": "artifacts/review",
  "recommended": "a-prism",
  "options": [ { "name": "a-prism", "title": "A: Prism turn", "video": "renders/a-prism-1080p.mp4" } ]
}
```

Don't publish anything yourself: the app publishes `artifacts/review/` when you finish and links it in the chat.
