import "@/lib/plugins/registry";
import { getApiSession } from "@/lib/api-auth";
import { getAppUrl } from "@/lib/auth";
import { connectionRedirectUri, startConnectAttempt } from "@/lib/connection-oauth";
import { normalizeUserSecretForms } from "@/lib/plugin-secret-forms";
import { applyFilters } from "@/lib/plugins/hooks";
import { getUserPluginSecret } from "@/lib/secrets";

type Params = { params: Promise<{ plugin: string }> };

/**
 * GET /api/manage/plugin-secrets/<plugin>/connect
 * Starts "Connect with …" for the signed-in person: a browser navigation only (no API keys),
 * redirected to the service's sign-in with a fresh state and PKCE challenge.
 */
export async function GET(request: Request, { params }: Params) {
  const session = await getApiSession(request);
  if (!session || session.authMethod !== "cookie") return Response.redirect(`${getAppUrl()}/login`, 302);
  const { plugin } = await params;
  const form = normalizeUserSecretForms(applyFilters("settings:userSecrets", [])).find((f) => f.plugin === plugin);
  if (!form?.connect) return Response.json({ error: "Unsupported plugin" }, { status: 404 });
  let values: Record<string, string> | null = null;
  try { values = getUserPluginSecret<Record<string, string>>(session.userId, plugin, "credentials")?.value ?? null; } catch { values = null; }
  const { state, codeChallenge } = startConnectAttempt(session.userId, plugin);
  return Response.redirect(form.connect.authorizeUrl({ state, codeChallenge, redirectUri: connectionRedirectUri(plugin), values }), 302);
}
