import "@/lib/plugins/registry";
import { getApiSession } from "@/lib/api-auth";
import { getAppUrl } from "@/lib/auth";
import { connectionRedirectUri, finishConnectAttempt } from "@/lib/connection-oauth";
import { normalizeUserSecretForms } from "@/lib/plugin-secret-forms";
import { applyFilters } from "@/lib/plugins/hooks";
import { getUserPluginSecret, setUserPluginSecret } from "@/lib/secrets";

type Params = { params: Promise<{ plugin: string }> };

/** Back to Settings with the outcome in the query (never a token). */
function back(plugin: string, result: "connected" | "error", message?: string) {
  const q = new URLSearchParams({ connection: plugin, result, ...(message ? { message: message.slice(0, 300) } : {}) });
  return Response.redirect(`${getAppUrl()}/?${q}#settings`, 302);
}

/**
 * GET /api/manage/plugin-secrets/<plugin>/callback?state=…&code=…
 * Where the service sends the person back. The state must be one this same signed-in person
 * started in the last ten minutes; the code is exchanged server side and the result saved
 * encrypted. Nothing from the exchange is shown or logged.
 */
export async function GET(request: Request, { params }: Params) {
  const session = await getApiSession(request);
  if (!session || session.authMethod !== "cookie") return Response.redirect(`${getAppUrl()}/login`, 302);
  const { plugin } = await params;
  const form = normalizeUserSecretForms(applyFilters("settings:userSecrets", [])).find((f) => f.plugin === plugin);
  if (!form?.connect) return Response.json({ error: "Unsupported plugin" }, { status: 404 });
  const url = new URL(request.url);
  const verifier = finishConnectAttempt(url.searchParams.get("state") ?? "", session.userId, plugin);
  if (!verifier) return back(plugin, "error", "That sign-in link expired or wasn't started here. Try Connect again.");
  if (url.searchParams.get("error")) return back(plugin, "error", "Access wasn't granted.");
  const code = url.searchParams.get("code");
  if (!code) return back(plugin, "error", "The service didn't send a sign-in code.");
  let previous: Record<string, string> | null = null;
  try { previous = getUserPluginSecret<Record<string, string>>(session.userId, plugin, "credentials")?.value ?? null; } catch { previous = null; }
  try {
    const values = await form.connect.exchange({ code, codeVerifier: verifier, redirectUri: connectionRedirectUri(plugin), values: previous });
    setUserPluginSecret(session.userId, plugin, "credentials", values);
  } catch (e) {
    return back(plugin, "error", e instanceof Error && e.message ? e.message : "Couldn't finish connecting.");
  }
  return back(plugin, "connected");
}
