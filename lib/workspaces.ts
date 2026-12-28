/**
 * Workspaces — disk-backed session environments.
 *
 * Two kinds:
 *   linked  — an existing absolute directory on the box, used in place
 *   managed — built from a manifest template into WORKSPACES_DIR/builds/<id>/
 *
 * Manifests live at DATA_DIR/workspaces/templates/<slug>.md (YAML frontmatter
 * + markdown body), compatible with workspace runner templates:
 *   name, description, base_repo, refs[{src,dst,why}], code_lookup[{path,why}],
 *   tools[{name,example,why}], default_agent{slug}, posture, hidden,
 *   scope{channels, repos, clone_repos} — gateway channels bound to this
 *   workspace and the repository scope of work there (resolved by
 *   plugins/gateway/src/runtime/workspace-scope.js)
 *
 * Virtual workspaces have no row and no disk — threads.workspace_id IS NULL.
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  statSync,
  realpathSync,
  rmSync,
  readSync,
  closeSync,
} from "node:fs";
import { join, resolve, dirname, basename, relative, sep, isAbsolute } from "node:path";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import yaml from "js-yaml";
import { appConfig } from "@/config/app";
import { getDb } from "@/lib/db";
import { openRegularInside, readRegularInside } from "@/lib/publish-dir";
import {
  backfillWorkspaceFileVersions,
  deleteWorkspaceFileVersions,
  getWorkspaceFileVersion,
  listWorkspaceFileVersions,
  recordWorkspaceFileVersion,
  versionableTextFromBuffer,
  type WorkspaceFileVersion,
  type WorkspaceFileVersionMeta,
} from "@/lib/workspace-file-versions";
import { manifestScope } from "@/plugins/gateway/src/runtime/workspace-scope.js";
import { assertWorkspaceLocal, workspaceLocalDiskBlock } from "@/lib/workspace-locality";
import { LIMITED_CHAT_WORKSPACE } from "@/lib/sessions/workspace-config";

export type WorkspaceKind = "linked" | "managed";
export type WorkspaceStatus = "building" | "ready" | "error" | "archived";

export type DbWorkspace = {
  id: string;
  name: string;
  kind: WorkspaceKind;
  root_path: string;
  manifest_id: string | null;
  agent_id: string | null;
  status: WorkspaceStatus;
  meta: string;
  created_by: number | null;
  created_at: string;
  last_used_at: string | null;
};

export type WorkspaceManifest = {
  slug: string;
  source: WorkspaceManifestSource;
  frontmatter: {
    name?: string;
    description?: string;
    base_repo?: string | null;
    refs?: Array<{ src: string; dst?: string; why?: string; kind?: "skill" | "reference" }>;
    code_lookup?: Array<{ path: string; why?: string }>;
    tools?: Array<{ name: string; example?: string; why?: string }>;
    plugins?: Record<string, WorkspacePluginPolicy | boolean | null>;
    skills?: WorkspaceAllowDeny | string[];
    context?: WorkspaceAllowDeny | string[];
    default_agent?: { slug?: string } | string;
    posture?: string;
    scope?: WorkspaceScope;
    /** Left out of template listings (still loads by slug for existing instances and jobs). */
    hidden?: boolean;
  };
  body: string;
};

export type WorkspaceScope = {
  channels?: string[];
  repos?: string[];
  clone_repos?: string[];
};

export type WorkspaceScopeSummary = {
  channels: string[];
  repos: string[];
  clone_repos?: string[];
  /** Set when the manifest's scope is malformed; the gateway rejects the same manifest. */
  scopeError?: string;
};

export type WorkspaceManifestSource = {
  type: "data" | "plugin";
  path: string;
  plugin?: string;
};

export type WorkspaceAllowDeny = {
  allow?: string[];
  deny?: string[];
};

export type WorkspacePluginPolicy = {
  enabled?: boolean;
  tools?: string[];
  skills?: string[];
  context?: string[];
};

export type WorkspacePolicy = {
  plugins?: Record<string, WorkspacePluginPolicy>;
  tools?: WorkspaceAllowDeny;
  skills?: WorkspaceAllowDeny;
  context?: WorkspaceAllowDeny;
};

export type WorkspacePolicySummary = {
  plugins: string[];
  disabledPlugins: string[];
  tools: WorkspaceAllowDeny;
  skills: WorkspaceAllowDeny;
  context: WorkspaceAllowDeny;
};

export type WorkspacePolicyContext = {
  workspace?: DbWorkspace | null;
  workspacePolicy?: WorkspacePolicy | null;
  activeAgentSlug?: string | null;
  threadId?: string | null;
  user?: { userId?: number; email: string; role: string; capabilities?: string[] } | null;
  voiceId?: string | null;
};

export type WorkspaceSource = {
  id: string;
  kind: "virtual" | "manifest" | "linked";
  name: string;
  description: string;
  manifest_id: string | null;
  workspace_id: string | null;
  root_path: string | null;
  status?: WorkspaceStatus;
  source?: WorkspaceManifestSource;
  policy?: WorkspacePolicySummary;
  scope?: WorkspaceScopeSummary | null;
  /** Bound agent (linked workspaces); null takes any agent. */
  agent_id?: string | null;
  /** The workspace's harness config (`meta.sessions`), when it has one. */
  sessions?: unknown;
  activeInstanceCount: number;
  activeThreadCount: number;
  /** Threads (all users) in this workspace over the last 90 days; drives chooser order. */
  usageCount: number;
  /** Threads (all users) in this workspace ever; breaks usageCount ties. */
  usageTotal: number;
};

export type WorkspaceUsage = { usageCount: number; usageTotal: number };

const USAGE_WINDOW_DAYS = 90;

function createId(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < 12; i++) out += alphabet[randomInt(alphabet.length)];
  return out;
}

// ─── Paths ───

export function workspacesRoot(): string {
  return join(appConfig.paths.dataDir, "workspaces");
}
export function templatesDir(): string {
  return join(workspacesRoot(), "templates");
}
export function buildsDir(): string {
  return join(workspacesRoot(), "builds");
}

// ─── Manifest templates ───

function readConfiguredPlugins(): string[] {
  const paths = [
    join(/*turbopackIgnore: true*/ process.cwd(), "config", "plugins.json"),
    join(/*turbopackIgnore: true*/ process.cwd(), "config", "plugins.example.json"),
  ];
  for (const path of paths) {
    if (!existsSync(path)) continue;
    try {
      const data = JSON.parse(readFileSync(path, "utf-8")) as unknown;
      if (Array.isArray(data)) {
        return data.filter((name): name is string => typeof name === "string" && name.trim().length > 0);
      }
    } catch {
      // Invalid plugin config should not break workspace template discovery.
    }
  }
  return [];
}

function pluginTemplatesDir(plugin: string): string {
  return join(/*turbopackIgnore: true*/ process.cwd(), "plugins", plugin, "workspaces");
}

// Same precedence as loadTemplate: data dir first, then plugins alphabetically.
function manifestSources(): WorkspaceManifestSource[] {
  const sources: WorkspaceManifestSource[] = [];
  const dir = templatesDir();
  if (existsSync(dir)) {
    for (const file of readdirSync(dir).sort()) {
      if (!file.endsWith(".md")) continue;
      sources.push({ type: "data", path: join(dir, file) });
    }
  }
  for (const plugin of readConfiguredPlugins().sort()) {
    const pluginDir = pluginTemplatesDir(plugin);
    if (!existsSync(pluginDir)) continue;
    for (const file of readdirSync(pluginDir).sort()) {
      if (!file.endsWith(".md")) continue;
      sources.push({ type: "plugin", plugin, path: join(pluginDir, file) });
    }
  }
  return sources;
}

