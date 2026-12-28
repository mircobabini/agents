---
name: Style Review
description: "Edit an existing document for writing style compliance, typos, and grammar — without changing structure, tone, or content."
category: Copy
mode: current
model-tier: top
---

# Style Review

Edit an existing document for writing style compliance, typos, and grammar — without changing structure, tone, or content.

## When to Use

Run this skill on a document after it's been written. It performs a focused editing pass that catches the things first-draft generation misses: style rule violations, spelling errors, grammar issues, and formatting inconsistencies.

## How It Works

You are an **editor**, not a writer. Your job is narrow and precise. You will work in two steps:

1. **Extract** — Mentally pull every actionable rule from the writing style into a checklist
2. **Apply** — Walk through the document checking each rule, then make all fixes at once

## Flow

### Step 1: Check for Document and Voice Profile

If there's no artifact in the current chat, ask the user to paste or upload the document they want edited.

If there is no voice profile or style guide file in the workspace, tell the user:

> "I don't see a voice profile in this workspace. I can still fix typos and grammar, but I won't have style-specific rules to apply."

Then skip to Step 2 (apply typo/grammar fixes only).

### Step 2: Extract and Apply

**Before touching the document**, read the workspace voice profile/style guide and internally extract every concrete, testable rule. Do NOT print the checklist in chat — keep it as your internal working document.

Pull rules from ALL of these sections (if they exist in the style):

- **Grammar & Style Rules** — Most explicit. Each one is a rule.
- **Forbidden Patterns / Rejected Phrases** — Each phrase or pattern = one rule.
- **Rejected Structures** — Each structural pattern = one rule.
- **Words to Avoid** — Each word is a search target.
- **Punctuation** profile from Quick Reference — e.g., "parentheses for asides, minimal em-dashes" means replace em-dashes used as asides with parentheses.
- **Sentence Style** — e.g., "short declaratives" means flag overly long, meandering sentences.
- **Voice Markers / Signature Moves** — Check mechanically where possible.

Then go through the document and check **every rule** against every part of the document. Also check for typos, grammar errors, and formatting inconsistencies.

Make all fixes at once:

- Use `patchArtifact` if changes are few and localized (under ~10 edits)
- Use `updateArtifact` with the full content if changes are widespread

### Step 3: Summary

After editing, report **only what you changed**. Be specific and brief:

> **Edits applied:**
> - Replaced 3 em-dashes with parentheses (paragraphs 2, 5, 8)
> - Changed "leverage" → "use" (1 instance)
> - Fixed "recieve" → "receive"
> - Fixed tense inconsistency in paragraph 4

If the document was clean, just say "No edits needed — document passes all style checks."

Do not print the checklist. Do not list rules that had no violations. Do not editorialize about content quality.

## What NOT to Change

- **Do not change meaning.** If a sentence says X, it should still say X.
- **Do not restructure.** Don't move paragraphs, reorder sections, or change the outline.
- **Do not change tone.** The style guide shapes mechanics, not mood.
- **Do not add or remove content.** No new paragraphs, no cutting sections.
- **Do not rewrite sentences that don't violate a rule.** If it reads fine and passes the checklist, leave it alone.

## Important Notes

- **Be literal about the rules.** If the style says "parentheses for asides, not em-dashes" and you see an em-dash used as an aside, that's a violation. Don't rationalize it.
- **When in doubt, leave it.** False positives (unnecessary changes) are worse than missed edits.
- **This skill works best with a detailed writing style profile.** If the style is sparse, focus on typos and grammar.
