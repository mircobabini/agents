import { listProjects, createProject } from "@/lib/db";
import { getApiSession } from "@/lib/api-auth";
import { isFeatureEnabled } from "@/lib/features";

export async function GET(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  if (!isFeatureEnabled("projects")) return Response.json({ error: "Not found" }, { status: 404 });
  const projects = listProjects({ userId: session.userId });
  return Response.json(projects);
}

export async function POST(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  if (!isFeatureEnabled("projects")) return Response.json({ error: "Not found" }, { status: 404 });
  const body = await request.json();
  if (!body.name) {
    return Response.json({ error: "name is required" }, { status: 400 });
  }
  const project = createProject({ name: body.name, icon: body.icon, userId: session.userId });
  return Response.json(project, { status: 201 });
}