function slugFromManifestSource(source: WorkspaceManifestSource): string {
  return basename(source.path, ".md");
}

function loadTemplateSource(source: WorkspaceManifestSource): WorkspaceManifest | null {
  const slug = slugFromManifestSource(source);
  try {
    const content = readFileSync(source.path, "utf-8");
    const m = content.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
    if (!m) return { slug, source, frontmatter: {}, body: content.trim() };
    const frontmatter = (yaml.load(m[1]) || {}) as WorkspaceManifest["frontmatter"];
    return { slug, source, frontmatter, body: (m[2] || "").trim() };
  } catch {
    return null;
  }
}

export function listTemplates(): WorkspaceManifest[] {
  const bySlug = new Map<string, WorkspaceManifest>();
  for (const source of manifestSources()) {
    const m = loadTemplateSource(source);
    if (m && !bySlug.has(m.slug)) bySlug.set(m.slug, m);
  }
  // A hidden data template also hides the plugin template it overrides.
  return Array.from(bySlug.values())
    .filter((m) => m.frontmatter.hidden !== true)
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

export function loadTemplate(slug: string): WorkspaceManifest | null {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) return null;
  const dataSource: WorkspaceManifestSource = { type: "data", path: join(templatesDir(), `${slug}.md`) };
  if (existsSync(dataSource.path)) return loadTemplateSource(dataSource);
  for (const plugin of readConfiguredPlugins().sort()) {
    const source: WorkspaceManifestSource = {
      type: "plugin",
      plugin,
      path: join(pluginTemplatesDir(plugin), `${slug}.md`),
    };
    if (existsSync(source.path)) return loadTemplateSource(source);
  }
  return null;
}

export function readTemplateContent(slug: string): { content: string; source: WorkspaceManifestSource } | null {
  const manifest = loadTemplate(slug);
  if (!manifest) return null;
  return {
    content: readFileSync(manifest.source.path, "utf-8"),
    source: manifest.source,
  };
}

export function saveTemplate(slug: string, content: string): void {
  const dir = templatesDir();
  mkdirSync(dir, { recursive: true });
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error(`Invalid template slug: ${slug}`);
  writeFileSync(join(dir, `${slug}.md`), content, "utf-8");
}

/**
 * Manifest scope for display, validated by the same code the gateway uses
 * (plugins/gateway/src/runtime/workspace-scope.js). Null when the manifest has
 * no scope; a malformed scope is returned with scopeError so the editor shows
 * the problem instead of "no scope".
 */
export function manifestScopeSummary(manifest: WorkspaceManifest): WorkspaceScopeSummary | null {
  if (manifest.frontmatter.scope === undefined || manifest.frontmatter.scope === null) return null;
  try {
    const scope = manifestScope(manifest.slug, manifest.frontmatter as Record<string, unknown>);
    if (!scope) return null;
    const summary: WorkspaceScopeSummary = { channels: scope.channels, repos: scope.repos };
    if (scope.clone_repos) summary.clone_repos = scope.clone_repos;
    return summary;
  } catch (err) {
    return { channels: [], repos: [], scopeError: err instanceof Error ? err.message : String(err) };
  }
}

export function manifestAgentSlug(manifest: WorkspaceManifest): string | null {
  const da = manifest.frontmatter.default_agent;
  if (!da) return null;
  if (typeof da === "string") return da;
  return da.slug || null;
}

/** `meta.sessions` (harness config) or null. */
export function workspaceSessionsMeta(ws: Pick<DbWorkspace, "meta">): unknown {
  try { return (JSON.parse(ws.meta || "{}") as { sessions?: unknown }).sessions ?? null; } catch { return null; }
}

/** Replace (or clear, with null) the workspace's harness config, keeping the rest of meta. */
export function setWorkspaceSessionsMeta(id: string, sessions: unknown | null): DbWorkspace | null {
  const ws = getWorkspace(id);
  if (!ws) return null;
  let meta: Record<string, unknown> = {};
  try { meta = JSON.parse(ws.meta || "{}"); } catch { /* corrupt meta: start over */ }
  if (sessions == null) delete meta.sessions; else meta.sessions = sessions;
  return updateWorkspace(id, { meta: JSON.stringify(meta) });
}

/** One New-button default per install: turning it on for `keepId` turns it off everywhere else. */
export function clearOtherNewChatDefaults(keepId: string): void {
  for (const ws of listWorkspaces({ includeArchived: true })) {
    if (ws.id === keepId) continue;
    const sessions = workspaceSessionsMeta(ws) as { newChatDefault?: unknown } | null;
    if (!sessions || typeof sessions !== "object" || sessions.newChatDefault !== true) continue;
    const { newChatDefault: _drop, ...rest } = sessions;
    void _drop;
    setWorkspaceSessionsMeta(ws.id, rest);
  }
}

/** Set (or, with null, remove) the workspace's project roots (`meta.projectFolders`, see lib/project-folders). */
export function setWorkspaceProjectFolders(id: string, folders: string[] | null): DbWorkspace | null {
  const ws = getWorkspace(id);
  if (!ws) return null;
  let meta: Record<string, unknown> = {};
  try { meta = JSON.parse(ws.meta || "{}"); } catch { /* corrupt meta: start over */ }
  if (folders === null) delete meta.projectFolders; else meta.projectFolders = folders;
  return updateWorkspace(id, { meta: JSON.stringify(meta) });
}

// ─── CRUD ───

export function listWorkspaces(opts: { includeArchived?: boolean } = {}): DbWorkspace[] {
  const where = opts.includeArchived ? "" : "WHERE status != 'archived'";
  return getDb()
    .prepare(`SELECT * FROM workspaces ${where} ORDER BY last_used_at DESC, created_at DESC`)
    .all() as DbWorkspace[];
}

function recentThreadCountForWorkspaceIds(workspaceIds: string[]): number {
  if (!workspaceIds.length) return 0;
  const since = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const placeholders = workspaceIds.map(() => "?").join(",");
  const row = getDb()
    .prepare(`SELECT COUNT(*) AS count FROM threads WHERE workspace_id IN (${placeholders}) AND updated_at >= ?`)
    .get(...workspaceIds, since) as { count: number } | undefined;
  return Number(row?.count || 0);
}

