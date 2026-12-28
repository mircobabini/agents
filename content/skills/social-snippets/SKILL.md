---
name: Social Snippets
description: "Generate a set of social media posts from a piece of content. Takes a blog post, article, announcement, or topic and produces platform-ready snippets."
category: Social
mode: current
model-tier: mid
---

# Social Snippets

Generate a set of social media posts from a piece of content. Takes a blog post, article, announcement, or topic and produces platform-ready snippets.

## Flow

### Step 1: Source Content

Ask the user:
- Paste the content (or share a URL / describe the topic)
- Which platforms? (LinkedIn, Twitter/X, Facebook, Instagram, Threads — or "all")
- Any specific angle or CTA?

If they paste content directly, skip to generation.

### Step 2: Generate

Create an artifact with all snippets organized by platform. Use the active voice profile if one is set.

Format the artifact as a single markdown file with sections per platform:

```
## LinkedIn
[post text]

## Twitter/X
[post text — keep under 280 characters]

## Facebook
[post text]
```

### Platform Guidelines

**LinkedIn:**
- Opening hook in first 1-2 lines (this is what shows before "see more")
- 150-300 words
- No hashtag spam — 3 max, at the end
- Personal tone works better than corporate

**Twitter/X:**
- 280 character limit
- Generate 2-3 variations
- One can be a thread starter if the content is meaty

**Facebook:**
- Conversational, like talking to a friend
- Can be longer than Twitter but shorter than LinkedIn
- Include a question to drive comments if appropriate

**Instagram:**
- Caption style — can be longer
- Hashtags okay (5-10 relevant ones)
- Should work without the image context

### Rules

- Each snippet should stand alone — don't assume the reader saw other platforms
- Pull the most interesting/surprising/useful angle, not just a summary
- If a voice profile is active, follow it for all snippets
- No "Excited to announce..." or "I'm thrilled to share..."
- No "Check out our latest blog post!" — give them a reason to click
- Vary the approach across platforms — same message rephrased 4 times is lazy

### Step 3: Revise

Ask if they want adjustments to tone, length, or angle. Update the same artifact file.

## Notes

- Artifact path: `social-snippets.md` (or more specific if they have a topic slug)
- If source content is a URL, use webFetch to read it first
- Generate all requested platforms in one artifact, not separate files
