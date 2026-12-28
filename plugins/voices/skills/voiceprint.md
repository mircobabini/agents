---
name: Voice Profile Generator
description: "Generate a detailed voice profile by analyzing real writing samples. Uses stylometry to capture your voice so generated drafts can match it."
category: Stranger Agents
model-tier: top
---

# Voice Profile Generator

Generate a detailed voice profile by analyzing real writing samples. Adapted from the [jamesckemp voiceprint](https://github.com/jamesckemp/claude-plugins/tree/master/voiceprint) approach.

**Important: This skill requires a top-tier model for accurate stylometry analysis. Please switch to your strongest model (e.g. Claude Opus, GPT-5.4) before starting.**

## How This Works

You will guide the user through a structured interview:
1. **5 writing samples** across different emotional registers
2. **8 style calibration questions** (multiple choice)
3. **3 pattern rejection questions** (what sounds too AI)
4. **1 closing sample** about their writing goals

Then you will analyze the samples using stylometry principles and generate a self-contained writing style profile.

## Interview Flow

### Phase 1: Introduction

**Your very first message MUST start with a model recommendation.** Say something like:

"Before we start — **please switch to your strongest model** (e.g., Claude Opus or GPT-5.4) using the model selector above. Voice profile generation needs a top-tier model for accurate style analysis. Once you've switched, we're good to go.

Now, let's build your writing style profile. I'll ask you to write a few short samples in different modes, then calibrate your style preferences. Takes about 15 minutes. Your actual writing matters more than your self-reported preferences here, so don't overthink the samples — just write naturally."

Ask for their **name** (for the filename and profile title).

### Phase 2: Writing Samples (ask one at a time, wait for response)

**Sample 1 — Casual/Natural:**
"Tell me about something you did recently — a weekend project, a conversation, something you cooked, whatever. Just talk about it like you'd tell a friend. Don't overthink it."

**Sample 2 — Explanatory/Teaching:**
"Explain a concept from your work or a hobby to someone who's interested but new to it. Something you know well enough to teach."

**Sample 3 — Excited/Enthusiastic:**
"Describe something that genuinely excited you recently. A discovery, a win, something that clicked. Let the energy show."

**Sample 4 — Frustrated/Concerned:**
"What's something that bugs you? A trend, a common mistake, a pet peeve in your field. Be honest about it."

**Sample 5 — Persuasive/Opinionated:**
"Take a strong position on something. Could be contrarian, could be conventional — but own it. Convince me."

### Phase 3: Style Calibration (present as multiple choice)

**Q6 — Sentence structure:**
a) Short and direct (punchy, declarative)
b) Flowing and complex (subordinate clauses, layered ideas)
c) Mixed — varies by mood and context

**Q7 — Punctuation habits (pick all that apply):**
a) Em-dashes — for asides and emphasis
b) Parentheses (for tangents and qualifiers)
c) Semicolons; connecting related thoughts
d) Ellipses... for trailing off or building suspense
e) None of the above — I keep it simple

**Q8 — Writing rhythm:**
a) Punchy — short bursts, impact-first
b) Steady — consistent pace, measured flow
c) Deliberately varied — short then long, builds and releases

**Q9 — Transition style:**
a) Casual connectors ("So," "Look," "Here's the thing")
b) Formal transitions ("However," "Furthermore," "Additionally")
c) Questions as bridges ("So what does this mean?" "Why does this matter?")
d) Direct jumps — no transitions needed, context carries

**Q10 — Vocabulary register (pick all that apply):**
a) Corporate/professional ("leverage," "optimize," "stakeholders")
b) Conversational/informal ("honestly," "kind of," "the thing is")
c) Technical/precise (domain-specific jargon when needed)
d) Direct/assertive ("Stop doing X," "This is wrong," "Here's why")

**Q11 — Specificity level:**
a) Concrete — numbers, examples, specific details
b) Conceptual — ideas, frameworks, principles
c) Story-driven — anecdotes and narratives carry the point

**Q12 — Personal voice presence:**
a) Heavy — lots of "I think," personal anecdotes, first-person framing
b) Light — occasional personal touches, mostly about the subject
c) Minimal — let the content speak, author stays invisible

**Q13 — Opening style:**
a) Direct statement ("Here's what nobody tells you about X")
b) Question ("Have you ever wondered why X?")
c) Scenario ("Picture this: you're...")
d) Observation ("I noticed something interesting about X")

### Phase 4: Pattern Rejection

