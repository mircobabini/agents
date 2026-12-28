/**
 * Published bundles linked to a chat (artifacts.published_links).
 *
 * GET    /api/threads/[id]/published-links              — linked bundles, newest update first
 * POST   /api/threads/[id]/published-links { shortCode } — link a bundle (thread owner)
 * DELETE /api/threads/[id]/published-links?code=<code>   — unlink (thread owner; the bundle stays)
 */
import { getPublishedArtifact } from "@/lib/db";
import { requireThreadAccess } from "@/lib/thread-auth";
import { linkPublished, linksEnabled, listLinkedPublished, unlinkPublished, type LinkedPublished } from "@/lib/published-links";

type Params = { params: Promise<{ id: string }> };

function serialize(row: LinkedPublished) {
  return {
    shortCode: row.short_code,
    url: `/artifacts/${row.short_code}`,
    title: row.title,
    rootPath: row.root_path,
    fileCount: row.file_count,
    totalBytes: row.total_bytes,
    visibility: row.visibility,
    sourceThreadId: row.source_thread_id,
    createdBy: row.created_by,
    updatedAt: row.updated_at,
    linkedAt: row.linked_at,
  };
}

function disabled() {
  return Response.json({ error: "Published links are off" }, { status: 404 });
}

export async function GET(request: Request, { params }: Params) {
  if (!linksEnabled()) return disabled();
  const { id } = await params;
  const auth = await requireThreadAccess(id, false, request);
  if (!auth.ok) return auth.response;
  return Response.json({ links: listLinkedPublished(id).map(serialize) });
}

export async function POST(request: Request, { params }: Params) {
  if (!linksEnabled()) return disabled();
  const { id } = await params;
  const auth = await requireThreadAccess(id, true, request);
  if (!auth.ok) return auth.response;
  const body = await request.json().catch(() => ({} as Record<string, unknown>));
  const code = typeof body.shortCode === "string" ? body.shortCode.trim() : "";
  if (!code || !getPublishedArtifact(code)) {
    return Response.json({ error: "Published artifact not found" }, { status: 404 });
  }
  const added = linkPublished(id, code, auth.userId);
  return Response.json({ ok: true, added });
}

export async function DELETE(request: Request, { params }: Params) {
  if (!linksEnabled()) return disabled();
  const { id } = await params;
  const auth = await requireThreadAccess(id, true, request);
  if (!auth.ok) return auth.response;
  const code = new URL(request.url).searchParams.get("code") || "";
  if (!code) return Response.json({ error: "code is required" }, { status: 400 });
  return Response.json({ ok: true, removed: unlinkPublished(id, code) });
}
