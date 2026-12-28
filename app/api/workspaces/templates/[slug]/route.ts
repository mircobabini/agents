/**
 * Workspace template API (admin only).
 *
 * GET   /api/workspaces/templates/[slug] — raw manifest content for source/library preview.
 * PATCH /api/workspaces/templates/[slug] — save local data manifests only.
 */
import { getApiSession } from "@/lib/api-auth";
import { readTemplateContent, saveTemplate } from "@/lib/workspaces";

async function requireAdmin(request: Request) {
  const session = await getApiSession(request);
  if (!session) return { error: Response.json({ error: "Not authenticated" }, { status: 401 }) };
  if (session.role !== "admin") return { error: Response.json({ error: "Admin required" }, { status: 403 }) };
  return { session };
}

export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const auth = await requireAdmin(request);
  if (auth.error) return auth.error;
  const { slug } = await params;
  const raw = readTemplateContent(slug);
  if (!raw) return Response.json({ error: "Manifest not found" }, { status: 404 });
  return Response.json({
    slug,
    content: raw.content,
    source: raw.source,
    editable: raw.source.type === "data",
    readOnlyReason: raw.source.type === "plugin" ? "Plugin templates are read-only here. Edit the plugin workspace manifest in the plugin repository." : null,
  });
}

export async function PATCH(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const auth = await requireAdmin(request);
  if (auth.error) return auth.error;
  const { slug } = await params;
  const raw = readTemplateContent(slug);
  if (!raw) return Response.json({ error: "Manifest not found" }, { status: 404 });
  if (raw.source.type !== "data") {
    return Response.json(
      { error: "Plugin templates are read-only here. Edit the plugin workspace manifest in the plugin repository." },
      { status: 403 },
    );
  }
  const body = (await request.json()) as { content?: string };
  if (typeof body.content !== "string") {
    return Response.json({ error: "Missing content" }, { status: 400 });
  }
  saveTemplate(slug, body.content);
  const saved = readTemplateContent(slug);
  return Response.json({
    slug,
    content: saved?.content || body.content,
    source: saved?.source || raw.source,
    editable: true,
    readOnlyReason: null,
  });
}
