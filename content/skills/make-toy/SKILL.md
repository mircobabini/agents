---
name: Make a Toy
description: "Draws random seed words and builds a single-file interactive web toy from them, then publishes it to /artifacts. A pure creativity test — random entropy in, a finished generative artifact out."
category: Creative
model-tier: top
---
# Make a Toy

Draw a handful of random seed words, then build a small single-file interactive web "toy" inspired by them and publish it to the artifacts dashboard. This is a creativity test. The random words are the point: they yank you off your defaults and force a fresh idea every run.

**This workflow is autonomous.** Once invoked, go start to finish without asking the user questions. Decide, build, ship. The only thing you report back is the finished `/artifacts/<code>` link and a one-line description.

## Budget

- One concept, executed well. Resist scope creep.
- A single self-contained `index.html`. No build step, no backend.

## Step 1: Draw Random Seeds (do this first, always)

The seeds must come from outside your own head, or the test is meaningless. Pull them in this priority order:

1. **Shell available** (you have a `runCommand` tool): run the bundled draw script.
   ```bash
   bash content/skills/make-toy/seeds.sh 7
   ```
   (Equivalent: `shuf -n 7 content/skills/make-toy/wordlist.txt`.) If the relative path misses, the skill lives at `content/skills/make-toy/` under the app root — adjust or `readFile` the wordlist to confirm.

2. **No shell, but you can read files** (`readFile`): read `content/skills/make-toy/wordlist.txt`, then pick 7 lines using a selection you do not control for aesthetics — e.g. count the words, then take lines at evenly-spaced offsets starting from an index you derive from the current timestamp or thread id. The goal is to defeat your own taste, not to indulge it.

3. **Neither** (chat-only, no tools): generate 7 deliberately unalike words yourself — span materials, motion, color, sound, mood, nature, and the mechanical. Note in your final report that the seeds were self-generated (weaker entropy).

Print the seeds you drew before building. Let them resonate: What colors do they evoke? What motion? What mood? What *medium*? You do not have to use all seven. Two or three that spark something beat seven shoehorned in. Interpret loosely. "thunder" can be jagged geometry, a sudden flash, a bass rumble, or electric blue.

## Step 2: Pick the Medium

Do not default to a particle canvas. Let the words choose the tool.

- **Canvas / WebGL** — particles, flow fields, physics, generative art, simulations. The classic.
- **CSS / DOM** — kinetic typography, CSS art, animated layouts, transforms. Sometimes a `<div>` is more interesting than a pixel.
- **Interactive / input** — a text box that does something unexpected: ciphers, word games, markov chains, transformers, visualizers. Type something in, get something strange back. All processing client-side.
- **Hybrid** — text that drives a canvas, DOM elements that obey physics. Mix freely.

CDN libraries are fine (three.js, p5.js, d3, tone.js). Everything must run client-side. **No external API calls, no network at runtime.**

## Step 3: Build It (write the artifact)

Write a single file with the `writeArtifact` tool:

- `path`: `index.html`
- `renderMode`: `html` (so it renders live in the artifact pane)
- `contentType`: `text/html`

Constraints:

- **One file.** Inline CSS in one `<style>` block, inline JS in one `<script>` block. CDN libs via `<script src>`. Small assets base64-inlined.
- **Fills the viewport**, dark or considered background, looks intentional. Make something genuinely happen on screen.
- **Record the seeds** in an HTML comment at the top so the artifact is self-documenting.

### Required: a settings panel + shareable state

If the toy has any tunable parameters (speed, count, color, physics, density — almost everything does), include a settings panel. This is what makes a toy reusable instead of a one-shot.

- **Gear button** top-right (`⚙ settings`), panel slides in from the right, above the canvas.
- **Critical layout rule — the toggle button must never overlap the open panel.** The classic bug: the fixed gear button sits at top-right with a z-index *above* the panel, and the panel also anchors to the top-right, so when it opens the button floats on top of the panel header — usually right over the 🎲 randomize button — and steals those clicks. The panel looks fine but its top controls are dead. Defend against it with **both** of these, not one:
  1. **Hide the external toggle when the panel is open** (`display: none` on the gear once `panelOpen`), and put a close control (`×`) *inside* the panel header so the panel can still be dismissed.
  2. **Keep the panel header clear of the button's footprint anyway** — give the panel enough top padding (≥ 52px) that no interactive control sits in the top-right corner under where the button would be, as a belt-and-suspenders guard.
  Never rely on z-index alone to "win" — a higher-z button on top of the panel is the bug, not the fix.
- **Hotkey `s`** toggles the panel; `Esc` closes it. Guard input fields so sliders don't eat keystrokes:
  ```javascript
  document.addEventListener('keydown', e => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
    if (e.key === 's' || e.key === 'S') { e.preventDefault(); togglePanel(); }
    if (e.key === 'Escape' && panelOpen) togglePanel();
  });
  ```
- **🎲 dice button** in the panel header that randomizes every setting to a valid in-range value, then re-syncs the UI.
- **Share button** at the panel bottom that encodes all settings into the URL hash and copies the link, so any visual state can be saved and reshared. Load from the hash on startup. Initialization order matters — sync values, bind events once, load from URL, apply, re-sync:
  ```javascript
  syncUI(); bindUIEvents(); loadFromURL(); applyLiveVars(); syncUI(); checkHideUI();
  ```
- **`?ui=0` (or `#...&ui=0`)** hides the panel button and any info text for clean screen capture and video backgrounds. Always wire this.

### Optional: sound

Only if the seeds ask for it ("thrum", "drone", "chime", "resonance"). Synthesize with the Web Audio API or Tone.js, keep it gentle and opt-in (off by default), and tie it to the visuals — trigger notes on visual events, modulate pitch by position or speed. Sound should mirror what is on screen, not run independently.

## Step 4: Publish to the Dashboard

Publish the thread's artifact as a shareable bundle with the `publishArtifact` tool:

- `rootPath`: `index.html`
- `title`: a short name for the toy, with the seed words in parentheses, e.g. `"Tide Loom (seeds: canyon, verdigris, flux, pollen, nimbus, refract)"`
- `visibility`: `private` by default. Only set `public` if the user explicitly asked for a public, link-shareable toy.

The tool returns a `/artifacts/<short-code>` URL. That is the deliverable.

## Step 5: Report

One short message: the toy's name, the seeds you drew, a one-sentence description of what it does and how to interact with it (mouse, click, keys), and the `/artifacts/<code>` link. Mention `?ui=0` for clean capture if it has a settings panel. Done.

## Principles

- **The randomness is sacred.** Draw the seeds before you think about what to build. Do not reroll until you get words you like — commit to what you drew.
- **Surprise yourself.** If two runs produce the same aesthetic, the seeds aren't doing their job. Vary the medium, the palette, the interaction.
- **Ship it.** These are experiments, not products. A rough toy that does something interesting beats a polished idea that never lands.
- **Stay single-file.** Resist modularizing. Inline everything.
- **Private unless told otherwise.** Don't expose a public link without being asked.

## Reference

A prior toy built with this exact pattern: *Cloud Empire* (seeds: cumulus, stratus, nimbus, twilight, vault, drift, empire). You look straight up into a sky with no horizon. Full-frame clouds drift past in parallax layers, wind can blow from any direction, clouds swell as they pass overhead, and a halftone filter and time-of-day cycle set the look. It has a settings panel, share links, and `?ui=0` capture mode, all in a single ~40KB `index.html` with no dependencies. Abstract, generative, and tunable, built from a fistful of random words. That is the bar.
