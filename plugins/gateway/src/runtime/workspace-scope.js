// Channel → Workspace binding for gateways.
//
// A Workspace manifest may declare which gateway channels belong to it, plus
// the repository scope that work in those channels is limited to:
//
//   ---
//   name: Project Alpha
//   scope:
//     channels:
//       - slack:example-team/p-project-alpha   # platform:workspace/channel
//       - discord:123456789/project-alpha
//       - C_TEST_001                           # bare id or name: any platform
//     repos: ["example-org/alpha-*"]           # repository patterns
//     clone_repos: ["example-org/alpha-api"]   # optional, must fall inside repos
//   ---
//
// Channel entries:
//   <platform>:<workspace>/<channel>  one channel of one Slack workspace or Discord server
//   <platform>:<channel>              that channel on any workspace of the platform
//   <channel>                         a bare channel id or name on every platform
// One gateway can serve several Slack workspaces and Discord servers, so a bare
// channel *name* ("dev") matches every #dev it serves. Use qualified entries (or
// platform ids, which are unique) for anything that controls access.
//
// Repository patterns: "owner/name", case-insensitive, where "*" matches any
// run of characters inside one segment (never "/"). matchRepoPattern() is the
// reference matcher, so deployments do not each write their own.
//
// Failing closed: loadWorkspaceScopes() returns unreadable manifests as errors,
// and resolveWorkspaceForChannel() answers "unknown" (not "unscoped") when a
// channel matches nothing while some manifest could not be read — that manifest
// may be the one binding the channel. Callers that enforce access must deny on
// "unknown" and "conflict".
//
// This module only reads and resolves the metadata. What a deployment enforces
// with it (tool filtering, repository ACLs, local clones) stays with the
// deployment.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const PLATFORM_RE = /^[a-z][a-z0-9_-]*$/;
const KNOWN_PLATFORMS = new Set(["slack", "discord"]);

function normalize(value) {
  return String(value || "").trim().toLowerCase().replace(/^#/, "");
}

// "owner/name" against a pattern; "*" never crosses "/".
export function matchRepoPattern(pattern, repo) {
  const p = normalize(pattern);
  const r = normalize(repo);
  if (!p || !r || p.split("/").length !== 2 || r.split("/").length !== 2) return false;
  const regex = new RegExp(`^${p.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")}$`);
  return regex.test(r);
}

// "slack:team/channel" → { platform, workspace, channel }; bare → { channel }.
export function parseChannelEntry(entry) {
  const raw = String(entry || "").trim();
  const colon = raw.indexOf(":");
  if (colon > 0 && PLATFORM_RE.test(raw.slice(0, colon).toLowerCase())) {
    const platform = raw.slice(0, colon).toLowerCase();
    const rest = raw.slice(colon + 1);
    const slash = rest.lastIndexOf("/");
    if (slash > 0) return { platform, workspace: normalize(rest.slice(0, slash)), channel: normalize(rest.slice(slash + 1)) };
    return { platform, channel: normalize(rest) };
  }
  return { channel: normalize(raw) };
}

export function channelEntryMatches(entry, { platform, workspace, channelId, channelName } = {}) {
  const parsed = typeof entry === "string" ? parseChannelEntry(entry) : entry;
  if (!parsed.channel) return false;
  if (parsed.platform && parsed.platform !== normalize(platform)) return false;
  if (parsed.workspace && parsed.workspace !== normalize(workspace)) return false;
  const id = normalize(channelId);
  const name = normalize(channelName);
  return (Boolean(id) && parsed.channel === id) || (Boolean(name) && parsed.channel === name);
}

function stringList(value, field, slug) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new Error(`${slug}: scope.${field} must be a list of strings`);
  }
  return value.map((item) => item.trim());
}

/**
 * @typedef {{ slug: string, name: string, channels: string[], repos: string[], clone_repos?: string[] }} WorkspaceScopeEntry
 */

// The normalized scope of one manifest's frontmatter, or null when it has none.
// Throws with a slug-qualified message when the scope is malformed. This is the
// single validation used by both the gateway and the web API.
/**
 * @param {string} slug
 * @param {Record<string, unknown>} [frontmatter]
 * @returns {WorkspaceScopeEntry | null}
 */
