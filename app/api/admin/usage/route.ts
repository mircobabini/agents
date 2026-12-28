import { getApiSession } from "@/lib/api-auth";
import { requireAdminResponse } from "@/lib/admin";
import { sameOriginMutation } from "@/lib/csrf";
import { isFeatureEnabled } from "@/lib/features";
import { getUsageSecretsMeta, getUsageSnapshot, readUsageConfig, usageSnapshotForResponse } from "@/lib/admin-usage";

function parseDays(raw: unknown): 7 | 14 | 30 | undefined {
  const n = Number(raw || 0);
  return n === 7 || n === 14 || n === 30 ? n : undefined;
}

export async function GET(request: Request) {
  const session = await getApiSession(request);
  const denied = requireAdminResponse(session);
  if (denied) return denied;
  if (!isFeatureEnabled("dashboard.usage_spend")) {
    return Response.json({ error: "Usage & spend dashboard feature is disabled" }, { status: 404 });
  }

  const url = new URL(request.url);
  const days = parseDays(url.searchParams.get("days"));

  const config = await readUsageConfig();
  const [snapshot, secretsMeta] = await Promise.all([
    getUsageSnapshot({ days, force: false, config, userId: session!.userId }),
    getUsageSecretsMeta(config),
  ]);

  return Response.json({ snapshot: usageSnapshotForResponse(snapshot), config, secretsMeta });
}

export async function POST(request: Request) {
  const session = await getApiSession(request);
  const denied = requireAdminResponse(session);
  if (denied) return denied;
  if (!isFeatureEnabled("dashboard.usage_spend")) {
    return Response.json({ error: "Usage & spend dashboard feature is disabled" }, { status: 404 });
  }
  if (!sameOriginMutation(request.method, session!.authMethod === "cookie", request.headers)) {
    return Response.json({ error: "Forbidden cross-origin mutation" }, { status: 403 });
  }

  const body = (await request.json().catch(() => ({}))) as { days?: unknown };
  const days = parseDays(body?.days);

  const config = await readUsageConfig();
  const [snapshot, secretsMeta] = await Promise.all([
    getUsageSnapshot({ days, force: true, config, userId: session!.userId }),
    getUsageSecretsMeta(config),
  ]);

  return Response.json({ snapshot: usageSnapshotForResponse(snapshot), config, secretsMeta });
}
