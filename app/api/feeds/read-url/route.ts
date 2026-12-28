import { getApiSession } from "@/lib/api-auth";
import { requireCapability } from "@/lib/admin";
import { resolveAgent } from "@/lib/agents";
import { readUrlDirect } from "@/plugins/feeds/lib/read-url";
import { isHttpUrl } from "@/plugins/feeds/lib/security";
import type { ReadDepth } from "@/plugins/feeds/lib/reader";
import { videoWatchEnabled } from "@/plugins/feeds/lib/watch-flag";
// Register plugin filters (feeds:read:youtube / feeds:read:article fallbacks)
// in this route's module graph — without this the Firecrawl fallback is unreachable.
import "@/lib/plugins/registry";

export async function POST(request: Request) {
  const session = await getApiSession(request);
  const denied = requireCapability(session, "manage_feeds");
  if (denied) return denied;

  const body = (await request.json().catch(() => ({}))) as {
    url?: string;
    depth?: ReadDepth;
    force?: boolean;
    agentSlug?: string;
    watch?: "auto" | "force" | "never";
  };
  if (!body.url || !isHttpUrl(body.url)) {
    return Response.json(
      { ok: false, error: "Body must include a valid http(s) URL", code: "INVALID_URL" },
      { status: 400 },
    );
  }

  const watching = videoWatchEnabled();
  try {
    const result = await readUrlDirect({
      url: body.url,
      depth: body.depth,
      force: body.force,
      ...(watching
        ? {
            agentSlug: body.agentSlug ? resolveAgent(body.agentSlug)?.slug ?? null : null,
            watch:
              body.watch === "force" || body.watch === "never" || body.watch === "auto"
                ? body.watch
                : undefined,
            signal: request.signal,
          }
        : {}),
    });
    return Response.json(result);
  } catch (error) {
    return Response.json({
      ok: false,
      url: body.url,
      depth: body.depth || "deep",
      error: error instanceof Error ? error.message : String(error),
      code: "UNKNOWN",
    });
  }
}
