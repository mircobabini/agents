/**
 * Single workspace API (admin only).
 *
 * GET    /api/workspaces/[id]            — workspace detail (also, trimmed, for non-admins its sessions.users lists)
 * PATCH  /api/workspaces/[id]            — { name?, agentId?, sessions?, projectFolders? } or { action: "rebuild" | "archive" }
 *                                          projectFolders: project roots for the Files view to follow (lib/project-folders), null for the default
 *                                          sessions: harness config ({ harnesses, default, server?, users? }) or null for Chat only
 * DELETE /api/workspaces/[id]            — delete row (managed: removes build dir; linked dirs untouched)
 */
import { getApiSession } from "@/lib/api-auth";
import { canUseSessions } from "@/lib/sessions/guard";
import {
  type DbWorkspace,
  type WorkspaceManifest,
  getWorkspace,
  loadTemplate,
  readTemplateContent,
  saveTemplate,
  updateWorkspace,
  rebuildWorkspace,
  archiveWorkspace,
  deleteWorkspace,
  probeWorkspaceWritable,
  resolveWorkspacePolicy,
  resolveWorkspacePolicyFromManifest,
  summarizeWorkspacePolicy,
  workspaceSessionsMeta,
  setWorkspaceSessionsMeta,
  clearOtherNewChatDefaults,
  setWorkspaceProjectFolders,
} from "@/lib/workspaces";
import { closeWorkspaceTerminals, workspaceTerminalNonAdminIds } from "@/lib/sessions/terminal";
import { isFeatureEnabled } from "@/lib/features";
import { renameHerdrWorkspaces } from "@/lib/sessions/service";
import { type WorkspaceSessionsConfig, publicSessionsConfig, readSessionsConfig, workspaceCanRunHarness, workspaceRunsHarness } from "@/lib/sessions/workspace-config";
import { workspaceRunAs } from "@/lib/workspace-files-runas";
import { workspaceLocalDiskBlock, workspaceRemoteMarker } from "@/lib/workspace-locality";
import { validateWorkspaceSessions } from "@/lib/sessions/workspace-settings";
import { normalizeProjectFolders, projectFoldersOf } from "@/lib/project-folders";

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

/** What a listed non-admin sees: enough for the Files view, no folder, manifest, or user list. */
function serializeForMember(ws: DbWorkspace) {
  const cfg = readSessionsConfig(ws);
  let meta: Record<string, unknown> = {};
  try { meta = JSON.parse(ws.meta || "{}"); } catch { /* corrupt */ }
  return {
    id: ws.id,
    name: ws.name,
    kind: ws.kind,
    root_path: "",
    manifest_id: null,
    agent_id: ws.agent_id,
    status: ws.status,
    meta: JSON.stringify({ sessions: publicSessionsConfig(cfg), ...(meta.error ? { error: meta.error } : {}) }),
    writable: null,
    manifest: null,
    sessions: publicSessionsConfig(cfg),
    projectFolders: projectFoldersOf(ws.meta),
  };
}

