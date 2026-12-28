import { getApiSession } from "@/lib/api-auth";
import { getTopSkills } from "@/lib/db";
import { getSkill } from "@/lib/skills";

export async function GET(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });

  const url = new URL(request.url);
  const limit = Math.min(20, Math.max(1, Number(url.searchParams.get("limit")) || 3));
  const hasCombo = url.searchParams.has("agentId") || url.searchParams.has("workspaceId");
  const combo = hasCombo
    ? {
        agentId: url.searchParams.get("agentId") || null,
        workspaceId: url.searchParams.get("workspaceId") || null,
      }
    : undefined;

  const top = getTopSkills(session.userId, limit, combo);
  const enriched = top
    .map((row) => {
      const skill = getSkill(row.skillId);
      if (!skill) return null;
      return {
        id: row.skillId,
        name: skill.name,
        description: skill.description,
        category: skill.category,
        count: row.count,
        lastUsedAt: row.lastUsedAt,
      };
    })
    .filter((s): s is NonNullable<typeof s> => s !== null);

  return Response.json({ skills: enriched });
}
