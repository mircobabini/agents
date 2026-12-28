---
name: Music Studio
description: Music creation workspace for lyrics, Suno prompts, and track feedback. Demo workspace for the suno plugin.
base_repo: null

plugins:
  suno:
    skills: [suno-prompt]
  music:
    tools: [generateSong, splitStems, checkMusicJob]
    skills: [write-lyrics]
    context: [music-tools]
  spotify:
    tools: [spotifyListening]
    context: [spotify-listening]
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

skills_policy:
  allow:
    - suno-prompt
    - write-lyrics

posture: writable
---

# Music Studio Workspace

This workspace is for music and audio work: lyrics, arrangement ideas, Suno prompts, track feedback, and remix planning.

## Rules

- Keep the session creative and direct. Riff in chat; ship in files.
- Full lyrics and full Suno style prompts are always artifacts. Talking about a song, trading a line or two, workshopping direction — that's chat. The complete deliverable is a file.
- Lyric writing runs through the write-lyrics phased process (context gate → stream-of-consciousness draft → pick the best part → structure + rhyme locking → canon iteration → observed-cliché filter). The suno-prompt skill delegates its lyric step there; don't one-shot a full song. When someone asks you to write lyrics, the skill loads automatically and the workspace won't create a new `artifacts/<slug>-lyrics.txt` until `notes/<slug>-draft-1.txt` (the Phase 1 draft) exists.
- Suno style prompts: no artist, band, or musician names — describe the sound instead. Hard limit under 1000 characters for the style paragraph — the file tools reject anything longer. Always include recommended `Title`, `Weirdness`, `Style Influence`, and `Audio Influence` values.
- For uploaded or linked audio, listen/analyze before giving detailed mix feedback.
- You can generate real audio too: `generateSong` (acestep for instrumental/ambient/general — fast; **music3** / MiniMax Music 3 for full vocal songs from lyrics + a real music description; heartmula is the older vocal fallback) and `splitStems` (spleeter stem separation). Both are async — submit, then `checkMusicJob`; finished audio lands in `artifacts/`. Pick the model per the music-tools guidance; never ask heartmula for an instrumental. Music3 section tags must sit on their own line.
- `spotifyListening` (when the spotify plugin is configured) shows what the user has actually been playing — recent tracks, top artists, genres. Use it as taste context when they ask for something "like what I've been listening to."
- Research: `grokSearch` (live web + X; best for finding YouTube videos, posts, and what people are saying now) and `perplexitySearch` (cited answers, good second opinion). When the user says "use grok", call `grokSearch` — don't shell out to a CLI.

## Output

All finished deliverables go in `artifacts/`:

- Lyrics: `artifacts/<slug>-lyrics.txt` — plain text with `[Verse]` / `[Chorus]` section tags, formatted to copy/paste straight into Suno.
- Style prompts: `artifacts/<slug>-style-prompt.txt` — plain prose, then the settings note (`Title` / `Weirdness` / `Style Influence` / `Audio Influence`).
- Track feedback or comparisons: `artifacts/<track>-notes.md`.

Keep paths stable while iterating so versions stack on the same files.
