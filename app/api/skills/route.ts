/**
 * Skills API.
 *
 * GET    /api/skills        — list all skills (without full content; auth required)
 * GET    /api/skills?id=X   — get full skill content by ID (auth required)
 * POST   /api/skills        — create a new skill (admin)
 * PATCH  /api/skills?id=X   — update a skill (admin)
 * DELETE /api/skills?id=X   — delete a skill (admin)
 */

import { writeFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import "@/lib/plugins/registry";
import { getSkills, getSkill, clearSkillCache } from "@/lib/skills";
import { getApiSession } from "@/lib/api-auth";

const SKILLS_DIR = join(process.cwd(), "content", "skills");

export async function GET(request: Request) {
  // Skill bodies embed operational detail; read access is authenticated
  // (cookie session or Bearer API key — validated here, not at the edge).
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });

  const url = new URL(request.url);
  const id = url.searchParams.get("id");

  if (id) {
    const skill = getSkill(id);
    if (!skill) return Response.json({ error: "Skill not found" }, { status: 404 });
    return Response.json(skill);
  }

  const skills = getSkills();
  return Response.json(
    skills.map((s) => ({ id: s.id, name: s.name, description: s.description, category: s.category, mode: s.mode, modelTier: s.modelTier })),
  );
}

export async function POST(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  if (session.role !== "admin") return Response.json({ error: "Admin required" }, { status: 403 });

  const body = (await request.json()) as { id: string; content: string };
  if (!body.id || !body.content) return Response.json({ error: "Missing id or content" }, { status: 400 });

  const id = body.id.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  const skillDir = join(SKILLS_DIR, id);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), body.content, "utf-8");
  clearSkillCache();

  return Response.json(getSkill(id), { status: 201 });
}

export async function PATCH(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  if (session.role !== "admin") return Response.json({ error: "Admin required" }, { status: 403 });

  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  if (!id) return Response.json({ error: "Missing id" }, { status: 400 });

  const skillPath = join(SKILLS_DIR, id, "SKILL.md");
  if (!existsSync(skillPath)) return Response.json({ error: "Not found" }, { status: 404 });

  const body = (await request.json()) as { content: string };
  if (!body.content) return Response.json({ error: "Missing content" }, { status: 400 });

  writeFileSync(skillPath, body.content, "utf-8");
  clearSkillCache();
  return Response.json(getSkill(id));
}

export async function DELETE(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  if (session.role !== "admin") return Response.json({ error: "Admin required" }, { status: 403 });

  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  if (!id) return Response.json({ error: "Missing id" }, { status: 400 });

  const skillDir = join(SKILLS_DIR, id);
  if (!existsSync(skillDir)) return Response.json({ error: "Not found" }, { status: 404 });

  rmSync(skillDir, { recursive: true });
  clearSkillCache();
  return Response.json({ ok: true });
}
