/**
 * Workspace file browser API. Realpath-jailed to the workspace root.
 * Admins, and non-admins the workspace's `sessions.users` lists (with `sessions` on).
 * A workspace whose herdr server sets `runAs` + `fileHelper` reads and writes
 * as that unix user through the helper (lib/workspace-files-runas.ts). A workspace
 * whose folder isn't on this machine (remote herdr server) or whose herdr server isn't
 * configured has no Files view: 409 remote_server / unknown_server (lib/workspace-locality.ts).
 *
 * GET /api/workspaces/[id]/files?path=rel/dir        — list a directory
 * GET /api/workspaces/[id]/files?path=rel/file&read=1 — read a file (text JSON)
 * GET /api/workspaces/[id]/files?path=rel/file&raw=1[&download=1] — stream raw bytes (media/binary)
 * GET /api/workspaces/[id]/files?versions=rel/file[&content=1|&version=<id>] — version history
 * PUT /api/workspaces/[id]/files { path, content }    — write a file
 */
import { getApiSession } from "@/lib/api-auth";
import { canUseSessions } from "@/lib/sessions/guard";
import { getDb } from "@/lib/db";
import { isFeatureEnabled } from "@/lib/features";
import { getWorkspaceFileVersion, listWorkspaceFileVersions } from "@/lib/workspace-file-versions";
import { listFilesAs, rawFileResponseAs, readFileAs, workspaceRunAs, writeFileAs } from "@/lib/workspace-files-runas";
import { workspaceLocalDiskBlock } from "@/lib/workspace-locality";
import {
  type DbWorkspace,
  getWorkspace,
  getWorkspaceFileVersionFor,
  listWorkspaceFileVersionsFor,
  listWorkspaceFiles,
  readWorkspaceFile,
  writeWorkspaceFile,
  touchWorkspace,
  workspaceRawFileResponse,
} from "@/lib/workspaces";

/** Admin, or a non-admin listed on the workspace's sessions. 404 for a workspace they can't use. */
async function requireFilesAccess(request: Request, id: string): Promise<{ ws: DbWorkspace } | { error: Response }> {
  const session = await getApiSession(request);
  if (!session) return { error: Response.json({ error: "Not authenticated" }, { status: 401 }) };
  const ws = getWorkspace(id);
  if (session.role !== "admin") {
    if (!ws || !isFeatureEnabled("sessions") || !canUseSessions(ws, { userId: session.userId, isAdmin: false })) {
      return { error: Response.json({ error: "Not found" }, { status: 404 }) };
    }
  }
  if (!ws) return { error: Response.json({ error: "Not found" }, { status: 404 }) };
  if (ws.status === "archived") return { error: Response.json({ error: "Workspace is archived" }, { status: 409 }) };
  const block = workspaceLocalDiskBlock(ws);
  if (block) return { error: Response.json({ error: `Files aren't available: ${block.message}`, code: block.code }, { status: 409 }) };
  return { ws };
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const auth = await requireFilesAccess(request, id);
  if ("error" in auth) return auth.error;
  const { ws } = auth;
  const runAs = workspaceRunAs(ws);

  const url = new URL(request.url);
  const relPath = url.searchParams.get("path") || "";
  const read = url.searchParams.get("read") === "1";
  const raw = url.searchParams.get("raw") === "1";
  const versionsPath = url.searchParams.get("versions");

  try {
    if (versionsPath) {
      const versionId = url.searchParams.get("version");
      // As another user, history is what the app recorded; the service user can't read the file to sync it.
      if (versionId) {
        const version = runAs ? getWorkspaceFileVersion(getDb(), ws.id, versionsPath, Number(versionId)) : getWorkspaceFileVersionFor(ws, versionsPath, Number(versionId));
        if (!version) return Response.json({ error: "Version not found" }, { status: 404 });
        return Response.json(version);
      }
      const withContent = url.searchParams.get("content") === "1";
      const versions = runAs ? listWorkspaceFileVersions(getDb(), ws.id, versionsPath, { withContent }) : listWorkspaceFileVersionsFor(ws, versionsPath, { withContent });
      return Response.json({ path: versionsPath, versions });
    }
    if (raw) {
      const download = url.searchParams.get("download") === "1";
      return runAs ? await rawFileResponseAs(runAs, ws, relPath, download) : workspaceRawFileResponse(ws, relPath, download);
    }
    if (read) {
      const { content, truncated } = runAs ? await readFileAs(runAs, ws, relPath) : readWorkspaceFile(ws, relPath);
      return Response.json({ type: "file", path: relPath, content, truncated });
    }
    return Response.json({ type: "dir", path: relPath, entries: runAs ? await listFilesAs(runAs, ws, relPath) : listWorkspaceFiles(ws, relPath) });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Read failed" },
      { status: 400 },
    );
  }
}

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const auth = await requireFilesAccess(request, id);
  if ("error" in auth) return auth.error;
  const { ws } = auth;

  const body = (await request.json()) as { path?: string; content?: string };
  if (!body.path || typeof body.content !== "string") {
    return Response.json({ error: "Missing path or content" }, { status: 400 });
  }

  try {
    const runAs = workspaceRunAs(ws);
    if (runAs) await writeFileAs(runAs, ws, body.path, body.content, { source: "user" });
    else writeWorkspaceFile(ws, body.path, body.content, { source: "user" });
    touchWorkspace(ws.id);
    return Response.json({ ok: true, path: body.path });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Write failed" },
      { status: 400 },
    );
  }
}