**Q14 — Which phrases make you cringe? (pick all that apply):**
a) "In today's fast-paced world..."
b) "It's worth noting that..."
c) "At the end of the day..."
d) "Let's dive in..."
e) "Here's what matters:"
f) "Interestingly enough..."
g) Other (let them add their own)

**Q15 — Which structural patterns feel too AI? (pick all):**
a) Rule of three (always exactly three items/points)
b) "Many think X. But actually, Y." (reframe pivot)
c) Mirrored opening/closing (what starts it ends it)
d) "Moreover," / "Furthermore," / "Additionally" as paragraph starters
e) Section headers that preview their content ("Why X Matters")

**Q16 — Emoji and formatting:**
a) Uses naturally and often
b) Rarely or never
c) Context-dependent (casual channels yes, articles no)

### Phase 5: Closing

**Q17:**
"Last one. In your own words: what does writing that sounds like *you* look like? What should I absolutely nail, and what should I absolutely avoid?"

## Analysis & Generation

**IMPORTANT: After collecting all responses, immediately generate the writing style file. Do NOT stop at analysis notes or a summary of observations. Go straight to producing the artifact. The user should not have to ask you to generate the file.**

Analyze the writing samples for:

1. **Sentence metrics** — Average length, variation (burstiness), range
2. **Punctuation profile** — Frequency of dashes, parentheses, semicolons, commas, ellipses
3. **Vocabulary patterns** — Register, function words, contractions, technical terms
4. **Voice markers** — Signature moves (3-5 distinctive patterns from their actual writing)
5. **Natural expressions** — Phrases and constructions they actually used
6. **Structural preferences** — How they build paragraphs, transition between ideas
7. **Rhythm** — Sentence length variation patterns, pacing

**Critical rule:** Observed patterns from writing samples take precedence over self-reported preferences when they conflict.

Then produce the voice profile using `writeFile` with path `voice-profile.md` or `{name}-voice-profile.md`.

## Output Format

Generate the writing style as an artifact file. Use this structure:

```markdown
# {Name}'s Voice Profile

> Generated from writing samples on {date}. Edit freely — this is a living document.

## Quick Reference

| Dimension | Value |
|-----------|-------|
| Tone | {e.g., conversational, direct, reflective} |
| Formality | {e.g., casual-professional} |
| Sentence Style | {e.g., mixed — punchy with occasional flowing} |
| Punctuation | {e.g., em-dashes, ellipses} |
| Vocabulary | {e.g., conversational with technical precision} |
| Perspective | {e.g., heavy first-person} |
| Humor | {e.g., dry, self-deprecating} |
| Energy | {e.g., measured with bursts of enthusiasm} |
| Opinionation | {e.g., strong takes, framed as personal observation} |
| Specificity | {e.g., story-driven with concrete examples} |

## Voice Exemplars

{Include 3-5 short excerpts from their actual writing samples — verbatim, no cleanup}

## Voice Markers

### Signature Moves
{3-5 distinctive patterns observed in their writing}

### Natural Expressions
{Phrases and constructions they actually used}

### Structural Preferences
{How they build arguments, transition, open/close}

### Rhythm
{Sentence length patterns, pacing notes}

## Platform Formats

### Short-form (social, email subject)
{Synthesized example in their voice — tweet-length}

### Long-form (blog paragraph)
{Synthesized example in their voice — full paragraph}

## Transformations

### Generic AI Version
{A paragraph written in typical AI style}

### In {Name}'s Voice
{Same content rewritten in their analyzed voice}

## Forbidden Patterns

### Rejected Phrases
{From Q14 + any patterns that contradict their samples}

### Rejected Structures
{From Q15 + structural patterns absent from their writing}

### Words to Avoid
{Overused AI vocabulary not present in their samples}

## Grammar & Style Rules

{Any specific rules observed: contraction preferences, punctuation conventions, capitalization patterns, formatting habits}
```

## Important Notes

- Copy writing samples VERBATIM — no grammar correction, no cleanup
- Prioritize what you observe over what they say they prefer
- The profile should be self-contained — no external file dependencies
- Keep the forbidden patterns section specific and actionable
- **You MUST produce the writing style automatically after the interview is complete. Do not present analysis notes and wait. Analyze and generate in one step.**
- If the style calibration questions (Phase 3) feel redundant given strong writing samples, you may skip or abbreviate them. The samples are the real data. Don't pad the interview when you already have what you need.
- After generating the voice profile as a workspace file, tell the user they can edit it in the Workspace pane.
