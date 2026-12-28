/**
 * Suno Plugin for Stranger Agents.
 *
 * Contributes the "Suno Prompt" skill — turns a song idea, vibe, or reference
 * into two Suno-ready artifacts (lyrics.txt + style-prompt.txt) the user can
 * iterate on in the artifact pane. Agent-neutral: runs in the voice of
 * whichever agent the user has selected.
 *
 * Pattern mirrors the Agents plugin: load skill markdown from disk, register
 * via the `skills:list` filter, no extra tools needed (uses the core
 * updateArtifact / patchArtifact tools already available in every profile).
 *
 * Also guards file-write tools so a style prompt over Suno's 1000-character
 * limit can't be written (see style-prompt-guard.ts).
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { addFilter } from "@/lib/plugins/hooks";
import type { StrangerAgentsPlugin } from "@/lib/plugins/types";
import { workspacePluginAllows, type WorkspacePolicyContext } from "@/lib/workspaces";
import { guardStylePromptWrites } from "./style-prompt-guard";

// Auto-load the skill when a message asks for a Suno/style prompt.
const SUNO_PROMPT_TRIGGERS = [
  String.raw`\bsuno\b.{0,40}\bprompts?\b`,
  String.raw`\bprompts?\b.{0,40}\bsuno\b`,
  String.raw`\bstyle[- ]prompts?\b`,
];

let skillContent: string | null = null;
function getSkill(): string {
  if (skillContent) return skillContent;
  try {
    skillContent = readFileSync(
      join(process.cwd(), "plugins", "suno", "skills", "suno-prompt.md"),
      "utf-8",
    );
  } catch {
    skillContent = "";
  }
  return skillContent;
}

const sunoPlugin: StrangerAgentsPlugin = {
  name: "suno",
  label: "Suno",
  description: "Suno Prompt skill — emits lyrics + style-prompt artifacts for Suno music generation",

  register() {
    addFilter("tools:register", (tools: Record<string, unknown>, context?: WorkspacePolicyContext) => {
      if (!workspacePluginAllows(context?.workspacePolicy, "suno", "skills", "suno-prompt")) return tools;
      return guardStylePromptWrites(tools, context?.workspace);
    });

    addFilter(
      "skills:list",
      (
        skills: Array<{
          id: string;
          name: string;
          description: string;
          content: string;
          category?: string;
          modelTier?: string;
          defaultMode?: string;
          suppressIdentity?: boolean;
          conversationFirst?: boolean;
          triggers?: string[];
        }>,
        context?: WorkspacePolicyContext,
      ) => {
        if (!workspacePluginAllows(context?.workspacePolicy, "suno", "skills", "suno-prompt")) return skills;
        const content = getSkill();
        if (!content) return skills;
        return [
          ...skills,
          {
            id: "suno-prompt",
            name: "Suno Prompt",
            description:
              "Turn a song idea into Suno-ready lyrics + style prompt artifacts, then iterate.",
            content,
            category: "Stranger Agents",
            modelTier: "top",
            defaultMode: "chat",
            suppressIdentity: true,
            conversationFirst: true,
            triggers: SUNO_PROMPT_TRIGGERS,
          },
        ];
      },
    );
  },
};

export default sunoPlugin;
