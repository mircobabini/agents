/**
 * Gate that keeps new lyric deliverables behind the write-lyrics process.
 *
 * In a disk workspace, creating `artifacts/<slug>-lyrics*.txt` is blocked until
 * the Phase 1 stream-of-consciousness draft exists at
 * `notes/<slug>-draft-1.txt`. Edits to an existing lyrics file pass through.
 */

import { existsSync, readdirSync } from "node:fs";
import { resolveWorkspacePath, type DbWorkspace } from "@/lib/workspaces";
import { guardFileWriteTools, normalizeToolPath } from "@/lib/plugins/tool-guards";

const LYRICS_PATH = /^artifacts\/(.+?)-lyrics[^/]*\.txt$/i;

export function lyricsSlug(path: string | undefined): string | null {
  const match = LYRICS_PATH.exec(normalizeToolPath(path));
  return match ? match[1] : null;
}

function exists(ws: DbWorkspace, relPath: string): boolean {
  try {
    return existsSync(resolveWorkspacePath(ws, relPath));
  } catch {
    return false;
  }
}

export function hasPhaseOneDraft(ws: DbWorkspace, slug: string): boolean {
  try {
    const notesDir = resolveWorkspacePath(ws, "notes");
    if (!existsSync(notesDir)) return false;
    const prefix = `${slug.toLowerCase()}-draft`;
    return readdirSync(notesDir).some((name) => name.toLowerCase().startsWith(prefix));
  } catch {
    return false;
  }
}

function blockedMessage(slug: string): string {
  return `Blocked: new lyrics go through the write-lyrics skill (skills/write-lyrics.md), and its Phase 1 draft isn't on disk yet. Run the phases in order: Phase 0 cliché filter, Phase 1 stream-of-consciousness draft saved to notes/${slug}-draft-1.txt, Phase 2 pick the seed, Phase 3 structure + rhyme, Phase 4 write around the seed (notes/${slug}-draft-2.txt), Phase 5 canon passes + cliché audit — then write artifacts/${slug}-lyrics.txt. If the user supplied the lyrics themselves or explicitly asked to skip the process, write notes/${slug}-draft-1.txt with one line saying so, then retry.`;
}

export function gateLyricsWrites<T extends Record<string, unknown>>(
  tools: T,
  workspace: DbWorkspace | null | undefined,
): T {
  if (!workspace) return tools;
  return guardFileWriteTools(tools, {
    before: (tool, input) => {
      if (tool === "patchFile" || tool === "patchArtifact") return null;
      const slug = lyricsSlug(input.path);
      if (!slug) return null;
      if (exists(workspace, normalizeToolPath(input.path))) return null;
      return hasPhaseOneDraft(workspace, slug) ? null : blockedMessage(slug);
    },
  });
}
