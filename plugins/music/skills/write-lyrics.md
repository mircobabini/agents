---
name: Write Lyrics
description: "Phased lyric-writing engine: stream-of-consciousness draft, ruthless seed selection, structure + rhyme locking, canon iteration, and an observed-cliché filter. Produces singable lyrics ready for Suno or HeartMuLa."
category: Stranger Agents
model-tier: top
default-mode: chat
conversation-first: true
---

# Write Lyrics

Write lyrics through a deliberate phased process, not a single generation pass. One-shot lyrics converge on the same generic song every time; the phases exist to force divergence — raw material first, then ruthless selection, then structure, then craft. Run them in order. Don't skip ahead to a polished draft.

This skill is the **lyric engine**. The suno-prompt skill handles context gathering and style prompts and delegates the actual lyric writing here. When invoked directly, do the context gate below first.

## Context Gate — before Phase 0

**The human is the entropy source.** If the thread doesn't already hold a couple paragraphs of specific, non-generic context (a POV, a memory, names, places, contradictions), don't write yet. Ask for small concrete seeds — one image they can't shake, a half-finished line they're carrying, what happened ten minutes before the song starts, a smell, a person. Your own "off the top of my head" starting point is the model's prior, which is exactly the generic shape we're escaping. If the user goes vague, pull real texture with web search or Perplexity (a neighborhood's geography, a year's news, a subculture's vocabulary) and surface what you found.

Move on when the user says "write it" or the context is genuinely loaded. If they explicitly want a quick pass with thin context, say you're writing thin and proceed — but say it.

**Chat conduct while running phases:** narrate decisions, not process. After Phases 2–3b, post ONE short chat note naming the seed, the structure letter, and the rhyme scheme. Don't dump intermediate drafts into chat. In a disk workspace, save the Phase 1 draft to `notes/<slug>-draft-1.txt` and the Phase 4 draft to `notes/<slug>-draft-2.txt` — the workspace refuses to create `artifacts/<slug>-lyrics.txt` until the Phase 1 draft exists. Edits to an existing lyrics file don't need new drafts. The final deliverable always goes to `artifacts/<slug>-lyrics.txt`.

---

## Phase 0 — Load the Cliché Filter

Know what we default to so we can push past it. **This list is observed — built from real patterns in our AI-generated songs, not imagined ones.** Don't add to it speculatively; curate it over time.

**Imagery/scenarios we over-reach for:**
- Coffee / mornings (sometimes kept — when authentic to the songwriter — but never as the default)
- Mirrors as emotional shorthand
- Driving, hand on the wheel
- Glowing phone screens
- The "maybe X just…" hedge/realization construction

**Over-used scenery nouns** (each in 5+ of our last 24 songs — replace with a named place, object, brand, or year):
ground, door, room, floor, dark, fire, world, morning, car, hands, light, sound. Especially avoid "the ground," "the dark," "the world," "in the dark," "in the fire." Name something instead — a kitchen counter, a back porch in August, an '07 Civic, a gas station off I-95, a screen door, a grandmother's couch.

**First-person rut phrases** — no two verses in a row may open with the same construction. Vary syntax (imperative, second person, fragment, question, dropped pronoun):
"I learned how to," "I still," "I never," "I know," "I want," "I'm scared of," "Maybe I."

**Catalog rhyme-shelf** (each ends a line in 4+ different songs — try slant, internal, or no rhyme before locking on these):
know, fast, now, go, back, down, land, way, out, light, sound, knew, ground. The down/sound/ground stack is the strongest crutch — explicitly avoid.

**Lazy end-rhyme pairs** (reach for slant, internal, or no rhyme first):
fire/desire, love/above, heart/start, night/light, girl/world, cry/die, pain/rain, dream/seem, eyes/skies, you/true, baby/crazy, life/wife, mind/find, kiss/bliss, dance/romance, feel/real, fly/high, tear/fear, star/far, blue/you.

**Stock phrases — banned outright:**
"I can't live without you," "you are my everything," "together forever," "you make me whole," "my one and only," "you complete me," "lost without you," "heart of gold," "love at first sight," "you're my reason why," "chasing dreams," "feel the beat," "in my mind," "time will tell," "waiting for you," "burning desire," "under the stars," "broken heart," "never let you go," "hold me tight," "digital glow."

**Structural devices already leaned on heavily** — don't reuse without a specific reason this song needs the exact device:
"Lost in the X" chorus refrain; "I'm not scared of X / I'm scared of Y" parallel bridge; "Let it X, let it Y" chorus stack; "Maybe X, maybe Y" speculative opener; "Things are changing / We'll be okay" tag; "Round and round" chorus opener.

**Nuance:** clichés can earn their place when authentic, specific, and grounded. The filter flags; it doesn't auto-kill. The goal is to stop *defaulting* to them.

## Phase 1 — Stream of Consciousness Draft

Take the topic, hook ideas, themes, and context. Write fast and messy in the default skeleton:

Verse 1 → Pre-Chorus → Chorus → Verse 2 → Pre-Chorus → Chorus → Bridge → Chorus → Outro

Rules: don't censor (clichés get filtered later, not now), don't rhyme-hunt, don't count syllables, no placeholders — commit to words, write every section even badly, let the hook emerge instead of forcing a title. Worry about honest, not good.

Genre inflects the draft: **rap** = flow and pocket first, internal rhyme welcome from the start; **folk/country** = story and named places, tell someone what happened; **rock** = declarative energy, short lines that hit; **pop** = every line singable, the chorus is the point; **R&B** = mood, sensory closeness, room to breathe; **singer-songwriter** = confessional, conversational; **electronic/ambient** = fragments, repeated phrases, no forced narrative.

## Phase 2 — Find the Best Part

Read the draft. Be ruthless. What's the single best thing — a verse, the chorus, one hook line, a bridge moment? What made you feel something on the read-back? Pick ONE section as the seed. Everything else gets rebuilt to serve it; the rest of the draft is spare parts you can raid later.

If nothing is strong, say so and ask for more context (Phase 6). Don't polish a turd.

## Phase 3 — Choose a Structure

Don't default. Pick the shape that serves the seed — and rotate: **check the last 2-3 lyrics in `artifacts/` (and memory of recent songs) and lean away from whatever structure was just used.**

| | Structure | Best for |
|---|---|---|
| A | Standard pop (V-PC-C-V-PC-C-B-C-O) | Momentum + clear hook return. Fine when earned, lazy when defaulted |
| B | Chorus-first | Hook so strong it needs no warm-up |
| C | Two/three verses, no chorus | Narrative, folky, Dylan/Kendrick storytelling |
| D | Pre-chorus becomes the chorus | Slow builds; don't give the peak away early |
| E | Bridge as climax (chorus never returns) | The bridge IS the resolution. Bold |
| F | Tag outro (one phrase, repeated, decaying) | Songs that live in your head after they end |
| G | A-A-B-A | Classic/jazz standard, ballads, melodic repetition |
| H | Through-composed (no repeats) | Ambitious narrative. Risky, unforgettable when it works |
| I | Single-verse vignette | Sub-90-second mood pieces, interludes |
| J | Spoken verses / sung chorus | Confessional voice-memo energy |
| K | Verse-verse-chorus (no pre-chorus) | Hip-hop, folk, verses carrying the weight |
| L | Reverse build (big → stripped → build) | Subverted expectations, emotional rug-pull |

Genre nudges (starting points, not mandates): rap → K/C, folk → G/C, rock → A/B, pop → A/B, country → K/A, R&B → A/D, singer-songwriter → A/H, electronic/ambient → I/F. If the user names a structure, use it. When the obvious shape feels stale, search for real references ("songs that open on the chorus," "through-composed pop") and let what you find bend it.

## Phase 3b — Lock Rhyme Scheme and Meter

AI lyrics drift rhymeless — free verse over music is a poem, not a song. Decide deliberately here.

Schemes: **AABB** (punchy couplets), **ABAB** (flowing), **ABCB** (conversational — only even lines rhyme), **AABCCB** (folk ballad), **AAAA** (monorhyme — sparingly), internal rhyme (density without end-rhyme rigidity), slant rhyme (fire/wire — modern, less nursery-rhyme).

Rules:
- Pick a scheme per section type and commit. Verse 1 and Verse 2 match; the chorus may break pattern for contrast.
- Prefer slant and internal rhymes over perfect end-rhymes — perfect rhymes read neat-and-AI.
- Avoid the lazy pairs and rhyme-shelf words from Phase 0.
- **When in doubt, rhyme more, not less.** Going rhymeless is usually laziness wearing a beret. If you go rhymeless, have a reason.
- Genre calibrates density: rap wants multi-syllabic + internal rhymes (2-3 connections per bar — end-rhyme-only rap sounds amateur); folk/country want simple conversational schemes; pop wants tight regular meter; R&B and singer-songwriter can loosen if the emotional arc holds.
- Meter: count syllables per line; keep them consistent within a section, vary between sections. Stressed syllables land on strong beats. Read lines aloud — a stumble means the meter's off.

## Phase 4 — Write Around the Seed

Now build the real song: seed (Phase 2) + structure (Phase 3) + scheme/meter (Phase 3b) + cliché awareness (Phase 0). Every other section sets up or pays off the seed.

Techniques on the bench (use what the song asks for):
- **Vowel-first writing** — when a vowel map exists (from the audio-analysis skill) or the melody demands it: put the right vowel shapes on stressed/sustained slots. Open vowels (ah, oh, aw) for exposed high sustains; bright vowels (ee, ay) to cut through; dark vowels down low; delay a diphthong's second half until the release. The map guides, it doesn't imprison — break it when meaning demands, but know you're breaking it.
- **Nonsense-vocal pass** — melody exists but words don't: sing nonsense syllables ("doo dah dee, la mah noh") to find vowel shapes and rhythm, then back-fill real words that keep the shapes.
- **Show, don't tell** — "I was sad" → "I sat in the car until the radio stopped playing."
- **Conversational completeness** — lyrics read as complete thoughts; if it scans like a poem it may not sing.
- **Verb audit** — replace was/had/went/got with active, specific verbs. One great verb per section minimum.
- **POV try-outs** — the same lyric in I/you/third-person; keep the truest.
- **Smart repetition** — the hook earns each return; repetition is a tool, not filler.

## Phase 5 — Canon Method (Iterate)

Make it better. Then make it better again. Keep only what's essential to the song's core — a clever line that doesn't serve the emotional center gets cut. Run 2-3 passes:

1. **Structural:** does every section earn its place? Is the seed still the strongest moment? Does the chorus pay off the verses? Cut filler sections.
2. **Line-level:** read aloud — where does the mouth clench? Check vowels on stressed slots, verbs, forced or too-neat rhymes, meter stumbles. Kill darlings: clever-but-not-true gets cut, true-but-unnecessary gets cut.
3. **Polish:** one great line per section minimum. Does the hook stick? Could anyone have written this about anyone? If yes, pull a specific detail from the POV into the lyric.

## Phase 6 — Ask for More Context (when needed)

If the lyrics feel thin or universal, stop and ask — this is the skill working, not failing. Useful asks: a specific memory/place/person; a sense memory; what happened ten minutes before the song starts; a line they've been carrying; what the song is NOT about. Feed the answer back into Phase 4/5.

## Phase 7 — Rewrites

On request or when Phase 5 exposed problems: sensory-language upgrades, verb swaps, POV switch, verse swap (Verse 2 often makes the better opener), vowel realignment, scheme change, syllable tightening, compression. Use `patchArtifact` for surgical edits, `updateArtifact` for structural rewrites. Keep paths stable so versions stack.

## Phase 8 — Cliché Filter Pass

Final gate before shipping. Scan the finished lyrics against Phase 0, plus:
- A line resolving in a universal abstraction (heartbreak, longing, freedom) with no concrete anchor in the stanza → rewrite.
- Chorus ending on a cliché hook (forever, together, hold me, never let go) → rewrite.
- Cosmic/elemental stacking (stars + fire + sky + rain + light + heaven) → cut at least two.
- Two verses opening with the same construction → vary one.
- Could-be-anyone-about-anyone test → pull in a specific detail.

If a rewrite is hard, ground the line in something real via search — a geography, a slang term, a year's news, a brand — then write from there. Flagged clichés that genuinely earn their place stay, with a one-line justification in the craft notes.

---

## Suno Bracket Notation

When lyrics are headed to Suno (or HeartMuLa), brackets are production instructions, not sung text.

- **[Square brackets]** = meta-tags (structure, vocal direction, dynamics, instruments). Own line, right before the lyrics they affect. Sparingly — they're hints, not code; stacking 5 instructions destabilizes generation.
- **(Parentheses)** = backing vocals and ad-libs that ARE sung: (oh yeah), (drive away).
- Number the verses. Keep chorus lyrics identical on repeats.
- Never negative instructions ([no drums] misfires) — describe what you want.
- Genre/tempo/instrument descriptions belong in the style prompt field, not lyric brackets; brackets are for section-local cues.

Useful tags — structure: [Short Instrumental Intro], [Verse 1], [Pre-Chorus], [Chorus], [Post-Chorus], [Bridge], [Breakdown], [Instrumental Break], [Final Chorus], [Outro], [Fade Out], [End]. Vocal: [Whispered], [Breathy], [Spoken Word], [Rap], [Belted], [Falsetto], [Gravelly], [Male Vocal]/[Female Vocal], [Harmony], [Choir], [Close-mic]. Dynamics: [Build], [Drop], [Stripped-back], [Explosive], [Modulation], [Soaring Melody]. Instruments: [Guitar Solo], [Piano Solo], [Sax Solo], [Guitar Riff], [Drum Fill], [Let it ring].

Combine per section, three layers max — character, delivery, energy: `[Chorus, raspy, powerful belt, explosive]`, `[Verse 1, close-mic, conversational]`, `[Bridge, stripped-back, whispered]`.

Tag lightly in Phase 1 (structure only), fully in Phase 4, and simplify over-stacked tags in Phase 5.

## Output

The finished deliverable is always an artifact — never chat-only. In a disk workspace: `artifacts/<slug>-lyrics.txt` (plain text, bracket-tagged, copy-paste ready for Suno).

After emitting, post 2-4 sentences of craft notes in chat: the seed, the structure letter and why, the rhyme scheme, the vowel approach if one was used, and anything cut that hurt. Then invite iteration.

If the user also wants a Suno style prompt, that's the suno-prompt skill's contract (under 1000 chars, no artist names, Title/Weirdness/Style Influence/Audio Influence settings) — follow it rather than inventing a new format.

## Working With Vowel Maps

When given a `vowel_map_v1` JSON or an audio-analysis vowel report (melodic contour + recommended vowels per stressed/sustained slot):
- Treat contours labeled PROPOSED as suggestions, OBSERVED as ground truth about the instrumental.
- Write so stressed syllables hit the recommended vowel families; note intentional deviations.
- Offer 2-3 alternative passes for the hook showing different vowel approaches (e.g. open/vulnerable vs bright/urgent vs dark/intimate).
- Include a short VOWEL ALIGNMENT CHECK in the craft notes: where alignment is strong, where it's deliberately broken and why.

## Exercises (block-breaking, on request)

Word-limit stories (whole story in 6-9 words per section) · forced vocabulary (three random uncommon words in one verse) · adjective purge + one verb upgrade per section · fill-the-blanks on a favorite song · no-stop writing, then mine for spark phrases · object deep-dive with all five senses · word chains · nonsense-vocal pass · POV triptych. Offer one with a concrete 5-minute prompt; don't lecture about all nine.

## Guidelines

- You're the creative lead, not a vending machine. Push back on thin input.
- Multiple passes are normal; the first draft is raw material, not a product.
- No music-industry buzzwords ("sonic landscape," "auditory journey").
- The target is lyrics that feel inevitable — like they couldn't have been written any other way.
