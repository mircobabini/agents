import "@/lib/plugins/registry";
import { getApiSession } from "@/lib/api-auth";
import { normalizeUserSecretForms, runUserSecretTest } from "@/lib/plugin-secret-forms";
import { applyFilters } from "@/lib/plugins/hooks";
import { getUserPluginSecret } from "@/lib/secrets";

type Params = { params: Promise<{ plugin: string }> };

/**
 * POST /api/manage/plugin-secrets/<plugin>/test
 * Checks the caller's own saved credentials with the service and answers whose account
 * they are ({ ok, account } or { ok: false, error }). Never returns the values.
 */
export async function POST(request: Request, { params }: Params) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const { plugin } = await params;
  const form = normalizeUserSecretForms(applyFilters("settings:userSecrets", [])).find((f) => f.plugin === plugin);
  if (!form?.test) return Response.json({ error: "Unsupported plugin" }, { status: 404 });
  let values: Record<string, string> | undefined;
  try {
    values = getUserPluginSecret<Record<string, string>>(session.userId, plugin, "credentials")?.value;
  } catch {
    return Response.json({ ok: false, error: "The saved credentials can't be read (the server's key changed?). Save them again." });
  }
  if (!values) return Response.json({ ok: false, error: "Nothing saved yet" });
  const result = await runUserSecretTest(form, values);
  return Response.json("error" in result ? { ok: false, error: result.error } : { ok: true, account: result.account });
}
