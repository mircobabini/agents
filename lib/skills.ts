/**
 * Skills system for Stranger Agents.
 *
 * Skills are markdown-based prompt templates that guide the AI through
 * structured workflows (voiceprint interviews, content briefs, etc.).
 *
 * Skills load from two sources:
 * 1. content/skills/ — bundled skills that ship with the repo
 * 2. Plugin contributions via the skills:list filter hook
 *
 * Each skill directory contains a SKILL.md with the prompt template.
 */

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { applyFilters } from "./plugins/hooks";
import {
  filterSkillsForWorkspacePolicy,
  type WorkspacePolicyContext,
} from "@/lib/workspaces";

export type Skill = {
  id: string;
  name: string;
  description: string;
  content: string;
  /** Category for browser grouping/filtering (e.g. "Email", "Lead Magnets") */
  category?: string;
  /**
   * How the skill is applied when launched from the browser.
   * - "new" (default): start a fresh chat so the skill's system prompt owns the thread
   * - "current": apply to the active chat — meant for transformations on in-thread content
   */
  mode?: "new" | "current";
  /** Recommended model tier for this skill */
  modelTier?: "top" | "mid" | "base";
  /** Default chat mode for this skill (id from content/modes.json — e.g. "write", "research"). Hard-overrides the auto-mode router. */
  defaultMode?: string;
  /** If true, suppress the active agent's identity/soul from the system prompt */
  suppressIdentity?: boolean;
  /**
   * If true, this skill builds context through conversation before producing artifacts.
   * The chat route softens its artifact-creation pressure on turn 1, skips the empty-pane
   * "use updateArtifact" reminder, and the auto-mode router is blocked from picking Write.
   * For skills like suno-prompt that need to ask the user for entropy before generating.
   */
  conversationFirst?: boolean;
  /**
   * Case-insensitive regex sources. When the latest user message matches one
   * and the skill is available in the chat's workspace, the chat route loads
   * the skill's prompt for that turn even if the thread has no active skill.
   * Triggers never change the model; modelTier applies only to launched skills.
   */
  triggers?: string[];
};

type FrontmatterFields = {
  name?: string;
  description?: string;
  category?: string;
  mode?: "new" | "current";
  modelTier?: "top" | "mid" | "base";
  defaultMode?: string;
  suppressIdentity?: boolean;
  conversationFirst?: boolean;
  triggers?: string[];
};

/**
 * Parse a minimal YAML frontmatter block at the top of a SKILL.md file.
 * Supports simple key:value pairs.
 *
 * Keys recognized at top level: name, description, category, mode,
 * model-tier / modelTier, default-mode, suppress-identity, conversation-first,
 * triggers (a JSON array of regex strings, or a single regex).
 */
function parseFrontmatter(content: string): { fields: FrontmatterFields; body: string } {
  if (!content.startsWith("---")) return { fields: {}, body: content };
  const end = content.indexOf("\n---", 3);
  if (end === -1) return { fields: {}, body: content };

  const block = content.slice(3, end).trim();
  const body = content.slice(end + 4).replace(/^\n+/, "");
  const fields: FrontmatterFields = {};

  const lines = block.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Skip blank lines and comments at top level
    if (!line.trim() || line.trim().startsWith("#")) continue;
    // Top-level key (no leading whitespace)
    const match = line.match(/^([a-zA-Z][a-zA-Z0-9_-]*)\s*:\s*(.*)$/);
    if (!match) continue;
    const key = match[1].toLowerCase().replace(/_/g, "-");
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }

    if (!value) continue;
    switch (key) {
      case "name": fields.name = value; break;
      case "description": fields.description = value; break;
      case "category": fields.category = value; break;
      case "mode": {
        const v = value.toLowerCase();
        if (v === "new" || v === "current") fields.mode = v;
        break;
      }
      case "model-tier":
      case "modeltier": {
        const v = value.toLowerCase();
        if (v === "top" || v === "mid" || v === "base") fields.modelTier = v;
        break;
      }
      case "suppress-identity":
      case "suppressidentity":
        fields.suppressIdentity = /^(true|yes|1)$/i.test(value);
        break;
      case "default-mode":
      case "defaultmode":
        fields.defaultMode = value.toLowerCase();
        break;
      case "conversation-first":
      case "conversationfirst":
        fields.conversationFirst = /^(true|yes|1)$/i.test(value);
        break;
      case "triggers":
        try {
          const parsed = JSON.parse(match[2].trim());
          const list = Array.isArray(parsed) ? parsed : [parsed];
          fields.triggers = list.filter((t): t is string => typeof t === "string" && t.length > 0);
        } catch {
          fields.triggers = [value];
        }
        break;
    }
  }

  return { fields, body };
}

const SKILLS_DIR = join(process.cwd(), "content", "skills");

let bundledSkillCache: Skill[] | null = null;

