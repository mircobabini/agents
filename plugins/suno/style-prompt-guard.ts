/**
 * Enforces the Suno style-prompt character limit on file writes.
 *
 * Any write to a `*style-prompt*.txt|md` file is measured: the style paragraph
 * (everything before the `Title:` / `Weirdness:` settings note) must stay under
 * 1000 characters. Full writes over the limit are blocked; patches are checked
 * after they land and come back with a must-fix warning.
 */

import type { DbWorkspace } from "@/lib/workspaces";
import {
  guardFileWriteTools,
  normalizeToolPath,
  readWorkspaceText,
  type FileWriteInput,
} from "@/lib/plugins/tool-guards";

export const STYLE_PROMPT_LIMIT = 1000;

const STYLE_PROMPT_PATH = /(^|\/)[^/]*style-prompt[^/]*\.(txt|md)$/i;
const SETTINGS_LINE = /^\s*(Title|Weirdness|Style Influence|Audio Influence)\s*:/im;

export function isStylePromptPath(path: string | undefined): boolean {
  return STYLE_PROMPT_PATH.test(normalizeToolPath(path));
}

/** The pasteable style paragraph — content before the settings note. */
export function stylePromptProse(content: string): string {
  const match = SETTINGS_LINE.exec(content);
  return (match ? content.slice(0, match.index) : content).trim();
}

export function stylePromptOverLimit(content: string): number | null {
  const length = stylePromptProse(content).length;
  return length >= STYLE_PROMPT_LIMIT ? length : null;
}

function overLimitMessage(length: number, written: boolean): string {
  const cut = length - STYLE_PROMPT_LIMIT + 50;
  return written
    ? `STYLE PROMPT OVER LIMIT: the style paragraph is now ${length} characters (limit: under ${STYLE_PROMPT_LIMIT}; the Title/Weirdness/Style Influence/Audio Influence note doesn't count). Suno truncates past the limit. Trim ~${cut} characters now — cut adjectives, merge sentences — and rewrite the file before telling the user it's done.`
    : `Blocked: the style paragraph is ${length} characters (limit: under ${STYLE_PROMPT_LIMIT}; the Title/Weirdness/Style Influence/Audio Influence note doesn't count). Suno truncates past the limit, so nothing was written. Cut ~${cut} characters — drop adjectives, merge sentences, keep instrumentation/vocal/tempo — and write it again.`;
}

export function guardStylePromptWrites<T extends Record<string, unknown>>(
  tools: T,
  workspace: DbWorkspace | null | undefined,
): T {
  return guardFileWriteTools(tools, {
    before: (tool, input: FileWriteInput) => {
      if (!isStylePromptPath(input.path) || typeof input.content !== "string") return null;
      if (tool === "patchFile" || tool === "patchArtifact") return null;
      const over = stylePromptOverLimit(input.content);
      return over ? overLimitMessage(over, false) : null;
    },
    after: (tool, input, result) => {
      if (!isStylePromptPath(input.path) || (tool !== "patchFile" && tool !== "patchArtifact")) return null;
      const resultContent = (result as { content?: unknown }).content;
      const content = typeof resultContent === "string"
        ? resultContent
        : readWorkspaceText(workspace, normalizeToolPath(input.path));
      if (content == null) return null;
      const over = stylePromptOverLimit(content);
      return over ? overLimitMessage(over, true) : null;
    },
  });
}
