import { getApiSession } from "@/lib/api-auth";
import { requireAdminResponse } from "@/lib/admin";
import { sameOriginMutation } from "@/lib/csrf";
import { isFeatureEnabled } from "@/lib/features";
import {
  findDisallowedUsagePaths,
  getUsageSecretsMeta,
  getUsageSnapshot,
  invalidateUsageCache,
  readUsageConfig,
  updateUsageSecrets,
  usageSnapshotForResponse,
  writeUsageConfig,
  type UsageSecretName,
} from "@/lib/admin-usage";

export async function GET(request: Request) {
  const session = await getApiSession(request);
  const denied = requireAdminResponse(session);
  if (denied) return denied;
  if (!isFeatureEnabled("dashboard.usage_spend")) {
    return Response.json({ error: "Usage & spend dashboard feature is disabled" }, { status: 404 });
  }

  const config = await readUsageConfig();
  const secretsMeta = await getUsageSecretsMeta(config);
  return Response.json({ config, secretsMeta });
}

export async function PUT(request: Request) {
  const session = await getApiSession(request);
  const denied = requireAdminResponse(session);
  if (denied) return denied;
  if (!isFeatureEnabled("dashboard.usage_spend")) {
    return Response.json({ error: "Usage & spend dashboard feature is disabled" }, { status: 404 });
  }

  if (!sameOriginMutation(request.method, session!.authMethod === "cookie", request.headers)) {
    return Response.json({ error: "Forbidden cross-origin mutation" }, { status: 403 });
  }

  const body = (await request.json().catch(() => null)) as {
    config?: unknown;
    secrets?: Partial<Record<UsageSecretName, string | null>>;
  } | null;

  if (!body || typeof body !== "object") {
    return Response.json({ error: "Invalid request body" }, { status: 400 });
  }

  if (body.config) {
    const disallowed = findDisallowedUsagePaths(body.config);
    if (disallowed.length > 0) {
      return Response.json(
        { error: `Paths must stay inside the service user's home directory or DATA_DIR (rejected: ${disallowed.join(", ")})` },
        { status: 400 },
      );
    }
  }

  const config = body.config ? await writeUsageConfig(body.config) : await readUsageConfig();
  if (body.secrets && typeof body.secrets === "object") {
    updateUsageSecrets(session!.userId, body.secrets);
  }
  invalidateUsageCache();

  const [snapshot, secretsMeta] = await Promise.all([
    getUsageSnapshot({ force: true, config }),
    getUsageSecretsMeta(config),
  ]);

  return Response.json({ config, secretsMeta, snapshot: usageSnapshotForResponse(snapshot) });
}
