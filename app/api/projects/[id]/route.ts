import { getProject, updateProject, deleteProject } from "@/lib/db";
import { getApiSession } from "@/lib/api-auth";
import { isFeatureEnabled } from "@/lib/features";

/** A one-line description (chat.smart_titles), null to clear, undefined to leave alone. */
function projectDescription(value: unknown): string | null | undefined {
  if (!isFeatureEnabled("chat.smart_titles")) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const line = value.replace(/\s+/g, " ").trim().slice(0, 200);
  return line || null;
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  if (!isFeatureEnabled("projects")) return Response.json({ error: "Not found" }, { status: 404 });
  const project = getProject(id);
  if (!project) return Response.json({ error: "Not found" }, { status: 404 });
  if (project.user_id !== session.userId) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const body = await request.json();
  const updated = updateProject(id, {
    name: body.name,
    icon: body.icon,
    sort_order: body.sort_order,
    description: projectDescription(body.description),
  });
  if (!updated) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json(updated);
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  if (!isFeatureEnabled("projects")) return Response.json({ error: "Not found" }, { status: 404 });
  const project = getProject(id);
  if (!project) return Response.json({ error: "Not found" }, { status: 404 });
  if (project.user_id !== session.userId) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  deleteProject(id);
  return Response.json({ ok: true });
}
