import "@/lib/plugins/registry";
import { runUserSecretTest } from "@/lib/plugin-secret-forms";
import { getSharedPluginSecret } from "@/lib/secrets";
import { requireAdminSharedPlugin } from "@/lib/shared-secret-routes";

type Params = { params: Promise<{ plugin: string }> };

export async function POST(request: Request, { params }: Params) {
  const auth = await requireAdminSharedPlugin(request, params);
  if (auth.error) return auth.error;
  if (!auth.form.test) return Response.json({ error: "Unsupported plugin" }, { status: 404 });
  let values: Record<string, string> | undefined;
  try {
    values = getSharedPluginSecret<Record<string, string>>(auth.plugin, "credentials")?.value;
  } catch {
    return Response.json({ ok: false, error: "The saved credentials can't be read (the server's key changed?). Connect them again." });
  }
  if (!values) return Response.json({ ok: false, error: "Nothing saved yet" });
  const result = await runUserSecretTest(auth.form, values);
  return Response.json("error" in result ? { ok: false, error: result.error } : { ok: true, account: result.account });
}