/** Thread counts per workspace id across all users; the "" key is the virtual Limited Chat. */
export function workspaceUsageCounts(): Map<string, WorkspaceUsage> {
  const since = new Date(Date.now() - USAGE_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const rows = getDb()
    .prepare(
      `SELECT COALESCE(workspace_id, '') AS workspace_id,
              SUM(CASE WHEN updated_at >= ? THEN 1 ELSE 0 END) AS recent,
              COUNT(*) AS total
       FROM threads GROUP BY COALESCE(workspace_id, '')`,
    )
    .all(since) as Array<{ workspace_id: string; recent: number; total: number }>;
  return new Map(rows.map((row) => [row.workspace_id, { usageCount: Number(row.recent || 0), usageTotal: Number(row.total || 0) }]));
}

function sumUsage(usage: Map<string, WorkspaceUsage>, workspaceIds: string[]): WorkspaceUsage {
  return workspaceIds.reduce(
    (acc, id) => {
      const u = usage.get(id);
      return u ? { usageCount: acc.usageCount + u.usageCount, usageTotal: acc.usageTotal + u.usageTotal } : acc;
    },
    { usageCount: 0, usageTotal: 0 },
  );
}

export function listWorkspaceSources(
  opts: { includeArchived?: boolean; usage?: Map<string, WorkspaceUsage>; recentCounts?: Map<string, number> } = {},
): WorkspaceSource[] {
  const workspaces = listWorkspaces(opts);
  const allWorkspaces = opts.includeArchived ? workspaces : listWorkspaces({ includeArchived: true });
  const usage = opts.usage ?? workspaceUsageCounts();
  const recentCount = (ids: string[]) => opts.recentCounts
    ? ids.reduce((sum, id) => sum + (opts.recentCounts!.get(id) ?? 0), 0)
    : recentThreadCountForWorkspaceIds(ids);
  const sources: WorkspaceSource[] = [
    {
      ...LIMITED_CHAT_WORKSPACE,
      manifest_id: null,
      root_path: null,
      activeInstanceCount: 0,
      activeThreadCount: 0,
      ...sumUsage(usage, [""]),
    },
  ];

  for (const manifest of listTemplates()) {
    const instanceIds = workspaces
      .filter((workspace) => workspace.kind === "managed" && workspace.manifest_id === manifest.slug)
      .map((workspace) => workspace.id);
    sources.push({
      id: `manifest:${manifest.slug}`,
      kind: "manifest",
      name: manifest.frontmatter.name || manifest.slug,
      description: manifest.frontmatter.description || "Build a fresh workspace from this manifest.",
      manifest_id: manifest.slug,
      workspace_id: null,
      root_path: null,
      source: manifest.source,
      policy: summarizeWorkspacePolicy(resolveWorkspacePolicyFromManifest(manifest)),
      scope: manifestScopeSummary(manifest),
      activeInstanceCount: instanceIds.length,
      activeThreadCount: recentCount(instanceIds),
      // Archived instances count too: managed sessions are short-lived by design.
      ...sumUsage(usage, allWorkspaces
        .filter((workspace) => workspace.kind === "managed" && workspace.manifest_id === manifest.slug)
        .map((workspace) => workspace.id)),
    });
  }

  for (const workspace of allWorkspaces.filter((candidate) => candidate.kind === "linked")) {
    const visible = workspaces.some((candidate) => candidate.id === workspace.id);
    sources.push({
      id: `linked:${workspace.id}`,
      kind: "linked",
      name: workspace.name,
      description: workspace.root_path,
      manifest_id: null,
      workspace_id: workspace.id,
      root_path: workspace.root_path,
      status: workspace.status,
      policy: summarizeWorkspacePolicy(resolveWorkspacePolicy(workspace)),
      agent_id: workspace.agent_id,
      sessions: workspaceSessionsMeta(workspace),
      activeInstanceCount: visible ? 1 : 0,
      activeThreadCount: recentCount([workspace.id]),
      ...sumUsage(usage, [workspace.id]),
    });
  }

  return sources.sort((a, b) => b.usageCount - a.usageCount || b.usageTotal - a.usageTotal || a.name.localeCompare(b.name));
}

export function getWorkspace(id: string): DbWorkspace | null {
  return (
    (getDb().prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as DbWorkspace | undefined) ||
    null
  );
}

export function touchWorkspace(id: string): void {
  getDb()
    .prepare("UPDATE workspaces SET last_used_at = ? WHERE id = ?")
    .run(new Date().toISOString(), id);
}

export function updateWorkspace(
  id: string,
  data: Partial<{ name: string; agentId: string | null; status: WorkspaceStatus; meta: string }>,
): DbWorkspace | null {
  const sets: string[] = [];
  const vals: unknown[] = [];
  if (data.name !== undefined) { sets.push("name = ?"); vals.push(data.name); }
  if (data.agentId !== undefined) { sets.push("agent_id = ?"); vals.push(data.agentId); }
  if (data.status !== undefined) { sets.push("status = ?"); vals.push(data.status); }
  if (data.meta !== undefined) { sets.push("meta = ?"); vals.push(data.meta); }
  if (!sets.length) return getWorkspace(id);
  vals.push(id);
  getDb().prepare(`UPDATE workspaces SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
  return getWorkspace(id);
}

export function createLinkedWorkspace(data: {
  name: string;
  rootPath: string;
  agentId?: string | null;
  createdBy?: number | null;
  /** Initial meta (e.g. `sessions`). */
  meta?: Record<string, unknown> | null;
  /**
   * The remote herdr server whose machine has the folder: stored as given, not checked
   * here, and marked (`meta.remote`) so the folder is never used on this machine.
   */
  remoteServer?: string | null;
}): DbWorkspace {
  if (!isAbsolute(data.rootPath)) throw new Error("Linked workspace path must be absolute");
  let real: string;
  const meta = { ...(data.meta ?? {}), ...(data.remoteServer ? { remote: data.remoteServer } : {}) };
  if (data.remoteServer) {
    real = resolve(data.rootPath);
  } else {
    try {
      real = realpathSync(data.rootPath);
    } catch {
      throw new Error(`Path does not exist: ${data.rootPath}`);
    }
    if (!statSync(real).isDirectory()) throw new Error(`Not a directory: ${data.rootPath}`);
  }

  const id = createId();
  getDb()
    .prepare(
      `INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by)
       VALUES (?, ?, 'linked', ?, ?, 'ready', ?, ?)`,
    )
    .run(id, data.name, real, data.agentId ?? null, JSON.stringify(meta), data.createdBy ?? null);
  return getWorkspace(id)!;
}

export function createManagedWorkspace(data: {
  name: string;
  manifestId: string;
  agentId?: string | null;
  createdBy?: number | null;
}): DbWorkspace {
  const manifest = loadTemplate(data.manifestId);
  if (!manifest) throw new Error(`Manifest not found: ${data.manifestId}`);

  const id = createId();
  const rootPath = join(buildsDir(), id);
  const agentId = data.agentId ?? manifestAgentSlug(manifest);
  getDb()
    .prepare(
      `INSERT INTO workspaces (id, name, kind, root_path, manifest_id, agent_id, status, meta, created_by)
       VALUES (?, ?, 'managed', ?, ?, ?, 'building', '{}', ?)`,
    )
    .run(id, data.name, rootPath, data.manifestId, agentId, data.createdBy ?? null);

  try {
    const meta = buildManagedWorkspace(id, rootPath, manifest);
    updateWorkspace(id, { status: "ready", meta: JSON.stringify(meta) });
  } catch (err) {
    updateWorkspace(id, {
      status: "error",
      meta: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
    });
  }
  return getWorkspace(id)!;
}

/**
 * A managed workspace with no manifest: an empty build dir with artifacts/.
 * Used by background jobs that need a project directory but no template.
 */
export function createBlankManagedWorkspace(data: {
  name: string;
  agentId?: string | null;
  createdBy?: number | null;
}): DbWorkspace {
  const id = createId();
  const rootPath = join(buildsDir(), id);
  mkdirSync(join(rootPath, "artifacts"), { recursive: true });
  const meta = { blank: true, built_at: new Date().toISOString() };
  writeFileSync(join(rootPath, "meta.json"), JSON.stringify({ workspace_id: id, ...meta }, null, 2));
  getDb()
    .prepare(
      `INSERT INTO workspaces (id, name, kind, root_path, manifest_id, agent_id, status, meta, created_by)
       VALUES (?, ?, 'managed', ?, NULL, ?, 'ready', ?, ?)`,
    )
    .run(id, data.name, rootPath, data.agentId ?? null, JSON.stringify(meta), data.createdBy ?? null);
  return getWorkspace(id)!;
}

export function rebuildWorkspace(id: string): DbWorkspace | null {
  const ws = getWorkspace(id);
  if (!ws || ws.kind !== "managed" || !ws.manifest_id) return ws;
  const manifest = loadTemplate(ws.manifest_id);
  if (!manifest) throw new Error(`Manifest not found: ${ws.manifest_id}`);
  updateWorkspace(id, { status: "building" });
  try {
    rmSync(ws.root_path, { recursive: true, force: true });
    const meta = buildManagedWorkspace(id, ws.root_path, manifest);
    updateWorkspace(id, { status: "ready", meta: JSON.stringify(meta) });
  } catch (err) {
    updateWorkspace(id, {
      status: "error",
      meta: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
    });
  }
  return getWorkspace(id);
}

/** Archive: delete the build dir (managed only), keep the row. Rebuildable from manifest. */
export function archiveWorkspace(id: string): DbWorkspace | null {
  const ws = getWorkspace(id);
  if (!ws) return null;
  if (ws.kind === "managed" && ws.root_path.startsWith(buildsDir() + sep)) {
    rmSync(ws.root_path, { recursive: true, force: true });
  }
  return updateWorkspace(id, { status: "archived" });
}

/** Delete the row entirely. Managed build dirs are removed; linked dirs are never touched. */
export function deleteWorkspace(id: string): void {
  const ws = getWorkspace(id);
  if (!ws) return;
  if (ws.kind === "managed" && ws.root_path.startsWith(buildsDir() + sep)) {
    rmSync(ws.root_path, { recursive: true, force: true });
  }
  getDb().prepare("UPDATE threads SET workspace_id = NULL WHERE workspace_id = ?").run(id);
  deleteWorkspaceFileVersions(getDb(), id);
  getDb().prepare("DELETE FROM workspaces WHERE id = ?").run(id);
}

// ─── Capability materialization ───
// Every skill granted by the workspace policy becomes a real file in
// skills/<id>.md so the folder shows exactly what the agent gets. Resolution
// is fs-by-convention (no imports from lib/skills or lib/tools — both import
// this module).

const SKILL_ID_RE = /^[a-z0-9][a-z0-9-]*$/i;

function bundledSkillDir(id: string): string {
  return join(/*turbopackIgnore: true*/ process.cwd(), "content", "skills", id);
}

/** Plugin skills come flat (skills/<id>.md) or directory-form (skills/<id>/SKILL.md). */
function pluginSkillPaths(plugin: string, id: string): string[] {
  const base = join(/*turbopackIgnore: true*/ process.cwd(), "plugins", plugin, "skills");
  return [join(base, `${id}.md`), join(base, id, "SKILL.md")];
}

function splitFrontmatter(content: string): { fm: Record<string, unknown>; body: string } {
  const m = content.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return { fm: {}, body: content };
  try {
    return { fm: (yaml.load(m[1]) || {}) as Record<string, unknown>, body: m[2] || "" };
  } catch {
    return { fm: {}, body: m[2] || "" };
  }
}

type MaterializedSkill = { id: string; name: string; description?: string; source: string };

function copySkillExtras(srcDir: string, dstDir: string, depth = 0): void {
  if (depth > 3) return;
  let entries;
  try {
    entries = readdirSync(srcDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith(".") || (depth === 0 && e.name === "SKILL.md")) continue;
    const src = join(srcDir, e.name);
    if (e.isDirectory()) {
      copySkillExtras(src, join(dstDir, e.name), depth + 1);
    } else {
      mkdirSync(dstDir, { recursive: true });
      copyFileSync(src, join(dstDir, e.name));
    }
  }
}

function materializeSkills(wsDir: string, policy: WorkspacePolicy | null): MaterializedSkill[] {
  // id → granting plugin (null = direct skills_policy grant)
  const granted = new Map<string, string | null>();
  for (const id of policy?.skills?.allow ?? []) if (!granted.has(id)) granted.set(id, null);
  for (const [plugin, pluginPolicy] of Object.entries(policy?.plugins ?? {})) {
    if (pluginPolicy?.enabled === false) continue;
    for (const id of pluginPolicy?.skills ?? []) if (!granted.has(id)) granted.set(id, plugin);
  }
  const deny = new Set(policy?.skills?.deny ?? []);
  const materialized: MaterializedSkill[] = [];
  const dstDir = join(wsDir, "skills");
  for (const [id, viaPlugin] of granted) {
    if (deny.has(id) || !SKILL_ID_RE.test(id)) continue;
    const candidates: Array<[string, string]> = [];
    if (viaPlugin) for (const p of pluginSkillPaths(viaPlugin, id)) candidates.push([p, `plugin:${viaPlugin}`]);
    candidates.push([join(bundledSkillDir(id), "SKILL.md"), "bundled"]);
    for (const plugin of readConfiguredPlugins()) {
      for (const p of pluginSkillPaths(plugin, id)) candidates.push([p, `plugin:${plugin}`]);
    }
    const found = candidates.find(([p]) => existsSync(p));
    if (!found) continue; // policy may reference runtime-only skills
    let raw: string;
    try {
      raw = readFileSync(found[0], "utf-8");
    } catch {
      continue;
    }
    const { fm, body } = splitFrontmatter(raw);
    const name = typeof fm.name === "string" && fm.name ? fm.name : id;
    const description = typeof fm.description === "string" && fm.description ? fm.description : undefined;
    const hash = createHash("sha256").update(body).digest("hex").slice(0, 12);
    const genFm = [
      "---",
      `id: ${id}`,
      `name: ${JSON.stringify(name)}`,
      ...(description ? [`description: ${JSON.stringify(description)}`] : []),
      `source: ${found[1]}`,
      `content_hash: ${hash}`,
      "materialized: true",
      "---",
      "",
    ].join("\n");
    mkdirSync(dstDir, { recursive: true });
    writeFileSync(join(dstDir, `${id}.md`), genFm + body.replace(/^\n+/, ""), "utf-8");
    if (basename(found[0]) === "SKILL.md") copySkillExtras(dirname(found[0]), join(dstDir, id));
    materialized.push({ id, name, description, source: found[1] });
  }
  return materialized;
}

function renderToolsMd(manifest: WorkspaceManifest, policy: WorkspacePolicy | null): string {
  const lines = ["# Workspace Tools", "", "Generated at build time from the workspace manifest.", ""];
  const shellTools = manifest.frontmatter.tools || [];
  lines.push("## Shell tools", "");
  if (!shellTools.length) lines.push("_None declared._", "");
  for (const t of shellTools) {
    lines.push(`### ${t.name}`);
    if (t.why) lines.push(`*${t.why}*`);
    lines.push("", "```bash", (t.example || "").trim(), "```", "");
  }
  lines.push("## Platform tools", "");
  const allow = policy?.tools?.allow ?? [];
  if (allow.length) {
    for (const name of allow) lines.push(`- \`${name}\``);
  } else {
    lines.push("Platform tools follow the agent's defaults.");
  }
  lines.push("");
  return lines.join("\n");
}

