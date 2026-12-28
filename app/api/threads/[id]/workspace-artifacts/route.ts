/**
 * Workspace artifacts for a thread — the user-facing slice of a disk-backed
 * workspace: files under its artifacts/ folder.
 *
 * Unlike /api/workspaces/[id]/files (admin-only, whole tree), access here is
 * thread-scoped: anyone who can read the thread can read its workspace
 * artifacts; only the thread owner can write, and only inside artifacts/.
 *
 * GET  /api/threads/[id]/workspace-artifacts              — flat listing (path, size, mtime)
 * GET  /api/threads/[id]/workspace-artifacts?read=<path>  — read one artifacts/ file (text JSON)
 * GET  /api/threads/[id]/workspace-artifacts?raw=<path>[&download=1] — stream raw bytes (media/binary)
 * GET  /api/threads/[id]/workspace-artifacts?versions=<path>[&content=1] — version history (oldest first)
 * GET  /api/threads/[id]/workspace-artifacts?versions=<path>&version=<id> — one version with content
 * PUT  /api/threads/[id]/workspace-artifacts { path, content } — write one artifacts/ file
 */
import { rmSync } from "node:fs";
import { compressedJson } from "@/lib/json-response";
import { requireThreadAccess } from "@/lib/thread-auth";
import { teamReaderMayUseWorkspace } from "@/lib/chat-read-access";
import {
  getWorkspace,
  listWorkspaceArtifacts,
  readWorkspaceFile,
  writeWorkspaceFile,
  getWorkspaceFileVersionFor,
  listWorkspaceFileVersionsFor,
  probeWorkspaceWritable,
  resolveWorkspacePath,
  touchWorkspace,
  workspaceRawFileResponse,
  type DbWorkspace,
} from "@/lib/workspaces";

function isArtifactPath(path: string): boolean {
  return /^artifacts\/[^\0]+$/.test(path) && !path.includes("..");
}


async function resolveWorkspace(
  threadId: string,
  request: Request,
  requireOwner: boolean,
): Promise<{ ws: DbWorkspace } | { response: Response }> {
  const auth = await requireThreadAccess(threadId, requireOwner, request);
  if (!auth.ok) return { response: auth.response };
  const workspaceId = (auth.thread as { workspace_id?: string | null }).workspace_id;
  if (!workspaceId) {
    return { response: Response.json({ error: "Thread has no workspace" }, { status: 404 }) };
  }
  // Reading someone's chat under chat.team_read doesn't open their workspace's files.
  if (auth.memberRead === "team" && !teamReaderMayUseWorkspace(workspaceId, auth.userId)) {
    return { response: Response.json({ error: "Forbidden" }, { status: 403 }) };
  }
  const ws = getWorkspace(workspaceId);
  if (!ws || ws.status === "archived") {
    return { response: Response.json({ error: "Workspace unavailable" }, { status: 409 }) };
  }
  return { ws };
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const resolved = await resolveWorkspace(id, request, false);
  if ("response" in resolved) return resolved.response;
  const { ws } = resolved;

  const url = new URL(request.url);
  const readPath = url.searchParams.get("read");
  const rawPath = url.searchParams.get("raw");
  const versionsPath = url.searchParams.get("versions");
  try {
    if (versionsPath) {
      if (!isArtifactPath(versionsPath)) {
        return Response.json({ error: "Path must be inside artifacts/" }, { status: 400 });
      }
      const versionId = url.searchParams.get("version");
      if (versionId) {
        const version = getWorkspaceFileVersionFor(ws, versionsPath, Number(versionId));
        if (!version) return Response.json({ error: "Version not found" }, { status: 404 });
        return compressedJson(request, version);
      }
      const withContent = url.searchParams.get("content") === "1";
      return compressedJson(request, { path: versionsPath, versions: listWorkspaceFileVersionsFor(ws, versionsPath, { withContent }) });
    }
    if (rawPath) {
      if (!isArtifactPath(rawPath)) {
        return Response.json({ error: "Path must be inside artifacts/" }, { status: 400 });
      }
      return workspaceRawFileResponse(ws, rawPath, url.searchParams.get("download") === "1");
    }
    if (readPath) {
      if (!isArtifactPath(readPath)) {
        return Response.json({ error: "Path must be inside artifacts/" }, { status: 400 });
      }
      const { content, truncated } = readWorkspaceFile(ws, readPath);
      return compressedJson(request, { path: readPath, content, truncated });
    }
    return compressedJson(request, {
      workspaceId: ws.id,
      writable: probeWorkspaceWritable(ws),
      files: listWorkspaceArtifacts(ws),
    });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Read failed" },
      { status: 400 },
    );
  }
}

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const resolved = await resolveWorkspace(id, request, true);
  if ("response" in resolved) return resolved.response;
  const { ws } = resolved;

  const body = (await request.json()) as { path?: string; content?: string };
  if (!body.path || typeof body.content !== "string") {
    return Response.json({ error: "Missing path or content" }, { status: 400 });
  }
  if (!isArtifactPath(body.path)) {
    return Response.json({ error: "Path must be inside artifacts/" }, { status: 400 });
  }

  try {
    writeWorkspaceFile(ws, body.path, body.content, { source: "user", threadId: id });
    touchWorkspace(ws.id);
    return Response.json({ ok: true, path: body.path });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Write failed" },
      { status: 400 },
    );
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const resolved = await resolveWorkspace(id, request, true);
  if ("response" in resolved) return resolved.response;
  const { ws } = resolved;

  const url = new URL(request.url);
  const path = url.searchParams.get("path") || "";
  if (!isArtifactPath(path)) {
    return Response.json({ error: "Path must be inside artifacts/" }, { status: 400 });
  }

  try {
    rmSync(resolveWorkspacePath(ws, path), { force: true });
    touchWorkspace(ws.id);
    return Response.json({ ok: true, path });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Delete failed" },
      { status: 400 },
    );
  }
}
