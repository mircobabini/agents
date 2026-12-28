import { getArtifact, updateArtifactContent, deleteArtifact } from "@/lib/db";
import { requireThreadAccess } from "@/lib/thread-auth";

/** The artifact, only if it belongs to the thread the caller was authorized for. */
function getThreadArtifact(threadId: string, artifactId: string) {
  const artifact = getArtifact(artifactId);
  return artifact && artifact.thread_id === threadId ? artifact : null;
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string; artifactId: string }> }
) {
  const { id, artifactId } = await params;
  const auth = await requireThreadAccess(id, false, request);
  if (!auth.ok) return auth.response;

  const artifact = getThreadArtifact(id, artifactId);
  if (!artifact) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json(artifact);
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string; artifactId: string }> }
) {
  const { id, artifactId } = await params;
  const auth = await requireThreadAccess(id, true, request);
  if (!auth.ok) return auth.response;

  const artifact = getThreadArtifact(id, artifactId);
  if (!artifact) return Response.json({ error: "Not found" }, { status: 404 });

  const body = await request.json();
  const content = body.content ?? artifact.content;
  const versions = body.versions ?? JSON.parse(artifact.versions || "[]");
  const renderMode = body.renderMode ?? artifact.render_mode;

  updateArtifactContent(artifactId, content, versions, renderMode);
  return Response.json(getArtifact(artifactId));
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string; artifactId: string }> }
) {
  const { id, artifactId } = await params;
  const auth = await requireThreadAccess(id, true, request);
  if (!auth.ok) return auth.response;
  if (!getThreadArtifact(id, artifactId)) return Response.json({ error: "Not found" }, { status: 404 });

  deleteArtifact(artifactId);
  return Response.json({ ok: true });
}
