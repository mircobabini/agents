/**
 * Reading-list API — queue URLs for the next reading pass.
 *
 *   GET  /api/feeds/reading-list?agent=<slug>&status=&limit=
 *   POST /api/feeds/reading-list  { agentSlug, url, why?, source?, priority?, title? }
 *
 * Backs the gateway feeds_add_to_reading_list / feeds_list_reading_list tools
 * and mirrors the in-chat add_to_reading_list tool.
 */

import { getApiSession } from "@/lib/api-auth";
import { requireCapability } from "@/lib/admin";
import { resolveAgent } from "@/lib/agents";
import {
  addToReadingList,
  listReadingList,
  READING_LIST_BACKLOG_CAP,
} from "@/lib/feeds";
import { isHttpUrl } from "@/plugins/feeds/lib/security";

export async function GET(request: Request) {
  const session = await getApiSession(request, { scope: "feeds:reading-list" });
  const denied = requireCapability(session, "manage_feeds");
  if (denied) return denied;

  const url = new URL(request.url);
  const agentParam = url.searchParams.get("agent");
  if (!agentParam) {
    return Response.json({ error: "Missing ?agent=<slug>" }, { status: 400 });
  }
  const agent = resolveAgent(agentParam);
  if (!agent) {
    return Response.json({ error: `Unknown agent: ${agentParam}` }, { status: 404 });
  }

  const statusParam = url.searchParams.get("status");
  const status =
    statusParam === "queued" ||
    statusParam === "read" ||
    statusParam === "skipped" ||
    statusParam === "expired"
      ? statusParam
      : undefined;

  const limitRaw = url.searchParams.get("limit");
  const limit = limitRaw ? Number(limitRaw) : undefined;
  if (limitRaw && !Number.isFinite(limit)) {
    return Response.json({ error: "Invalid limit" }, { status: 400 });
  }

  const items = listReadingList({
    agentSlug: agent.slug,
    status,
    limit: limit !== undefined ? Math.trunc(limit!) : undefined,
  });

  return Response.json({
    agentSlug: agent.slug,
    count: items.length,
    cap: READING_LIST_BACKLOG_CAP,
    items,
  });
}

export async function POST(request: Request) {
  const session = await getApiSession(request, { scope: "feeds:reading-list" });
  const denied = requireCapability(session, "manage_feeds");
  if (denied) return denied;

  const body = (await request.json().catch(() => ({}))) as {
    agentSlug?: string;
    url?: string;
    why?: string;
    source?: string;
    priority?: number;
    title?: string;
  };

  if (!body.agentSlug || !body.url) {
    return Response.json(
      { error: "Body must include agentSlug and url" },
      { status: 400 },
    );
  }
  if (!isHttpUrl(body.url)) {
    return Response.json(
      { ok: false, error: "Only http(s) URLs can be added to the reading list." },
      { status: 400 },
    );
  }

  const agent = resolveAgent(body.agentSlug);
  if (!agent) {
    return Response.json(
      { error: `Unknown agent: ${body.agentSlug}` },
      { status: 404 },
    );
  }

  const result = addToReadingList({
    agentSlug: agent.slug,
    url: body.url,
    why: body.why,
    source: body.source,
    priority: body.priority,
    title: body.title,
  });

  if (!result.ok) {
    return Response.json(result, { status: 409 });
  }

  return Response.json(
    { agentSlug: agent.slug, ...result },
    { status: result.alreadyQueued ? 200 : 201 },
  );
}