function serializeWorkspace(ws: DbWorkspace | null) {
  if (!ws) return null;
  const manifest = ws.kind === "managed" && ws.manifest_id ? loadTemplate(ws.manifest_id) : null;
  return {
    ...ws,
    // As another unix user, the service user's own write probe says nothing.
    writable: ws.status === "ready" && !workspaceRunAs(ws) && !workspaceLocalDiskBlock(ws) ? probeWorkspaceWritable(ws) : null,
    files_blocked: workspaceLocalDiskBlock(ws)?.message ?? null,
    manifest: manifest ? serializeManifest(manifest) : null,
    policy: summarizeWorkspacePolicy(resolveWorkspacePolicy(ws)),
    sessions: workspaceSessionsMeta(ws),
    projectFolders: projectFoldersOf(ws.meta),
  };
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const { id } = await params;
  const ws = getWorkspace(id);
  if (!ws) return Response.json({ error: "Not found" }, { status: 404 });
  if (session.role !== "admin") {
    if (!isFeatureEnabled("sessions") || !canUseSessions(ws, { userId: session.userId, isAdmin: false })) return Response.json({ error: "Not found" }, { status: 404 });
    return Response.json(serializeForMember(ws));
  }
  const url = new URL(request.url);
  if (url.searchParams.get("manifest") === "raw") {
    if (ws.kind !== "managed" || !ws.manifest_id) {
      return Response.json({ error: "Workspace has no manifest" }, { status: 404 });
    }
    const raw = readTemplateContent(ws.manifest_id);
    if (!raw) return Response.json({ error: "Manifest not found" }, { status: 404 });
    return Response.json({
      slug: ws.manifest_id,
      content: raw.content,
      source: raw.source,
      editable: true,
      savesAsLocalOverride: raw.source.type === "plugin",
    });
  }
  return Response.json(serializeWorkspace(ws));
}

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin(request);
  if (auth.error) return auth.error;
  const { id } = await params;
  if (!getWorkspace(id)) return Response.json({ error: "Not found" }, { status: 404 });

  const body = (await request.json()) as {
    name?: string;
    agentId?: string | null;
    action?: "rebuild" | "archive";
    manifestContent?: string;
    sessions?: unknown;
    projectFolders?: unknown;
  };

  try {
    if (typeof body.manifestContent === "string") {
      const ws = getWorkspace(id);
      if (!ws || ws.kind !== "managed" || !ws.manifest_id) {
        return Response.json({ error: "Workspace has no manifest" }, { status: 404 });
      }
      saveTemplate(ws.manifest_id, body.manifestContent);
      return Response.json(serializeWorkspace(rebuildWorkspace(id)));
    }
    if (body.action === "rebuild") return Response.json(serializeWorkspace(rebuildWorkspace(id)));
    if (body.action === "archive") return Response.json(serializeWorkspace(archiveWorkspace(id)));
    let sessions: WorkspaceSessionsConfig | null | undefined;
    if (body.sessions !== undefined) {
      const ws = getWorkspace(id)!;
      if (body.sessions === null) sessions = null;
      else {
        if (!workspaceCanRunHarness(ws)) throw new Error("Only linked and managed workspaces can run harnesses");
        sessions = validateWorkspaceSessions(body.sessions, { agentId: body.agentId !== undefined ? body.agentId : ws.agent_id, remote: workspaceRemoteMarker(ws) });
      }
    }
    if (body.agentId === null && sessions === undefined && workspaceRunsHarness(getWorkspace(id))) {
      throw new Error("This workspace runs a harness; switch it to Chat only before unbinding its agent");
    }
    if (body.projectFolders !== undefined) {
      setWorkspaceProjectFolders(id, body.projectFolders === null ? null : normalizeProjectFolders(body.projectFolders));
    }
    const before = getWorkspace(id);
    const updated = updateWorkspace(id, { name: body.name, agentId: body.agentId });
    // Running sessions' herdr workspace carries the name the phone and terminal show.
    if (before && updated && updated.name !== before.name && isFeatureEnabled("sessions")) {
      void renameHerdrWorkspaces(id, before.name, updated.name).catch((err) => console.error("[workspaces] herdr rename failed:", err));
    }
    const saved = sessions !== undefined ? setWorkspaceSessionsMeta(id, sessions) : updated;
    if (sessions?.newChatDefault) clearOtherNewChatDefaults(id);
    if (sessions !== undefined && before) {
      // People taken off the list lose their Terminal shells too, not just the routes to them.
      const was = readSessionsConfig(before);
      const kept = new Set(sessions?.users ?? []);
      // Closing "everyone" takes away everyone who isn't listed by name.
      const had = was.allUsers && !sessions?.allUsers
        ? workspaceTerminalNonAdminIds(id)
        : (was.users ?? []);
      const removed = sessions?.allUsers ? [] : had.filter((u) => !kept.has(u));
      if (removed.length) {
        try { await closeWorkspaceTerminals(id, removed); } catch (err) { console.error("[workspaces] closing terminals failed:", err); }
      }
    }
    return Response.json(serializeWorkspace(saved));
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Update failed" },
      { status: 400 },
    );
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin(request);
  if (auth.error) return auth.error;
  const { id } = await params;
  if (!getWorkspace(id)) return Response.json({ error: "Not found" }, { status: 404 });
  deleteWorkspace(id);
  return Response.json({ ok: true });
}
