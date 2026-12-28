/**
 * Workspaces API (admin only).
 *
 * GET  /api/workspaces             — list workspaces (+templates)
 * POST /api/workspaces             — create { name, kind, rootPath | manifestId, agentId?, sessions? }
 *   `sessions` (linked only) is the same config PATCH /api/workspaces/:id takes. When its
 *   `server` is a remote herdr server, rootPath is a folder on that machine and isn't checked here.
 */
import { getApiSession } from "@/lib/api-auth";
import { getDb } from "@/lib/db";
import { compressedJson } from "@/lib/json-response";
import { isRemoteServer } from "@/lib/sessions/herdr.js";
import { projectFoldersOf } from "@/lib/project-folders";
import { validateWorkspaceSessions } from "@/lib/sessions/workspace-settings";
import { workspaceRunAs } from "@/lib/workspace-files-runas";
import { workspaceLocalDiskBlock } from "@/lib/workspace-locality";
import {
  type DbWorkspace,
  type WorkspaceManifest,
  type WorkspaceUsage,
  listWorkspaces,
  listTemplates,
  loadTemplate,
  createLinkedWorkspace,
  createManagedWorkspace,
  listWorkspaceSources,
  probeWorkspaceWritable,
  resolveWorkspacePolicy,
  resolveWorkspacePolicyFromManifest,
  summarizeWorkspacePolicy,
  workspaceSessionsMeta,
  workspaceUsageCounts,
} from "@/lib/workspaces";

async function requireAdmin(request: Request) {
  const session = await getApiSession(request);
  if (!session) return { error: Response.json({ error: "Not authenticated" }, { status: 401 }) };
  if (session.role !== "admin") return { error: Response.json({ error: "Admin required" }, { status: 403 }) };
  return { session };
}

function serializeManifest(manifest: WorkspaceManifest) {
  const policy = resolveWorkspacePolicyFromManifest(manifest);
  return {
    slug: manifest.slug,
    name: manifest.frontmatter.name || manifest.slug,
    description: manifest.frontmatter.description || "",
    source: manifest.source,
    policy: summarizeWorkspacePolicy(policy),
  };
}

function sessionWorkspaceName(manifestName: string): string {
  const stamp = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date());
  return `${manifestName} - ${stamp}`;
}

function recentThreadCount(workspaceId: string): number {
  const since = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const row = getDb()
    .prepare("SELECT COUNT(*) AS count FROM threads WHERE workspace_id = ? AND updated_at >= ?")
    .get(workspaceId, since) as { count: number } | undefined;
  return Number(row?.count || 0);
}

function serializeWorkspace(ws: DbWorkspace, usage?: Map<string, WorkspaceUsage>, recentCounts?: Map<string, number>, probe = true) {
  const manifest = ws.kind === "managed" && ws.manifest_id ? loadTemplate(ws.manifest_id) : null;
  return {
    ...ws,
    writable: probe && ws.status === "ready" && !workspaceRunAs(ws) && !workspaceLocalDiskBlock(ws) ? probeWorkspaceWritable(ws) : null,
    files_blocked: workspaceLocalDiskBlock(ws)?.message ?? null,
    manifest: manifest ? serializeManifest(manifest) : null,
    policy: summarizeWorkspacePolicy(resolveWorkspacePolicy(ws)),
    sessions: workspaceSessionsMeta(ws),
    projectFolders: projectFoldersOf(ws.meta),
    activeThreadCount: recentCounts ? recentCounts.get(ws.id) ?? 0 : recentThreadCount(ws.id),
    usageCount: usage?.get(ws.id)?.usageCount ?? 0,
    usageTotal: usage?.get(ws.id)?.usageTotal ?? 0,
  };
}

export async function GET(request: Request) {
  const auth = await requireAdmin(request);
  if (auth.error) return auth.error;

  const url = new URL(request.url);
  const includeArchived = url.searchParams.get("archived") === "1";
  const probe = url.searchParams.get("probe") === "1";
  const since = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const rows = getDb().prepare(
    "SELECT workspace_id, COUNT(*) AS count FROM threads WHERE updated_at >= ? GROUP BY workspace_id",
  ).all(since) as Array<{ workspace_id: string | null; count: number }>;
  const recentCounts = new Map(rows.map((row) => [row.workspace_id ?? "", row.count]));
  const usage = workspaceUsageCounts();
  return compressedJson(request, {
    workspaces: listWorkspaces({ includeArchived }).map((ws) => serializeWorkspace(ws, usage, recentCounts, probe)),
    templates: listTemplates().map(serializeManifest),
    sources: listWorkspaceSources({ includeArchived, usage, recentCounts }),
  });
}

export async function POST(request: Request) {
  const auth = await requireAdmin(request);
  if (auth.error) return auth.error;

  const body = (await request.json()) as {
    name?: string;
    kind?: string;
    rootPath?: string;
    manifestId?: string;
    agentId?: string | null;
    sessions?: unknown;
  };
  try {
    if (body.kind === "linked") {
      if (!body.name?.trim()) return Response.json({ error: "Missing name" }, { status: 400 });
      if (!body.rootPath) return Response.json({ error: "Missing rootPath" }, { status: 400 });
      const sessions = body.sessions === undefined ? null : validateWorkspaceSessions(body.sessions, { agentId: body.agentId });
      const ws = createLinkedWorkspace({
        name: body.name.trim(),
        rootPath: body.rootPath,
        agentId: body.agentId ?? null,
        createdBy: auth.session.userId,
        meta: sessions ? { sessions } : null,
        remoteServer: sessions?.server && isRemoteServer(sessions.server) ? sessions.server : null,
      });
      return Response.json(serializeWorkspace(ws), { status: 201 });
    }
    if (body.kind === "managed") {
      if (!body.manifestId) return Response.json({ error: "Missing manifestId" }, { status: 400 });
      const manifest = loadTemplate(body.manifestId);
      if (!manifest) return Response.json({ error: "Manifest not found" }, { status: 404 });
      const ws = createManagedWorkspace({
        name: body.name?.trim() || sessionWorkspaceName(manifest.frontmatter.name || manifest.slug),
        manifestId: body.manifestId,
        agentId: body.agentId ?? null,
        createdBy: auth.session.userId,
      });
      return Response.json(serializeWorkspace(ws), { status: ws.status === "error" ? 500 : 201 });
    }
    return Response.json({ error: "kind must be 'linked' or 'managed'" }, { status: 400 });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Create failed" },
      { status: 400 },
    );
  }
}
