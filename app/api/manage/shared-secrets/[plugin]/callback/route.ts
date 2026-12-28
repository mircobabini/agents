import "@/lib/plugins/registry";
import { getAppUrl } from "@/lib/auth";
import { finishConnectAttempt, sharedConnectionRedirectUri } from "@/lib/connection-oauth";
import { getSharedPluginSecret, setSharedPluginSecret } from "@/lib/secrets";
import { requireAdminSharedPlugin } from "@/lib/shared-secret-routes";

type Params = { params: Promise<{ plugin: string }> };

function back(plugin: string, result: "connected" | "error", message?: string) {
  const q = new URLSearchParams({ sharedConnection: plugin, result, ...(message ? { message: message.slice(0, 300) } : {}) });
  return Response.redirect(`${getAppUrl()}/?${q}#settings`, 302);
}

/**
 * GET /api/manage/shared-secrets/<plugin>/callback?state=…&code=…
 * Completes an admin-only OAuth flow for an instance-wide shared connection.
 */
export async function GET(request: Request, { params }: Params) {
  const auth = await requireAdminSharedPlugin(request, params, { cookieOnly: true, requireConnect: true });
  if (auth.error) return auth.error;
  const url = new URL(request.url);
  const verifier = finishConnectAttempt(url.searchParams.get("state") ?? "", auth.session.userId, `shared:${auth.plugin}`);
  if (!verifier) return back(auth.plugin, "error", "That sign-in link expired or wasn't started here. Try Connect again.");
  if (url.searchParams.get("error")) return back(auth.plugin, "error", "Access wasn't granted.");
  const code = url.searchParams.get("code");
  if (!code) return back(auth.plugin, "error", "The service didn't send a sign-in code.");
  let previous: Record<string, string> | null = null;
  try { previous = getSharedPluginSecret<Record<string, string>>(auth.plugin, "credentials")?.value ?? null; } catch { previous = null; }
  try {
    const values = await auth.form.connect!.exchange({
      code,
      codeVerifier: verifier,
      redirectUri: sharedConnectionRedirectUri(auth.plugin),
      values: previous,
    });
    setSharedPluginSecret(auth.plugin, "credentials", values, auth.session.userId);
  } catch (e) {
    return back(auth.plugin, "error", e instanceof Error && e.message ? e.message : "Couldn't finish connecting.");
  }
  return back(auth.plugin, "connected");
}