// ─── Build (port of services/shared/workspace/render.mjs materializeWorkspace) ───

function rsyncRepo(src: string, dst: string): void {
  if (!existsSync(src)) throw new Error(`base_repo source missing: ${src}`);
  const result = spawnSync(
    "rsync",
    [
      "-a",
      "--delete",
      "--exclude=.git",
      "--exclude=node_modules/",
      "--exclude=.next/",
      "--exclude=__pycache__/",
      `${src}/`,
      `${dst}/`,
    ],
    { stdio: "pipe", timeout: 120000 },
  );
  if (result.status !== 0) {
    throw new Error(`rsync failed (exit ${result.status}): ${result.stderr?.toString().slice(0, 500)}`);
  }
}

function copyRefs(
  wsDir: string,
  refs: WorkspaceManifest["frontmatter"]["refs"],
): Array<{ src: string; dst: string; why?: string; bucket: "skills" | "references" }> {
  if (!refs?.length) return [];
  const copied: Array<{ src: string; dst: string; why?: string; bucket: "skills" | "references" }> = [];
  for (const ref of refs) {
    if (!ref?.src || !existsSync(ref.src)) continue;
    // kind:"skill" lands in skills/; everything else in references/.
    const bucket = ref.kind === "skill" ? "skills" : "references";
    const bucketDir = join(wsDir, bucket);
    mkdirSync(bucketDir, { recursive: true });
    const dstName = ref.dst || basename(ref.src);
    copyFileSync(ref.src, join(bucketDir, dstName));
    copied.push({ src: ref.src, dst: dstName, why: ref.why, bucket });
  }
  return copied;
}

