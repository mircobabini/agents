import { listArtifactsForThread, upsertArtifactByPath } from "@/lib/db";
import { requireThreadAccess } from "@/lib/thread-auth";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const auth = await requireThreadAccess(id, false, request);
  if (!auth.ok) return auth.response;

  const artifacts = listArtifactsForThread(id);
  return Response.json(artifacts);
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const auth = await requireThreadAccess(id, true, request);
  if (!auth.ok) return auth.response;

  const body = await request.json();
  const path = body.path || "document.md";

  // Auto-detect contentType from file extension if not provided
  let contentType = body.contentType;
  if (!contentType) {
    const ext = path.split(".").pop()?.toLowerCase();
    if (ext === "html" || ext === "htm") contentType = "html";
    else if (ext === "md" || ext === "markdown") contentType = "markdown";
    else contentType = "code";
  }

  const artifact = upsertArtifactByPath(id, path, {
    title: body.title,
    content: body.content,
    contentType,
    renderMode: body.renderMode,
    versions: body.versions,
    skillId: body.skillId,
  });

  return Response.json(artifact, { status: 201 });
}
