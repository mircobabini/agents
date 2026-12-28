/**
 * Voices Plugin for Stranger Agents.
 *
 * Voice profiles (writing style guides) that shape how the AI writes.
 *
 * The app's voices UI (the Voices view, "Create voice", per-chat voice
 * picking) is retired. What stays is server-side, for API and CLI callers:
 * /api/plugins/voices, a chat request's `voiceId` prompt section, and the
 * voiceprint skill. Stored profiles in {DATA_DIR}/voices are untouched.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { addFilter } from "@/lib/plugins/hooks";
import type { StrangerAgentsPlugin } from "@/lib/plugins/types";
import { workspacePluginAllows, type WorkspacePolicyContext } from "@/lib/workspaces";
import { getVoice, formatVoiceForPrompt } from "./voices";

// Load the voiceprint skill content
let voiceprintSkillContent: string | null = null;
function getVoiceprintSkill(): string {
  if (voiceprintSkillContent) return voiceprintSkillContent;
  try {
    voiceprintSkillContent = readFileSync(
      join(process.cwd(), "plugins", "voices", "skills", "voiceprint.md"),
      "utf-8",
    );
  } catch {
    voiceprintSkillContent = "";
  }
  return voiceprintSkillContent;
}

const voicesPlugin: StrangerAgentsPlugin = {
  name: "voices",
  label: "Voices",
  description: "Voice profiles for document writing style",

  register() {
    // Server-only: inject active voice into system prompt
    addFilter(
      "system:promptSections",
      (sections: unknown[], context: WorkspacePolicyContext) => {
        if (!workspacePluginAllows(context?.workspacePolicy, "voices", "context", "voice-profile")) return sections;
        const voiceId = context?.voiceId;
        if (!voiceId) return sections;

        const voice = getVoice(voiceId);
        if (!voice) return sections;

        return [...sections, { id: "voice-profile", plugin: "voices", content: formatVoiceForPrompt(voice) }];
      },
    );

    // Server-only: contribute voiceprint skill
    addFilter("skills:list", (skills: Array<{ id: string; name: string; description: string; content: string; category?: string; modelTier?: string }>, context?: WorkspacePolicyContext) => {
      if (!workspacePluginAllows(context?.workspacePolicy, "voices", "skills", "voiceprint")) return skills;
      const content = getVoiceprintSkill();
      if (!content) return skills;
      return [
        ...skills,
        {
          id: "voiceprint",
          name: "Voice Profile Generator",
          description: "Create a custom voice profile from writing samples",
          content,
          category: "Stranger Agents",
          modelTier: "top",
        },
      ];
    });
  },
};

export default voicesPlugin;