/** Directory name for a base_repo clone: the repo's own basename, not "repo". */
function repoDirName(baseRepo: string): string {
  return basename(baseRepo.replace(/\/+$/, "")) || "repo";
}

type BuildMeta = {
  manifest_id: string;
  manifest_source?: WorkspaceManifestSource;
  base_repo: string | null;
  repo_dir: string | null;
  refs_copied: string[];
  skills_copied: string[];
  skills_materialized: string[];
  code_lookup: string[];
  policy?: WorkspacePolicy;
  posture: string | null;
  built_at: string;
};

function buildManagedWorkspace(id: string, wsDir: string, manifest: WorkspaceManifest): BuildMeta {
  const fm = manifest.frontmatter;
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(join(wsDir, "context"), { recursive: true });
  mkdirSync(join(wsDir, "artifacts"), { recursive: true });

  let repoDir: string | null = null;
  if (fm.base_repo) {
    repoDir = join(wsDir, repoDirName(fm.base_repo));
    mkdirSync(repoDir, { recursive: true });
    rsyncRepo(fm.base_repo, repoDir);
  }

  const policy = resolveWorkspacePolicyFromManifest(manifest);
  // Materialize granted skills first so explicit manifest refs win collisions.
  const materialized = materializeSkills(wsDir, policy);
  const copiedRefs = copyRefs(wsDir, fm.refs);
  writeFileSync(join(wsDir, "TOOLS.md"), renderToolsMd(manifest, policy));

  const meta: BuildMeta = {
    manifest_id: manifest.slug,
    manifest_source: manifest.source,
    base_repo: fm.base_repo || null,
    repo_dir: repoDir,
    refs_copied: copiedRefs.filter((r) => r.bucket === "references").map((r) => r.dst),
    skills_copied: copiedRefs.filter((r) => r.bucket === "skills").map((r) => r.dst),
    skills_materialized: materialized.map((m) => m.id),
    code_lookup: (fm.code_lookup || []).map((c) => c.path),
    policy: policy || undefined,
    posture: fm.posture || null,
    built_at: new Date().toISOString(),
  };
  writeFileSync(join(wsDir, "meta.json"), JSON.stringify({ workspace_id: id, ...meta }, null, 2));
  writeFileSync(join(wsDir, "WORKSPACE.md"), renderWorkspaceMd(id, manifest, meta, copiedRefs, materialized));
  return meta;
}

function renderWorkspaceMd(
  id: string,
  manifest: WorkspaceManifest,
  meta: BuildMeta,
  copiedRefs: Array<{ dst: string; why?: string; bucket: "skills" | "references" }>,
  materialized: MaterializedSkill[] = [],
): string {
  const fm = manifest.frontmatter;
  const lines: string[] = [];
  lines.push(`# Workspace: ${fm.name || manifest.slug}`);
  lines.push("");
  lines.push(`Manifest: \`${manifest.slug}\` — ${fm.description || ""}`);
  lines.push("");
  lines.push("| Key | Value |");
  lines.push("|---|---|");
  lines.push(`| **Workspace id** | ${id} |`);
  lines.push(`| **Posture** | ${fm.posture || "default"} |`);
  lines.push(`| **Built** | ${meta.built_at} |`);
  lines.push("");
  lines.push("## Artifacts (in `artifacts/`)");
  lines.push("");
  lines.push(
    "Finished deliverables — lyrics, prompts, drafts, reports, anything the user asked for in full — " +
      "go in `artifacts/`. Scratch and working files can live elsewhere; the user watches `artifacts/` for output. " +
      "Copy/paste-bound content (prompts, lyrics, config) should be `.txt` with plain-text rendering.",
  );
  lines.push("");
  if (meta.repo_dir) {
    const repoName = basename(meta.repo_dir);
    lines.push("## Project Repo");
    lines.push("");
    lines.push(`\`${repoName}/\` is a clone of \`${meta.base_repo}\` (no .git). Project rules in its CLAUDE.md/AGENTS.md apply.`);
    lines.push("");
  }
  const skillRefs = copiedRefs.filter((r) => r.bucket === "skills");
  const otherRefs = copiedRefs.filter((r) => r.bucket === "references");
  // Refs + materialized skills in one table, deduped by filename (refs win).
  const skillRows: Array<{ file: string; why: string }> = skillRefs.map((r) => ({ file: r.dst, why: r.why || "" }));
  const seenSkillFiles = new Set(skillRows.map((r) => r.file));
  for (const m of materialized) {
    const file = `${m.id}.md`;
    if (seenSkillFiles.has(file)) continue;
    skillRows.push({ file, why: m.description || `granted by ${m.source}` });
  }
  if (skillRows.length) {
    lines.push("## Skills (in `skills/`)");
    lines.push("");
    lines.push("| File | Why |");
    lines.push("|---|---|");
    for (const r of skillRows) lines.push(`| \`skills/${r.file}\` | ${r.why} |`);
    lines.push("");
  }
  if (otherRefs.length) {
    lines.push("## References (in `references/`)");
    lines.push("");
    lines.push("| File | Why |");
    lines.push("|---|---|");
    for (const r of otherRefs) lines.push(`| \`references/${r.dst}\` | ${r.why || ""} |`);
    lines.push("");
  }
  if (fm.code_lookup?.length) {
    lines.push("## Code Lookup (outside workspace, read-only)");
    lines.push("");
    lines.push("| Path | Why |");
    lines.push("|---|---|");
    for (const c of fm.code_lookup) lines.push(`| \`${c.path}\` | ${c.why || ""} |`);
    lines.push("");
  }
  if (fm.tools?.length) {
    lines.push("## Tools (via shell)");
    lines.push("");
    for (const t of fm.tools) {
      lines.push(`### ${t.name}`);
      if (t.why) lines.push(`*${t.why}*`);
      lines.push("");
      lines.push("```bash");
      lines.push((t.example || "").trim());
      lines.push("```");
      lines.push("");
    }
  }
  if (manifest.body) {
    lines.push("---");
    lines.push("");
    lines.push(manifest.body);
    lines.push("");
  }
  return lines.join("\n");
}

