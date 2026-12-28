/**
 * Shared-browser actions for agents outside the chat route (feature `browser`),
 * such as Claude Code sessions through bin/browser-mcp.mjs. Acts on the browser
 * the user last opened in a Browser view (or `profile`), and on their shared
 * My Chrome tab when that's what the view shows. API keys need the
 * `browser:agent` scope.
 */
import { appConfig } from "@/config/app";
import { getApiSession } from "@/lib/api-auth";
import { isFeatureEnabled } from "@/lib/features";
import { getBrowserSession, type AgentTarget, type BrowserSession } from "@/lib/browser/manager.mjs";
import { getAgentTarget, lastView } from "@/lib/browser/remote.mjs";

type Body = { action?: string; profile?: string; args?: Record<string, unknown> };

export async function POST(request: Request) {
  if (!isFeatureEnabled("browser")) return Response.json({ error: "The shared browser isn't enabled." }, { status: 404 });
  const session = await getApiSession(request, { scope: "browser:agent" });
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const body = (await request.json().catch(() => ({}))) as Body;
  const viewed = lastView(session.userId);
  const profile = String(body.profile || viewed?.profile || "default").replace(/[^a-z0-9_-]/gi, "").slice(0, 40) || "default";
  const shared = isFeatureEnabled("browser.extension") ? getAgentTarget(session.userId, profile) : null;
  const target: BrowserSession = shared ?? getBrowserSession({ dataDir: appConfig.paths.dataDir, userId: session.userId, profile, restricted: session.role !== "admin" });
  const a = body.args ?? {};
  const pick = (): AgentTarget => ({ ref: a.ref as string | undefined, role: a.role as string | undefined, name: a.name as string | undefined, text: a.text as string | undefined });
  try {
    let result: unknown;
    switch (body.action) {
      case "status": {
        const s = await target.state();
        result = { profile, source: shared ? "my-chrome" : "server", url: s.url, title: s.title, tabs: s.tabs, userControl: target.userControl, viewers: target.viewers.size };
        break;
      }
      case "snapshot": result = await target.agentSnapshot(); break;
      case "screenshot": result = await target.agentScreenshot(); break;
      case "goto": result = await target.agentGoto(String(a.url || "")); break;
      case "click": result = await target.agentClick(pick()); break;
      case "type": result = await target.agentType(pick(), String(a.value ?? ""), { clear: !!a.clear, submit: !!a.submit }); break;
      case "press": result = await target.agentPress(String(a.key || "")); break;
      case "scroll": result = await target.agentScroll(a.direction === "up" ? "up" : "down", Number(a.amount) || 0.8); break;
      case "tabs": result = await target.agentTabs((a.tab_action as "list" | "new" | "select" | "close") || "list", a.id as number | undefined, a.url as string | undefined); break;
      case "ask_user": result = target.requestHuman(String(a.reason || "Your turn")); break;
      default: return Response.json({ error: `Unknown action: ${body.action}` }, { status: 400 });
    }
    return Response.json({ profile, source: shared ? "my-chrome" : "server", result });
  } catch (err) {
    return Response.json({ profile, error: err instanceof Error ? err.message : String(err) }, { status: 200 });
  }
}
