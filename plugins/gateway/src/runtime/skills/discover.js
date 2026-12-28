import { readdir, readFile } from "fs/promises";
import { existsSync } from "fs";
import { join } from "path";
import { fileURLToPath } from "url";

function parseFrontmatterValue(value) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  // Inline flow arrays: params: [TICKER, PEERS], tags: [investing, favorite].
  // Naive comma split — fine for the simple tokens our skills use inline;
  // anything with commas in values uses block-style arrays.
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((item) => parseFrontmatterValue(item)).filter((item) => item !== "");
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try { return JSON.parse(trimmed); } catch { return trimmed.slice(1, -1); }
  }
  // Strip trailing inline comments from unquoted scalars (YAML: whitespace + #)
  return trimmed.replace(/\s+#.*$/, "").trim();
}

export function parseFrontmatter(content) {
  const match = String(content || "").match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return { frontmatter: {}, body: String(content || "") };

  const meta = {};
  const lines = match[1].split(/\r?\n/);
  let currentKey = null;
  let currentArray = null;
  let currentObject = null;

  for (const line of lines) {
    const arrayItem = line.match(/^\s+-\s+(.+?)\s*$/);
    if (arrayItem && currentKey) {
      // "- key: value" starts an OBJECT list item (e.g. params entries with
      // name/description/required); a plain "- value" stays a scalar item.
      const inner = arrayItem[1].match(/^(\w[\w_]*):\s*(.*)$/);
      if (inner) {
        currentObject = { [inner[1]]: parseFrontmatterValue(inner[2]) };
        currentArray.push(currentObject);
      } else {
        currentObject = null;
        currentArray.push(parseFrontmatterValue(arrayItem[1]));
      }
      continue;
    }
    // Continuation fields of the current object list item ("    required: true").
    const objectField = currentObject && line.match(/^\s{3,}(\w[\w_]*):\s*(.*)$/);
    if (objectField) {
      currentObject[objectField[1]] = parseFrontmatterValue(objectField[2]);
      continue;
    }
    if (currentKey) {
      meta[currentKey] = currentArray;
      currentKey = null;
      currentArray = null;
      currentObject = null;
    }
    const bareKey = line.match(/^(\w[\w_]*):\s*$/);
    if (bareKey) {
      currentKey = bareKey[1];
      currentArray = [];
      continue;
    }
    const kv = line.match(/^(\w[\w_]*):\s*(.+)$/);
    if (kv) {
      let value = parseFrontmatterValue(kv[2]);
      if (typeof value === "string" && /^\d+$/.test(value)) value = parseInt(value, 10);
      meta[kv[1]] = value;
    }
  }
  if (currentKey) meta[currentKey] = currentArray;

  const body = String(content).slice(match[0].length).trim();
  return { frontmatter: meta, body };
}

// Skills shipped in this repo. Searched after the deployment's own skills dir,
// so a deployment can override a bundled skill by using the same name.
export const BUNDLED_SKILLS_DIR = fileURLToPath(new URL("../../../skills/", import.meta.url));

async function collectCandidates(skillsDir) {
  let entries;
  try {
    entries = await readdir(skillsDir, { withFileTypes: true });
  } catch (err) {
    console.error(`[skills] discover failed for ${skillsDir}:`, err.message);
    return [];
  }

  const candidates = [];
  for (const entry of entries) {
    if (entry.name === "_archive" || entry.name.startsWith(".") || entry.name.startsWith("_")) continue;
    if (entry.isDirectory()) {
      const skillFile = join(skillsDir, entry.name, "SKILL.md");
      if (existsSync(skillFile)) candidates.push({ name: entry.name, path: skillFile });
    } else if (entry.isFile() && entry.name.endsWith(".md") && entry.name !== "README.md") {
      candidates.push({ name: entry.name.replace(/\.md$/, ""), path: join(skillsDir, entry.name) });
    }
  }
  return candidates;
}

/**
 * Walk the deployment's skills dir plus the repo's bundled skills dir for
 * folder-form (<name>/SKILL.md) and flat (<name>.md) skills. Skips entries
 * without `execution: background` (context-only skills). First dir to define a
 * name wins, so a deployment skill shadows the bundled one.
 *
 * @param {string|string[]} skillsDir Deployment skills dir(s). Bundled skills
 *                                    are always searched, even with none set.
 * Returns Array<{ name, filename, model, description, examples, gate_patterns, params, explicit, frontmatter }>.
 */
export async function discoverSkills(skillsDir) {
  const dirs = [...(Array.isArray(skillsDir) ? skillsDir : [skillsDir]).filter(Boolean), BUNDLED_SKILLS_DIR];
  const candidates = [];
  for (const dir of [...new Set(dirs)]) {
    candidates.push(...await collectCandidates(dir));
  }

  const seen = new Set();
  const skills = [];
  for (const { name, path } of candidates) {
    if (seen.has(name)) continue;

    let content;
    try { content = await readFile(path, "utf-8"); } catch { continue; }
    const { frontmatter, body } = parseFrontmatter(content);
    if (frontmatter.execution !== "background") continue;

    // Claim the name only once the entry is a real runnable skill. Claiming it
    // earlier let an unreadable or non-background file in the deployment dir
    // shadow a valid bundled skill of the same name, silently and unlogged.
    seen.add(name);

    skills.push({
      name,
      filename: path,
      model: frontmatter.model || "sonnet",
      description: frontmatter.description || "",
      examples: Array.isArray(frontmatter.examples) ? frontmatter.examples : [],
      gate_patterns: Array.isArray(frontmatter.gate_patterns) ? frontmatter.gate_patterns : [],
      ...normalizeParams(frontmatter.params),
      tags: Array.isArray(frontmatter.tags) ? frontmatter.tags : [],
      explicit: frontmatter.explicit === true || frontmatter.explicit === "true",
      output: frontmatter.output || null,
      workspace: frontmatter.workspace || null,
      frontmatter,
      body,
    });
  }

  return skills;
}

/**
 * Normalize frontmatter `params` into { params, required_params }.
 *
 * Two shapes are accepted:
 *   params: [URL, TITLE]                      # strings — required (back-compat)
 *   params:                                   # objects — optional by default
 *     - name: INCLUDE_CLOSED
 *       description: "true to include closed items"
 *     - name: URL
 *       required: true
 *
 * The distinction matters for intent routing: a skill whose only params are
 * OPTIONAL flags must not be dropped by the "param-taking skill with no
 * extractable param" guard — "give me the internal projects report" is a
 * perfectly-formed request even though no flag was mentioned.
 */
export function normalizeParams(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const defs = list
    .map((p) => {
      if (typeof p === "string") return { name: p, required: true };
      if (p && typeof p === "object" && p.name) {
        return { name: String(p.name), required: p.required === true || p.required === "true" };
      }
      return null;
    })
    .filter(Boolean);
  return {
    params: defs.map((d) => d.name),
    required_params: defs.filter((d) => d.required).map((d) => d.name),
  };
}

export async function loadSkill(skillsDir, name) {
  const skills = await discoverSkills(skillsDir);
  return skills.find((s) => s.name === name) || null;
}