/** Extract name, description, category, and model tier from SKILL.md content */
function parseSkillMeta(
  id: string,
  content: string,
): {
  name: string;
  description: string;
  category?: string;
  mode?: "new" | "current";
  modelTier?: "top" | "mid" | "base";
  defaultMode?: string;
  suppressIdentity?: boolean;
  conversationFirst?: boolean;
  triggers?: string[];
} {
  const { fields, body } = parseFrontmatter(content);

  // Name: frontmatter first, then H1, then id-derived
  let name = fields.name || "";
  if (!name) {
    const nameMatch = body.match(/^#\s+(.+)/m);
    name = nameMatch
      ? nameMatch[1].trim()
      : id.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
  }
  // If frontmatter name looks slug-ish (all-lowercase-with-dashes), prefer the H1
  if (/^[a-z0-9-]+$/.test(name)) {
    const nameMatch = body.match(/^#\s+(.+)/m);
    if (nameMatch) name = nameMatch[1].trim();
  }

  // Description: frontmatter first, then first paragraph after heading
  let description = fields.description || "";
  if (!description) {
    const lines = body.split("\n");
    let pastHeading = false;
    for (const line of lines) {
      if (line.startsWith("# ")) { pastHeading = true; continue; }
      if (pastHeading && line.trim() && !line.startsWith("#")) {
        description = line
          .replace(/\*\*(.+?)\*\*/g, "$1")
          .replace(/\*(.+?)\*/g, "$1")
          .replace(/`(.+?)`/g, "$1")
          .trim();
        break;
      }
    }
  }
  if (!description) description = `Run the ${name} skill`;
  if (description.length > 240) description = description.slice(0, 237) + "...";

  // Model tier: frontmatter first, then legacy HTML-comment / key:value scan
  let modelTier = fields.modelTier;
  if (!modelTier) {
    const tierMatch = body.match(/model[_-]?tier:\s*(top|mid|base)/i);
    if (tierMatch) modelTier = tierMatch[1].toLowerCase() as "top" | "mid" | "base";
  }

  const suppressIdentity = fields.suppressIdentity ?? /suppress[_-]?identity/i.test(body);

  return {
    name,
    description,
    category: fields.category,
    mode: fields.mode,
    modelTier,
    defaultMode: fields.defaultMode,
    suppressIdentity,
    conversationFirst: fields.conversationFirst,
    triggers: fields.triggers,
  };
}

/** Load skills from content/skills/ directory */
function loadBundledSkills(): Skill[] {
  try {
    if (!existsSync(SKILLS_DIR)) return [];
    const dirs = readdirSync(SKILLS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();

    const skills: Skill[] = [];
    for (const dir of dirs) {
      const skillPath = join(SKILLS_DIR, dir, "SKILL.md");
      if (!existsSync(skillPath)) continue;
      const content = readFileSync(skillPath, "utf-8");
      const meta = parseSkillMeta(dir, content);
      skills.push({ id: dir, content, ...meta });
    }
    return skills;
  } catch {
    return [];
  }
}

/** Get all skills (bundled + plugin-contributed) */
export function getSkills(): Skill[] {
  return getSkillsForContext();
}

export function getSkillsForContext(ctx?: WorkspacePolicyContext): Skill[] {
  if (!bundledSkillCache) bundledSkillCache = loadBundledSkills();
  // Apply plugin contributions (e.g., voices plugin adds voiceprint skill)
  const skills = applyFilters("skills:list", bundledSkillCache, ctx);
  const filtered = filterSkillsForWorkspacePolicy(skills, ctx?.workspacePolicy);
  // Disk workspace: a materialized skills/<id>.md overrides in-memory content,
  // so per-workspace skill edits are live — the folder is the truth.
  const root = ctx?.workspace?.root_path;
  if (!root) return filtered;
  return filtered.map((skill) => {
    try {
      const materializedPath = join(root, "skills", `${skill.id}.md`);
      if (!existsSync(materializedPath)) return skill;
      const raw = readFileSync(materializedPath, "utf-8");
      const m = raw.match(/^---\n[\s\S]*?\n---\n?([\s\S]*)$/);
      return { ...skill, content: (m ? m[1] : raw).trim() };
    } catch {
      return skill;
    }
  });
}

/** Get a specific skill by ID */
export function getSkill(id: string, ctx?: WorkspacePolicyContext): Skill | null {
  return getSkillsForContext(ctx).find((s) => s.id === id) || null;
}

/** True when the text matches one of the skill's trigger patterns. */
export function skillMatchesText(skill: Pick<Skill, "triggers">, text: string): boolean {
  if (!text || !skill.triggers?.length) return false;
  return skill.triggers.some((pattern) => {
    try {
      return new RegExp(pattern, "i").test(text);
    } catch {
      return false;
    }
  });
}

/** Skills available in this context whose triggers match the message text. */
export function getTriggeredSkills(text: string, ctx?: WorkspacePolicyContext, excludeId?: string | null): Skill[] {
  if (!text.trim()) return [];
  return getSkillsForContext(ctx).filter((skill) => skill.id !== excludeId && skillMatchesText(skill, text));
}

/** Clear cache */
export function clearSkillCache(): void {
  bundledSkillCache = null;
}
