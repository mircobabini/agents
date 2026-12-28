/**
 * Tabs shared from the user's own Chrome (feature `browser.extension`), and
 * which one the agent drives for a browser profile (null = the server browser).
 */
import { getApiSession } from "@/lib/api-auth";
import { isFeatureEnabled } from "@/lib/features";
import { disconnectKey, getAgentTarget, listConnections, listRemoteTabs, setAgentTarget } from "@/lib/browser/remote.mjs";
import { getDb } from "@/lib/db";

/** Paired browsers: every browser:extension key the user has, and whether it's online now. */
function pairedBrowsers(userId: number) {
  const rows = getDb().prepare("SELECT id, name, created_at, last_used_at, scopes FROM api_keys WHERE user_id = ? ORDER BY created_at").all(userId) as { id: string; name: string; created_at: string; last_used_at: string | null; scopes: string | null }[];
  const live = listConnections(userId);
  return rows.filter((r) => (r.scopes || "").includes("browser:extension")).map((r) => {
    const conns = live.filter((c) => c.keyId === r.id);
    return { id: r.id, name: (r.name || "").replace(/^My Chrome: /, "") || "Browser", pairedAt: r.created_at, lastUsedAt: r.last_used_at, online: conns.length > 0, tabs: conns.reduce((n, c) => n + c.tabs, 0) };
  });
}

const cleanProfile = (p: unknown) => String(p || "default").replace(/[^a-z0-9_-]/gi, "").slice(0, 40) || "default";

export async function GET(request: Request) {
  if (!isFeatureEnabled("browser.extension")) return Response.json({ enabled: false, tabs: [], target: null });
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const profile = cleanProfile(new URL(request.url).searchParams.get("profile"));
  return Response.json({ enabled: true, tabs: listRemoteTabs(session.userId), target: getAgentTarget(session.userId, profile)?.key ?? null, browsers: pairedBrowsers(session.userId) });
}

export async function POST(request: Request) {
  if (!isFeatureEnabled("browser.extension")) return Response.json({ error: "Not enabled" }, { status: 404 });
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const body = (await request.json().catch(() => ({}))) as { profile?: string; key?: string | null };
  setAgentTarget(session.userId, cleanProfile(body.profile), body.key ? String(body.key) : null);
  return Response.json({ target: getAgentTarget(session.userId, cleanProfile(body.profile))?.key ?? null });
}

/** Disconnect a paired browser: revoke its key and drop it now. */
export async function DELETE(request: Request) {
  if (!isFeatureEnabled("browser.extension")) return Response.json({ error: "Not enabled" }, { status: 404 });
  const session = await getApiSession(request);
  if (!session || session.authMethod !== "cookie") return Response.json({ error: "Not authenticated" }, { status: 401 });
  const id = new URL(request.url).searchParams.get("browser") || "";
  const row = getDb().prepare("SELECT id, scopes FROM api_keys WHERE id = ? AND user_id = ?").get(id, session.userId) as { id: string; scopes: string | null } | undefined;
  if (!row || !(row.scopes || "").includes("browser:extension")) return Response.json({ error: "No such browser" }, { status: 404 });
  getDb().prepare("DELETE FROM api_keys WHERE id = ?").run(id);
  disconnectKey(session.userId, id);
  return Response.json({ ok: true });
}