export function manifestScope(slug, frontmatter = {}) {
  const scope = frontmatter?.scope;
  if (scope === undefined || scope === null) return null;
  if (typeof scope !== "object" || Array.isArray(scope)) throw new Error(`${slug}: scope must be a mapping`);
  /** @type {WorkspaceScopeEntry} */
  const out = {
    slug,
    name: String(frontmatter.name || slug),
    channels: stringList(scope.channels, "channels", slug),
    repos: stringList(scope.repos, "repos", slug),
  };
  for (const entry of out.channels) {
    const parsed = parseChannelEntry(entry);
    if (!parsed.channel) throw new Error(`${slug}: scope.channels has an empty channel in "${entry}"`);
    if (parsed.platform && !KNOWN_PLATFORMS.has(parsed.platform)) throw new Error(`${slug}: scope.channels entry "${entry}" names unknown platform "${parsed.platform}"`);
  }
  for (const pattern of out.repos) {
    if (normalize(pattern).split("/").length !== 2) throw new Error(`${slug}: scope.repos entry "${pattern}" is not owner/name`);
  }
  if (scope.clone_repos !== undefined) {
    out.clone_repos = stringList(scope.clone_repos, "clone_repos", slug);
    const outside = out.clone_repos.filter((repo) => !out.repos.some((pattern) => matchRepoPattern(pattern, repo)));
    if (outside.length) throw new Error(`${slug}: scope.clone_repos outside scope.repos: ${outside.join(", ")}`);
  }
  return out;
}

// Frontmatter of a manifest file. BOM and CRLF are normalized; a file that opens
// a frontmatter block without closing it is an error, not an unscoped manifest.
export function readManifestFrontmatter(slug, content) {
  const text = String(content || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (!text.startsWith("---")) return null;
  const match = text.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!match) throw new Error(`${slug}: frontmatter is not closed with ---`);
  const frontmatter = yaml.load(match[1]) || {};
  if (typeof frontmatter !== "object" || Array.isArray(frontmatter)) throw new Error(`${slug}: frontmatter is not a mapping`);
  return frontmatter;
}

// The template directories the web app reads, in the order a gateway should
// pass them to loadWorkspaceScopes(): DATA_DIR/workspaces/templates first, then
// plugins/<plugin>/workspaces for every plugin in config/plugins.json (falling
// back to plugins.example.json), the same sources as manifestSources() in
// lib/workspaces.ts.
export function workspaceTemplateDirs({ dataDir, root }) {
  const dirs = [];
  if (dataDir) dirs.push(join(dataDir, "workspaces", "templates"));
  if (!root) return dirs;
  let plugins = [];
  for (const file of ["plugins.json", "plugins.example.json"]) {
    const path = join(root, "config", file);
    if (!existsSync(path)) continue;
    try {
      const data = JSON.parse(readFileSync(path, "utf8"));
      if (Array.isArray(data)) plugins = data.filter((name) => typeof name === "string" && name.trim());
    } catch {
      // Invalid plugin config: same tolerance as the web app.
    }
    break;
  }
  for (const plugin of [...plugins].sort()) dirs.push(join(root, "plugins", plugin, "workspaces"));
  return dirs;
}

// Every scoped manifest across template directories, in priority order: pass
// the data templates directory first and plugin template directories after it,
// so a data manifest overrides a plugin one with the same slug (the same rule
// the web app's loadTemplate() applies). Unreadable manifests are returned as
// errors, never silently treated as unscoped.
export function loadWorkspaceScopes(dirs) {
  const list = (Array.isArray(dirs) ? dirs : [dirs]).filter(Boolean);
  const scopes = [];
  const errors = [];
  const seen = new Set();
  for (const dir of list) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter((name) => name.endsWith(".md")).sort()) {
      const slug = file.slice(0, -3);
      if (!SLUG_RE.test(slug) || seen.has(slug)) continue;
      seen.add(slug);
      try {
        const frontmatter = readManifestFrontmatter(slug, readFileSync(join(dir, file), "utf8"));
        const scope = frontmatter ? manifestScope(slug, frontmatter) : null;
        if (scope) scopes.push(scope);
      } catch (error) {
        errors.push(error.message.startsWith(`${slug}:`) ? error.message : `${slug}: ${error.message}`);
      }
    }
  }
  return { scopes, errors };
}

// Resolve the workspace of a channel.
//   { status: "scoped", scope }       exactly one manifest binds the channel
//   { status: "conflict", slugs }     more than one does: deny
//   { status: "unknown", errors }     no match, but some manifest is unreadable: deny
//   { status: "unscoped" }            no manifest binds the channel
// `loaded` is the result of loadWorkspaceScopes() (or a plain scopes array).
export function resolveWorkspaceForChannel(loaded, context = {}) {
  const scopes = Array.isArray(loaded) ? loaded : loaded?.scopes || [];
  const errors = Array.isArray(loaded) ? [] : loaded?.errors || [];
  const matches = scopes.filter((scope) => scope.channels.some((entry) => channelEntryMatches(entry, context)));
  if (matches.length > 1) return { status: "conflict", slugs: matches.map((scope) => scope.slug).sort() };
  if (matches.length === 1) return { status: "scoped", scope: matches[0] };
  if (errors.length) return { status: "unknown", errors };
  return { status: "unscoped" };
}
