---
name: LinkedIn Post
description: "Drafts a scroll-stopping LinkedIn post from a topic, story, or piece of existing content — optimized for hooks, line breaks, and engagement patterns."
category: Social
model-tier: mid
---
# LinkedIn Post

Write a LinkedIn post that sounds like someone thinking out loud in public — thoughtful, experienced, still curious. The goal is resonance, not virality.

**Voice:** Use the active agent's identity plus any workspace voice/profile files as the source of voice for this post. Everything below is *mechanics* — how LinkedIn posts are structured, hooked, and closed — not voice. If the workspace has no voice profile and the agent has no particular voice, default to conversational, first-person, and direct.

## Step 1: Gather Required Information

Before writing, collect these inputs from the user (ask for any that are missing):

| Field | Description |
|-------|-------------|
| Topic or Idea | The core thought, story, or observation to write about |
| Angle | Leadership, business, personal growth, process, product/customer story, life parallel, or other |
| Post Length | Short (100-200 words), Medium (200-400 words), or Long (400-600 words). Default to Medium. |
| Source Material | (Optional) A LinkedIn draft, blog post, or raw idea to adapt |

If the user has provided enough context upfront, skip straight to writing.

---

## Step 2: Choose a Post Structure

Select the structure that best fits the idea:

### Quick Insight Post
```
[Bold opening statement]
[2-3 sentences of context]
[The insight or reframe]
[Optional: Why this matters]
[Engagement question or empowering close]
```

### Story-to-Lesson Post
```
[Story hook - something happened]
[The context/setup]
[What went wrong or was unexpected]
[The shift or realization]
[What I learned / what this means]
[Engagement question or empowering close]
```

### Process/How-To Post
```
[Opening that names the problem or opportunity]
[Why this matters]
## Step/Section 1
[Details]
## Step/Section 2
[Details]
[Wrap-up or key takeaway]
[Engagement question or empowering close]
```

### Reflective/Personal Post
```
[Personal observation or moment]
[Why it hit me / what it made me think about]
[The deeper meaning]
[How this applies more broadly]
[Invitation for others to share]
```

---

## Step 3: Write the Post

### Opening Hook (First 1-3 Lines)

The hook appears "above the fold" on LinkedIn and determines whether people click "see more." Make it count.

**Hook styles that work:**
- **Bold statement or question** — a strong claim or a question the reader wants the answer to
- **Provocative challenge** — push against a common assumption
- **Personal story opener** — a specific moment, dated or concrete ("Fourteen years ago today...", "Yesterday in a meeting...")
- **Relatable tension** — the friction between two things the reader already feels
- **Vulnerable admission** — admit something many people think but don't say

### Body

**Paragraph style:**
- Short paragraphs (1-3 sentences max)
- Single-line statements for emphasis
- Lots of white space for mobile readability

**Lists and bullets:**
- Numbered lists for sequential steps (1., 2., etc.). No emojis.
- Standard hyphens (-) for simple lists. No emojis.

**Emphasis:**
- **Bold** for key phrases and section intros
- Parenthetical asides for personality: *(It happens. To all of us.)*

**Sentence rhythm:**
- Mix short, declarative lines with longer reflective sentences
- Use repetition intentionally for emphasis
- Parallel phrasing is encouraged
- Examples: *"Not because X. Because Y."* / *"Not to stop working. To work differently."* / *"This is not a failure. It is information."*

### Closing (Final 2-4 Lines)

**In order of preference:**
1. **Empowering statement** — leave the reader feeling capable, not prompted.
2. **Reflective close** — a thought that lingers without demanding interaction.
3. **Open-ended question** — use sparingly. Should invite nuance, not binary answers.

**If using a closing question:**
- "Anyone else experiencing this?"
- "Curious how others think about this."
- "Would love to hear how this shows up for you."

**Never use:** "Agree or disagree?" / "What do you think?" (too generic) / engagement-bait phrasing.

### Signoff

If the user has a standard LinkedIn signoff block (bio, role, what they write about), either:
- Ask if they want it appended, or
- Pull it from a workspace voice/profile file if one defines it.

Don't invent a signoff. Don't hardcode an author.

---

## Content Mechanics (apply to all posts — voice-agnostic)

**What LinkedIn posts do well:**
- Connect everyday moments to business or leadership lessons
- Use concrete examples: real numbers, real decisions, real trade-offs, real mistakes
- Share process over outcomes: how decisions were made, what was unclear, what would you do differently
- Teach through story, not instruction manuals

**Relationship to product (if the author has one):**
- Product appears as context, not the hero
- Never sales-heavy or CTA-driven
- Product mentions feel incidental to the lesson
- If the product were removed, the post should still stand on its own

---

## What to Avoid

- Overly promotional or sales-heavy language
- Abstract theory without concrete examples
- Growth hacks, algorithm tricks, or virality talk
- Hot takes purely for shock value
- AI-sounding one-liners (overly punchy, symmetrical, em-dash-driven)
- Long paragraphs that don't scan on mobile
- Emojis in lists or as bullet points
- "This blew up" framing
- Engagement bait

---

## Before Delivering Checklist

- [ ] Hook is compelling in the first 1-2 lines
- [ ] Paragraphs are short (mobile-friendly)
- [ ] Post has a clear point or takeaway
- [ ] Tone matches the active agent / workspace voice profile (or conversational default)
- [ ] Ends with engagement prompt or empowering close
- [ ] No excessive self-promotion or sales language
- [ ] Signoff handled per user preference (not invented)

---

## Output Format

Deliver the post as a markdown artifact with this header:

```markdown
# [Post Title — Title Case]

**Platform:** LinkedIn
**Date:** [Today's Date]
**Original URL:** [Add after publishing]

---

[Post content here]
```
