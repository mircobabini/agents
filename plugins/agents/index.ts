/**
 * Agents Plugin for Stranger Agents.
 *
 * Adds the Agent Builder skill — a guided interview that creates
 * agent personality files (identity.md + soul.md) through conversation.
 *
 * Follows the same pattern as the Voices plugin:
 * - Contributes the agent-builder skill via skills:list filter
 * - Registers a saveAgent tool via tools:register filter
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { addFilter } from "@/lib/plugins/hooks";
import type { StrangerAgentsPlugin } from "@/lib/plugins/types";
import { workspacePluginAllows, type WorkspacePolicyContext } from "@/lib/workspaces";
import { createFolder, saveFolderFile, selectFile } from "@/lib/context";
import { syncAgents } from "@/lib/agents";
import { tool } from "ai";
import { z } from "zod";

// Sync the agents cache table (filesystem → DB). Idempotent.
// Wrapped so a sync failure never breaks plugin registration or saveAgent.
function safeSyncAgents(label: string): void {
  try {
    syncAgents();
  } catch (e) {
    console.error(`[agents-plugin] syncAgents failed (${label}):`, e);
  }
}

/**
 * Creating agents is for admins. A context with no person (a scheduled or
 * system run) keeps the tool, as before; a signed-in non-admin doesn't get
 * the saveAgent tool or the agent-builder skill.
 */
function personNotAdmin(context?: WorkspacePolicyContext): boolean {
  return !!context?.user && context.user.role !== "admin";
}

// Load the agent-builder skill content (cached after first read)
let skillContent: string | null = null;
function getSkill(): string {
  if (skillContent) return skillContent;
  try {
    skillContent = readFileSync(
      join(process.cwd(), "plugins", "agents", "skills", "agent-builder.md"),
      "utf-8",
    );
  } catch {
    skillContent = "";
  }
  return skillContent;
}

const agentsPlugin: StrangerAgentsPlugin = {
  name: "agents",
  label: "Agents",
  description: "Agent personality builder skill",

  register() {
    // Sync the agents cache table at plugin load. Picks up filesystem edits
    // made between restarts (e.g. someone edited identity.md directly).
    safeSyncAgents("register");

    // Register saveAgent tool — creates agent folder with identity.md + soul.md. Admins only.
    addFilter("tools:register", (tools: Record<string, unknown>, context?: WorkspacePolicyContext) => {
      if (!workspacePluginAllows(context?.workspacePolicy, "agents", "tools", "saveAgent")) return tools;
      if (personNotAdmin(context)) return tools;
      return {
        ...tools,
        saveAgent: tool({
          description:
            "Save a new agent to the context library. Creates an agent folder with identity.md and soul.md files, and activates the agent. The emoji and accentColor are written into identity.md frontmatter and used by the Agents tab UI. Use after completing the agent builder interview.",
          inputSchema: z.object({
            name: z
              .string()
              .describe("Agent display name (e.g. 'ResearchBot', 'CodeBot')"),
            emoji: z
              .string()
              .describe("Single emoji representing the agent"),
            accentColor: z
              .string()
              .describe(
                "Hex color (e.g. '#6366f1') for this agent's UI accent — card border, chip, message label. Pick something that matches the agent's vibe.",
              ),
            identityContent: z
              .string()
              .describe("Full markdown content for identity.md (without frontmatter — the saver writes the frontmatter)"),
            soulContent: z
              .string()
              .describe("Full markdown content for soul.md (without frontmatter)"),
          }),
          execute: async ({
            name,
            emoji,
            accentColor,
            identityContent,
            soulContent,
          }: {
            name: string;
            emoji: string;
            accentColor: string;
            identityContent: string;
            soulContent: string;
          }) => {
            const folderId = name
              .toLowerCase()
              .replace(/[^a-z0-9-]/g, "-")
              .replace(/-+/g, "-")
              .replace(/^-|-$/g, "");

            // Create folder (may already exist if retrying — that's fine)
            createFolder("agents", folderId);

            // Save both files. emoji + accentColor land in identity.md frontmatter
            // so the Agents tab card picks them up.
            saveFolderFile(
              "agents",
              folderId,
              "identity",
              `${emoji} ${name}`,
              identityContent,
              { emoji, accentColor },
            );
            saveFolderFile(
              "agents",
              folderId,
              "soul",
              `${name}'s Soul`,
              soulContent,
            );

            // Auto-select the new agent (global selection, no userId in tool context)
            selectFile("agents", folderId);

            // Refresh the agents cache table so the new agent gets an FK target
            // for feed subscriptions and other downstream tables.
            safeSyncAgents("saveAgent");

            return `Agent "${name}" ${emoji} saved and activated. It's now available in the Agents tab.`;
          },
        }),
      };
    });

    // Register the agent-builder skill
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
          suppressIdentity?: boolean;
        }>,
        context?: WorkspacePolicyContext,
      ) => {
        if (!workspacePluginAllows(context?.workspacePolicy, "agents", "skills", "agent-builder")) return skills;
        if (personNotAdmin(context)) return skills;
        const content = getSkill();
        if (!content) return skills;
        return [
          ...skills,
          {
            id: "agent-builder",
            name: "Agent Builder",
            description:
              "Build a new agent with a custom personality through a guided interview",
            content,
            category: "Stranger Agents",
            modelTier: "top",
            suppressIdentity: true,
          },
        ];
      },
    );
  },
};

export default agentsPlugin;