// ─── File access (realpath-jailed to workspace root) ───

/**
 * Resolve a relative path inside the workspace root, refusing escapes.
 * For not-yet-existing targets (writes), the nearest existing ancestor is
 * realpath-checked instead so symlinked parents can't smuggle writes out.
 */
export function resolveWorkspacePath(ws: DbWorkspace, relPath: string): string {
  assertWorkspaceLocal(ws);
  const realRoot = realpathSync(ws.root_path);
  const target = resolve(realRoot, relPath.replace(/^\/+/, ""));

  let probe = target;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const realProbe = realpathSync(probe);
  const jailed =
    realProbe === realRoot || realProbe.startsWith(realRoot + sep);
  if (!jailed) throw new Error(`Path escapes workspace: ${relPath}`);
  return target;
}

const LIST_IGNORE = new Set([".git", "node_modules", ".next", "__pycache__"]);

export function listWorkspaceFiles(
  ws: DbWorkspace,
  relDir = "",
): Array<{ name: string; type: "directory" | "file"; size: number | null; mtime: number | null }> {
  const dir = resolveWorkspacePath(ws, relDir);
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter((e) => !LIST_IGNORE.has(e.name))
    .map((e) => {
      let size: number | null = null;
      let mtime: number | null = null;
      try {
        const st = statSync(join(dir, e.name));
        if (e.isFile()) size = st.size;
        mtime = st.mtimeMs;
      } catch { /* unreadable */ }
      return {
        name: e.name,
        type: (e.isDirectory() ? "directory" : "file") as "directory" | "file",
        size,
        mtime,
      };
    })
    .sort((a, b) => (a.type !== b.type ? (a.type === "directory" ? -1 : 1) : a.name.localeCompare(b.name)));
  return entries;
}

const ARTIFACTS_DIR = "artifacts";
const ARTIFACTS_MAX_DEPTH = 4;
const ARTIFACTS_MAX_FILES = 200;

/**
 * Flat recursive listing of the workspace's artifacts/ folder — the standard
 * home for finished deliverables. Paths are workspace-root-relative
 * ("artifacts/song-lyrics.txt"). Bounded walk so a runaway folder can't hang
 * the request.
 */
export function listWorkspaceArtifacts(
  ws: DbWorkspace,
): Array<{ path: string; name: string; size: number; mtime: number }> {
  const files: Array<{ path: string; name: string; size: number; mtime: number }> = [];
  const walk = (relDir: string, depth: number) => {
    if (depth > ARTIFACTS_MAX_DEPTH || files.length >= ARTIFACTS_MAX_FILES) return;
    for (const entry of listWorkspaceFiles(ws, relDir)) {
      if (files.length >= ARTIFACTS_MAX_FILES) return;
      const rel = `${relDir}/${entry.name}`;
      if (entry.type === "directory") walk(rel, depth + 1);
      else files.push({ path: rel, name: entry.name, size: entry.size ?? 0, mtime: entry.mtime ?? 0 });
    }
  };
  try {
    walk(ARTIFACTS_DIR, 1);
  } catch {
    return []; // no artifacts/ dir yet — older build or linked workspace
  }
  return files.sort((a, b) => b.mtime - a.mtime);
}

const MAX_FILE_BYTES = 1024 * 1024;

export function readWorkspaceFile(ws: DbWorkspace, relPath: string): { content: string; truncated: boolean } {
  const path = resolveWorkspacePath(ws, relPath);
  const st = statSync(path);
  if (!st.isFile()) throw new Error(`Not a file: ${relPath}`);
  // Jobs write into workspaces, so read through a no-follow descriptor (no symlink swap after the check).
  const { fd, size } = openRegularInside(ws.root_path, path, { followInside: true });
  try {
    const truncated = size > MAX_FILE_BYTES;
    const buf = Buffer.alloc(Math.min(size, MAX_FILE_BYTES));
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n <= 0) break;
      off += n;
    }
    return { content: buf.subarray(0, off).toString("utf-8"), truncated };
  } finally {
    closeSync(fd);
  }
}

const RAW_MAX_BYTES = 100 * 1024 * 1024;

export const RAW_CONTENT_TYPES: Record<string, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  flac: "audio/flac",
  mp4: "video/mp4",
  webm: "video/webm",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  zip: "application/zip",
};

/**
 * Stream a workspace file's raw bytes with a media content type — the
 * ?raw= mode shared by the workspace file APIs (audio players, downloads).
 */
