/**
 * Agent notes API.
 *
 *   GET  /api/feeds/notes?agent=<slug>&type=<summary|highlight|take>&limit=N
 *   POST /api/feeds/notes  { agentSlug, itemId?, type, content, metadata? }
 *     — typically called by the research loop, but exposed so humans can
 *       seed notes by hand from the UI / CLI too.
 */

import { getApiSession } from "@/lib/api-auth";
import { requireCapability } from "@/lib/admin";
import { canAccessAgentForFeeds, requireFeedsRead } from "@/lib/feeds-auth";
import { listAgentNotes, saveNote } from "@/lib/feeds";
import { getAgent } from "@/lib/agents";

export async function GET(request: Request) {
  const session = await getApiSession(request);
  const denied = requireFeedsRead(session);
  if (denied) return denied;

  const url = new URL(request.url);
  const agentSlug = url.searchParams.get("agent");
  if (!agentSlug) return Response.json({ error: "Missing ?agent=<slug>" }, { status: 400 });
  const agent = getAgent(agentSlug);
  if (!agent || !canAccessAgentForFeeds(agent, session)) {
    return Response.json({ error: `Unknown agent: ${agentSlug}` }, { status: 404 });
  }

  const type = url.searchParams.get("type") as "summary" | "highlight" | "take" | null;
  const limit = parseInt(url.searchParams.get("limit") || "100", 10);

  return Response.json({
    agentSlug,
    notes: listAgentNotes({ agentSlug, type: type || undefined, limit }),
  });
}

export async function POST(request: Request) {
  const session = await getApiSession(request);
  const denied = requireCapability(session, "manage_feeds");
  if (denied) return denied;

  const body = (await request.json()) as {
    agentSlug?: string;
    itemId?: number | null;
    type?: "summary" | "highlight" | "take";
    content?: string;
    metadata?: Record<string, unknown>;
  };
  if (!body.agentSlug || !body.type || !body.content) {
    return Response.json(
      { error: "Body must include agentSlug, type, content" },
      { status: 400 },
    );
  }
  if (!["summary", "highlight", "take"].includes(body.type)) {
    return Response.json(
      { error: "type must be one of: summary | highlight | take" },
      { status: 400 },
    );
  }
  if (!getAgent(body.agentSlug)) {
    return Response.json({ error: `Unknown agent: ${body.agentSlug}` }, { status: 404 });
  }

  const note = saveNote({
    agentSlug: body.agentSlug,
    feedItemId: body.itemId ?? null,
    type: body.type,
    content: body.content,
    metadata: body.metadata ?? null,
  });
  return Response.json({ ok: true, note }, { status: 201 });
}
