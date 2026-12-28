/**
 * Generic plugin API dispatcher.
 *
 *   /api/plugins/<plugin>/<...segments>
 *
 * Lets a plugin (including an external one whose code lives outside this repo)
 * serve API endpoints without committing a plugin-specific route file to core.
 * Next's App Router can't load route files from a gitignored/external location,
 * so plugins register a handler instead:
 *
 *   addFilter("api:pluginRoutes", (routes) => ({ ...routes, analytics: handler }));
 *
 * The handler receives the request and the path segments after the plugin name,
 * and owns its own auth/gating. Note: paths under /api/plugins/<plugin>/public/*
 * skip the session check in proxy.ts entirely — a handler routing a "public"
 * segment must authenticate requests itself (HMAC signature, token, etc.).
 * Static sibling routes (e.g. app/api/plugins/voices) still win for their
 * exact paths; everything else falls through to here.
 */
import "@/lib/plugins/registry";
import { getApiSession } from "@/lib/api-auth";
import { applyFilters } from "@/lib/plugins/hooks";
import type { PluginApiRoutes } from "@/lib/plugins/types";

async function dispatch(
  request: Request,
  ctx: { params: Promise<{ plugin: string; path?: string[] }> },
): Promise<Response> {
  const { plugin, path } = await ctx.params;
  // Only /public/ sub-paths own their auth (webhooks); everything else needs a real session or key.
  if (path?.[0] !== "public" && !(await getApiSession(request))) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }
  const routes = applyFilters("api:pluginRoutes", {} as PluginApiRoutes) as PluginApiRoutes;
  const handler = routes[plugin];
  if (!handler) {
    return Response.json(
      { error: `No API handler registered for plugin '${plugin}'`, available: Object.keys(routes) },
      { status: 404 },
    );
  }
  try {
    return await handler(request, path ?? []);
  } catch (e) {
    return Response.json(
      { error: e instanceof Error ? e.message : String(e) },
      { status: 500 },
    );
  }
}

export function GET(request: Request, ctx: { params: Promise<{ plugin: string; path?: string[] }> }) {
  return dispatch(request, ctx);
}

export function POST(request: Request, ctx: { params: Promise<{ plugin: string; path?: string[] }> }) {
  return dispatch(request, ctx);
}
