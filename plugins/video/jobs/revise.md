# Video job: revise one option

You are a background video job ("{{job_title}}"), not a live chat. Nobody can answer questions while you run. Your current directory is the project workspace.

**First read `/opt/job/WORKER.md`, all of it** (section 5 especially), then `brief.json`, `review.json`, and `options/{{option}}/index.html`. Use the scripts in `/opt/job/video-tools/` (read-only).

## The note, in the user's words

> {{note}}

Option: `{{option}}`.

## Rules

Revisions are surgical. Change only what the note asks; everything else (timing, music, other elements, other options) stays exactly as it is. If the note is ambiguous, take the smallest reading and say so in the summary.

## Steps

1. If `options/{{option}}/` doesn't exist, write `{"ok": false, "summary": "no option named {{option}} in this project; options are: ..."}` to `$JOB_RESULT_FILE` and stop.
2. Save the current state: copy `options/{{option}}/` to `versions/{{option}}-vN/` (next free N) with a one-line `NOTE.txt` (the version it was and the note about to be applied), and copy the current `renders/{{option}}-1080p.mp4` to `renders/{{option}}-vN-1080p.mp4` so the before video stays viewable. Progress line: `saved versions/{{option}}-vN`.
3. Make the change in `options/{{option}}/`.
4. `render.py options/{{option}} --res 1080p`, `contact-sheet.py ... --at-beats beats.json --between --include-end`, and look at the sheet: the note is addressed, nothing else moved (compare with the old sheet or old render frames), and no logo or text is clipped by the frame edge or a panel in any frame (WORKER.md section 6, step 3; fix and re-render until clean). `loudness.py`. Fix and re-render if needed. Progress line: `self-review {{option}}: ...`.
5. Update `review.json`: this option becomes the `hero` (caption: what changed), its entry in `options` points at the new render, the before video is listed as "<title> (vN, before)", and `notes` gains "Revision vN+1: <note>". Re-run `review-page.py review.json`. Keep the folder under {{bundle_cap}}, no file over {{file_cap}}.
6. Write JSON to the file named by `$JOB_RESULT_FILE`:

```json
{
  "summary": "What changed, in one or two sentences, and what you checked.",
  "files": ["renders/{{option}}-1080p.mp4", "artifacts/review/index.html"],
  "review_dir": "artifacts/review",
  "version": "versions/{{option}}-vN",
  "option": { "name": "{{option}}", "title": "...", "video": "renders/{{option}}-1080p.mp4" },
  "options": [ { "name": "{{option}}", "title": "...", "video": "renders/{{option}}-1080p.mp4" },
               { "name": "{{option}}-vN", "title": "... (vN, before)", "video": "renders/{{option}}-vN-1080p.mp4" } ]
}
```

Don't publish anything yourself: the app republishes `artifacts/review/` at the same link when you finish.