export function workspaceRawFileResponse(ws: DbWorkspace, relPath: string, download: boolean): Response {
  const abs = resolveWorkspacePath(ws, relPath);
  const st = statSync(abs);
  if (!st.isFile()) return Response.json({ error: "Not a file" }, { status: 404 });
  if (st.size > RAW_MAX_BYTES) return Response.json({ error: "File too large" }, { status: 413 });
  const ext = relPath.split(".").pop()?.toLowerCase() || "";
  const name = basename(relPath);
  const bytes = readRegularInside(ws.root_path, abs, RAW_MAX_BYTES, { followInside: true });
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Content-Type": RAW_CONTENT_TYPES[ext] || "application/octet-stream",
      "Content-Length": String(bytes.length),
      "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${encodeURIComponent(name)}"`,
      "Cache-Control": "private, max-age=60",
      // Workspace files are user-writable: never let one (an SVG, say) run script in the app's origin.
      // PDF is left out, as in lib/attachment-headers.ts: browsers won't render a sandboxed PDF.
      ...(ext === "pdf" ? {} : { "Content-Security-Policy": "sandbox" }),
      "X-Content-Type-Options": "nosniff",
    },
  });
}

// ─── File version history (snapshots of app-mediated writes) ───

function versionKey(ws: DbWorkspace, absPath: string): string {
  return relative(realpathSync(ws.root_path), absPath).split(sep).join("/");
}

function readVersionableFile(absPath: string): string | null {
  try {
    const st = statSync(absPath);
    if (!st.isFile()) return null;
    return versionableTextFromBuffer(readFileSync(absPath));
  } catch {
    return null;
  }
}

/** Snapshot the file's current disk content if it differs from its latest version (captures shell edits). */
function snapshotDiskContent(ws: DbWorkspace, absPath: string, threadId?: string | null): void {
  const db = getDb();
  backfillWorkspaceFileVersions(db, ws.id);
  const onDisk = readVersionableFile(absPath);
  if (onDisk !== null) {
    recordWorkspaceFileVersion(db, ws.id, versionKey(ws, absPath), onDisk, { source: "external", threadId });
  }
}

export function syncWorkspaceFileVersions(ws: DbWorkspace, relPath: string): void {
  try {
    snapshotDiskContent(ws, resolveWorkspacePath(ws, relPath));
  } catch (err) {
    console.warn(`[workspaces] version sync failed for ${relPath}: ${(err as Error).message}`);
  }
}

export function listWorkspaceFileVersionsFor(
  ws: DbWorkspace,
  relPath: string,
  opts: { withContent?: boolean } = {},
): WorkspaceFileVersion[] {
  syncWorkspaceFileVersions(ws, relPath);
  return listWorkspaceFileVersions(getDb(), ws.id, versionKey(ws, resolveWorkspacePath(ws, relPath)), opts);
}

export function getWorkspaceFileVersionFor(ws: DbWorkspace, relPath: string, id: number): WorkspaceFileVersion | null {
  return getWorkspaceFileVersion(getDb(), ws.id, versionKey(ws, resolveWorkspacePath(ws, relPath)), id);
}

export function writeWorkspaceFile(
  ws: DbWorkspace,
  relPath: string,
  content: string,
  version: WorkspaceFileVersionMeta = { source: "agent" },
): string {
  const path = resolveWorkspacePath(ws, relPath);
  try {
    snapshotDiskContent(ws, path, version.threadId);
  } catch (err) {
    console.warn(`[workspaces] pre-write snapshot failed for ${relPath}: ${(err as Error).message}`);
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf-8");
  try {
    recordWorkspaceFileVersion(getDb(), ws.id, versionKey(ws, path), content, version);
  } catch (err) {
    console.warn(`[workspaces] version record failed for ${relPath}: ${(err as Error).message}`);
  }
  return path;
}

/**
 * Probe whether the workspace root is writable from THIS process. Catches
 * both unix ownership and the systemd sandbox (ProtectSystem=strict makes
 * paths outside ReadWritePaths read-only regardless of file modes) — every
 * tool call and PTY shell is a child of this process, so the probe result
 * is representative for all of them.
 */
export function probeWorkspaceWritable(ws: DbWorkspace): boolean {
  if (workspaceLocalDiskBlock(ws)) return false;
  const probe = join(ws.root_path, `.ab-write-probe-${process.pid}-${Date.now().toString(36)}`);
  try {
    writeFileSync(probe, "");
    rmSync(probe, { force: true });
    return true;
  } catch {
    try { rmSync(probe, { force: true }); } catch { /* never created */ }
    return false;
  }
}

// ─── Session context block ───

/**
 * Build the system-prompt block for a disk-backed workspace session.
 * WORKSPACE.md (managed) or a generated header (linked), plus tool guidance.
 */
export function buildWorkspacePromptBlock(ws: DbWorkspace): string {
  const parts: string[] = [];
  parts.push(`## Session Workspace: ${ws.name}`);
  const block = workspaceLocalDiskBlock(ws);
  if (block) {
    parts.push(`${block.message}. File and shell tools can't reach it from this chat; say so instead of trying them.`);
    return parts.join("\n\n");
  }
  parts.push(
    `This chat is a session inside a ${ws.kind} workspace rooted at \`${ws.root_path}\`. ` +
      `Your file tools (readFile, listDirectory, writeFile) and runCommand operate inside this workspace — ` +
      `relative paths resolve against the workspace root, and reads/writes outside it are blocked ` +
      `(except declared code-lookup paths). The user sees the same files in their workspace browser. ` +
      `Finished deliverables go in \`artifacts/\` at the workspace root (create it if missing) unless ` +
      `the workspace instructions or the user say otherwise.`,
  );

  if (!probeWorkspaceWritable(ws)) {
    parts.push(
      `**⚠️ THIS WORKSPACE IS READ-ONLY from this process** (file ownership or the service ` +
        `sandbox blocks writes — sudo is also unavailable here by design). Do NOT attempt ` +
        `writeFile or mutating shell commands; they will fail. Read, search, and analyze freely. ` +
        `When a change is needed, give the user the exact commands to run on the host instead, ` +
        `and say plainly that this workspace needs host-level access.`,
    );
  }

  const wsMd = join(ws.root_path, "WORKSPACE.md");
  if (existsSync(wsMd)) {
    try {
      parts.push(readFileSync(wsMd, "utf-8"));
    } catch { /* unreadable — header above still stands */ }
  } else {
    try {
      const entries = listWorkspaceFiles(ws)
        .slice(0, 30)
        .map((e) => `- ${e.name}${e.type === "directory" ? "/" : ""}`)
        .join("\n");
      parts.push(`### Top-level contents\n${entries}`);
    } catch { /* listing failed — skip */ }
  }
  return parts.join("\n\n");
}

/** Extra read-only roots a workspace grants beyond its own directory. */
export function workspaceCodeLookupPaths(ws: DbWorkspace): string[] {
  try {
    const meta = JSON.parse(ws.meta || "{}") as { code_lookup?: string[] };
    return Array.isArray(meta.code_lookup) ? meta.code_lookup.filter((p) => typeof p === "string") : [];
  } catch {
    return [];
  }
}

// ─── Workspace policy ───

function normalizeList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  return list.length ? list : undefined;
}

