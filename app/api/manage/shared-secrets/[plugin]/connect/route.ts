import "@/lib/plugins/registry";
import { sharedConnectionRedirectUri, startConnectAttempt } from "@/lib/connection-oauth";
import { getSharedPluginSecret } from "@/lib/secrets";
import { requireAdminSharedPlugin } from "@/lib/shared-secret-routes";

type Params = { params: Promise<{ plugin: string }> };

/**
 * GET /api/manage/shared-secrets/<plugin>/connect
 * Starts an admin-only OAuth flow for an instance-wide shared connection.
 */
export async function GET(request: Request, { params }: Params) {
  const auth = await requireAdminSharedPlugin(request, params, { cookieOnly: true, requireConnect: true });
  if (auth.error) return auth.error;
  let values: Record<string, string> | null = null;
  try { values = getSharedPluginSecret<Record<string, string>>(auth.plugin, "credentials")?.value ?? null; } catch { values = null; }
  const { state, codeChallenge } = startConnectAttempt(auth.session.userId, `shared:${auth.plugin}`);
  return Response.redirect(
    auth.form.connect!.authorizeUrl({ state, codeChallenge, redirectUri: sharedConnectionRedirectUri(auth.plugin), values }),
    302,
  );
}
