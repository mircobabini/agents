import { appConfig } from "@/config/app";
import { getSessionFromCookie } from "@/lib/auth";
import { listAppsForRole, probeAppHealth, requestHostOrigins, toClientApp } from "@/lib/apps-config";

export async function GET(request: Request) {
  const session = await getSessionFromCookie();
  if (!session) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }

  const hostOrigins = requestHostOrigins(request, appConfig.url);
  const visible = listAppsForRole(session.role, { hostOrigins });
  const check = new URL(request.url).searchParams.get("check") === "1";

  const apps = check
    ? await Promise.all(visible.map(async (app) => toClientApp(app, await probeAppHealth(app, 1500))))
    : visible.map((app) => toClientApp(app, "unknown"));

  return Response.json(
    { apps },
    { headers: { "Cache-Control": "no-store" } },
  );
}