function normalizeAllowDeny(value: unknown): WorkspaceAllowDeny | undefined {
  if (!value) return undefined;
  if (Array.isArray(value)) {
    return { allow: normalizeList(value) || [] };
  }
  if (typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const policy: WorkspaceAllowDeny = {};
  if (Array.isArray(raw.allow)) policy.allow = normalizeList(raw.allow) || [];
  if (Array.isArray(raw.deny)) policy.deny = normalizeList(raw.deny) || [];
  return Object.keys(policy).length ? policy : undefined;
}

function normalizePluginPolicy(value: WorkspacePluginPolicy | boolean | null | undefined): WorkspacePluginPolicy | null {
  if (value === false || value === null) return { enabled: false };
  if (value === true || value === undefined) return {};
  if (typeof value !== "object") return null;
  const policy: WorkspacePluginPolicy = {};
  if (typeof value.enabled === "boolean") policy.enabled = value.enabled;
  const tools = normalizeList(value.tools);
  const skills = normalizeList(value.skills);
  const context = normalizeList(value.context);
  if (tools) policy.tools = tools;
  if (skills) policy.skills = skills;
  if (context) policy.context = context;
  return policy;
}

export function resolveWorkspacePolicyFromManifest(manifest: WorkspaceManifest): WorkspacePolicy | null {
  const fm = manifest.frontmatter as WorkspaceManifest["frontmatter"] & Record<string, unknown>;
  const policy: WorkspacePolicy = {};

  if (fm.plugins && typeof fm.plugins === "object" && !Array.isArray(fm.plugins)) {
    const plugins: Record<string, WorkspacePluginPolicy> = {};
    for (const [name, rawPolicy] of Object.entries(fm.plugins as Record<string, WorkspacePluginPolicy | boolean | null>)) {
      const normalized = normalizePluginPolicy(rawPolicy);
      if (normalized) plugins[name] = normalized;
    }
    if (Object.keys(plugins).length) policy.plugins = plugins;
  }

  const tools = normalizeAllowDeny(fm.tools_policy ?? fm.tool_policy ?? fm.toolPolicy);
  const skills = normalizeAllowDeny(fm.skills_policy ?? fm.skill_policy ?? fm.skillPolicy ?? fm.skills);
  const context = normalizeAllowDeny(fm.context_policy ?? fm.contextPolicy ?? fm.context);
  if (tools) policy.tools = tools;
  if (skills) policy.skills = skills;
  if (context) policy.context = context;

  return Object.keys(policy).length ? policy : null;
}

export function summarizeWorkspacePolicy(
  policy: WorkspacePolicy | null | undefined,
): WorkspacePolicySummary {
  const plugins = policy?.plugins || {};
  return {
    plugins: Object.entries(plugins)
      .filter(([, pluginPolicy]) => pluginPolicy.enabled !== false)
      .map(([name]) => name)
      .sort(),
    disabledPlugins: Object.entries(plugins)
      .filter(([, pluginPolicy]) => pluginPolicy.enabled === false)
      .map(([name]) => name)
      .sort(),
    tools: {
      allow: [...(policy?.tools?.allow || [])],
      deny: [...(policy?.tools?.deny || [])],
    },
    skills: {
      allow: [...(policy?.skills?.allow || [])],
      deny: [...(policy?.skills?.deny || [])],
    },
    context: {
      allow: [...(policy?.context?.allow || [])],
      deny: [...(policy?.context?.deny || [])],
    },
  };
}

export function resolveWorkspacePolicy(ws: DbWorkspace | null | undefined): WorkspacePolicy | null {
  if (!ws) return null;
  if (ws.kind === "managed" && ws.manifest_id) {
    const manifest = loadTemplate(ws.manifest_id);
    if (manifest) return resolveWorkspacePolicyFromManifest(manifest);
  }
  try {
    const meta = JSON.parse(ws.meta || "{}") as { policy?: WorkspacePolicy };
    return meta.policy || null;
  } catch {
    return null;
  }
}

function allowedByPolicy(id: string, policy?: WorkspaceAllowDeny): boolean {
  if (!policy) return true;
  if (policy.deny?.includes(id)) return false;
  if (policy.allow && !policy.allow.includes(id)) return false;
  return true;
}

function pluginAllows(policy: WorkspacePolicy | null | undefined, pluginName: string, kind: "tools" | "skills" | "context", id: string): boolean {
  const pluginPolicy = policy?.plugins?.[pluginName];
  if (!pluginPolicy) return !policy?.plugins;
  if (pluginPolicy.enabled === false) return false;
  const allowed = pluginPolicy[kind];
  return !allowed || allowed.includes(id);
}

export function workspacePluginAllows(
  policy: WorkspacePolicy | null | undefined,
  pluginName: string,
  kind: "tools" | "skills" | "context",
  id: string,
): boolean {
  return pluginAllows(policy, pluginName, kind, id);
}

export function filterToolsForWorkspacePolicy<T extends Record<string, unknown>>(
  tools: T,
  policy: WorkspacePolicy | null | undefined,
): T {
  if (!policy?.tools && !policy?.plugins) return tools;
  const out: Record<string, unknown> = {};
  const pluginToolAllow = new Set<string>();
  for (const pluginPolicy of Object.values(policy.plugins || {})) {
    for (const toolName of pluginPolicy.tools || []) pluginToolAllow.add(toolName);
  }
  for (const [name, value] of Object.entries(tools)) {
    if (policy.tools?.deny?.includes(name)) continue;
    const globallyAllowed = allowedByPolicy(name, policy.tools);
    const explicitlyPluginAllowed = pluginToolAllow.has(name);
    if (globallyAllowed || explicitlyPluginAllowed) out[name] = value;
  }
  return out as T;
}

export function filterSkillsForWorkspacePolicy<T extends { id: string }>(
  skills: T[],
  policy: WorkspacePolicy | null | undefined,
): T[] {
  if (!policy?.skills && !policy?.plugins) return skills;
  const pluginSkillAllow = new Set<string>();
  for (const pluginPolicy of Object.values(policy.plugins || {})) {
    for (const skillId of pluginPolicy.skills || []) pluginSkillAllow.add(skillId);
  }
  return skills.filter((skill) => {
    if (policy.skills?.deny?.includes(skill.id)) return false;
    return allowedByPolicy(skill.id, policy.skills) || pluginSkillAllow.has(skill.id);
  });
}

export type PluginPromptSection = string | {
  id: string;
  plugin?: string;
  content: string;
};

export function filterPromptSectionsForWorkspacePolicy(
  sections: PluginPromptSection[],
  policy: WorkspacePolicy | null | undefined,
): string[] {
  if (!policy?.context && !policy?.plugins) {
    return sections.map((section) => typeof section === "string" ? section : section.content);
  }
  const out: string[] = [];
  for (const section of sections) {
    if (typeof section === "string") {
      if (!policy.context?.allow && !policy.plugins) out.push(section);
      continue;
    }
    const contextAllowed = allowedByPolicy(section.id, policy.context);
    const pluginAllowed = section.plugin ? pluginAllows(policy, section.plugin, "context", section.id) : true;
    if (contextAllowed && pluginAllowed) out.push(section.content);
  }
  return out;
}

// ─── Lifecycle ───

function snapshotWorkspaceArtifacts(workspace: DbWorkspace): number {
  if (workspaceLocalDiskBlock(workspace)) return 0;
  const root = join(workspace.root_path, "artifacts");
  if (!existsSync(root)) return 0;
  const thread = getDb()
    .prepare(
      "SELECT id FROM threads WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT 1",
    )
    .get(workspace.id) as { id: string } | undefined;
  if (!thread) return 0;

  const files: Array<{ abs: string; rel: string }> = [];
  const walk = (dir: string, rel: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const abs = join(dir, entry.name);
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(abs, child);
      else if (entry.isFile()) files.push({ abs, rel: child });
    }
  };
  walk(root, "");

  let saved = 0;
  for (const file of files) {
    if (statSync(file.abs).size > 256 * 1024) continue;
    const buffer = readFileSync(file.abs);
    if (buffer.includes(0)) continue;
    const content = buffer.toString("utf-8");
    const path = `artifacts/${file.rel}`;
    const now = new Date().toISOString();
    const version = {
      content,
      createdAt: now,
      label: "workspace snapshot",
      source: "agent",
    };
    const existing = getDb()
      .prepare(
        "SELECT id, versions FROM artifacts WHERE thread_id = ? AND path = ?",
      )
      .get(thread.id, path) as
      | { id: string; versions: string }
      | undefined;
    if (existing) {
      let versions: unknown[] = [];
      try {
        versions = JSON.parse(existing.versions || "[]") as unknown[];
      } catch {}
      versions.push(version);
      getDb()
        .prepare(
          "UPDATE artifacts SET content = ?, versions = ?, updated_at = ? WHERE id = ?",
        )
        .run(content, JSON.stringify(versions), now, existing.id);
    } else {
      const ext = file.rel.split(".").pop()?.toLowerCase();
      const type =
        ext === "html" || ext === "htm"
          ? "html"
          : ext === "md" || ext === "mdx" || ext === "markdown"
            ? "markdown"
            : "code";
      getDb()
        .prepare(
          `INSERT INTO artifacts
            (id, thread_id, path, title, content, content_type, render_mode,
             versions, is_primary, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 0, ?, ?)`,
        )
        .run(
          randomUUID(),
          thread.id,
          path,
          file.rel.split("/").pop(),
          content,
          type,
          JSON.stringify([version]),
          now,
          now,
        );
    }
    saved++;
  }
  return saved;
}

/** Archive managed builds idle longer than ttlDays. Returns archived ids. */
export function pruneIdleWorkspaces(ttlDays = 7): string[] {
  const cutoff = new Date(Date.now() - ttlDays * 24 * 3600 * 1000).toISOString();
  const rows = getDb()
    .prepare(
      `SELECT * FROM workspaces
       WHERE kind = 'managed' AND status = 'ready'
         AND COALESCE(last_used_at, created_at) < ?`,
    )
    .all(cutoff) as DbWorkspace[];
  const archived: string[] = [];
  for (const row of rows) {
    try {
      const saved = snapshotWorkspaceArtifacts(row);
      archiveWorkspace(row.id);
      archived.push(row.id);
      console.log(
        `[workspaces] archived idle managed workspace ${row.id}${saved ? ` (${saved} artifact${saved === 1 ? "" : "s"} snapshotted to thread)` : ""}`,
      );
    } catch (error) {
      console.error(
        `[workspaces] snapshot sweep failed for ${row.id}, skipping prune:`,
        error,
      );
    }
  }
  return archived;
}
