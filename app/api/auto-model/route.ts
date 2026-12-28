/**
 * Auto model resolution endpoint.
 *
 * Returns the resolved model ID and reason for the routing decision.
 * Respects skill modelTier hints when a skillId is provided.
 */
import { pickAutoModel } from "@/lib/auto-model";
import { getAutoTierModel } from "@/lib/models";
import { getSkill } from "@/lib/skills";
import { getModes } from "@/lib/modes";
import "@/lib/plugins/registry";
import { getApiSession } from "@/lib/api-auth";

export async function POST(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const body = (await request.json()) as {
    text?: string;
    hasToolCalls?: boolean;
    skillId?: string;
    currentMode?: string;
    messages?: Array<{ role?: string; content?: string }>;
  };

  const allModes = getModes();

  // If a skill declares a modelTier, use that directly. Skill defaultMode
  // also short-circuits the classifier with confidence 1.
  //
  // conversationFirst skills additionally force chat mode regardless of
  // defaultMode, so the Write mode prompt's create-artifacts pressure never
  // gets layered on top of a skill that wants to talk before writing.
  if (body.skillId) {
    const skill = getSkill(body.skillId);
    if (skill?.modelTier) {
      const model = getAutoTierModel(skill.modelTier);
      const fallbackMode = skill.defaultMode && allModes.some((m) => m.id === skill.defaultMode)
        ? skill.defaultMode : undefined;
      const skillMode = skill.conversationFirst ? "chat" : fallbackMode;
      return Response.json({
        model,
        reason: skill.conversationFirst
          ? `skill-tier:${skill.modelTier}+conversation-first`
          : `skill-tier:${skill.modelTier}`,
        classifier: "skill",
        method: "skill",
        suggestedMode: skillMode,
        modeConfidence: skillMode ? 1 : undefined,
      });
    }
  }

  const conversation = (body.messages || [])
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map((message) => ({
      role: message.role as "user" | "assistant",
      content: message.content || "",
    }));
  const lastUserMessage = [...conversation].reverse().find((message) => message.role === "user");
  const text = body.text || lastUserMessage?.content || "";
  const decision = await pickAutoModel(text, {
    hasToolCalls: body.hasToolCalls,
    conversation,
    currentMode: body.currentMode || "chat",
    availableModes: allModes.map((m) => ({ id: m.id, name: m.name, prompt: m.prompt })),
  });
  return Response.json(decision);
}
