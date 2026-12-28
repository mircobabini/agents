import "@/lib/plugins/registry";
import { collectSharedSettingsPatch, collectUserSecretValues, resolveSharedSettings, runUserSecretDisconnect, runUserSecretTest } from "@/lib/plugin-secret-forms";
import { deleteSharedPluginSecret, getSharedPluginSecret, getSharedPluginSecretMeta, setSharedPluginSecret } from "@/lib/secrets";
import { requireAdminSharedPlugin } from "@/lib/shared-secret-routes";

type Params = { params: Promise<{ plugin: string }> };

function readSharedSettings(plugin: string): Record<string, string> | undefined {
  try {
    return getSharedPluginSecret<Record<string, string>>(plugin, "settings")?.value;
  } catch {
    return undefined;
  }
}

export async function GET(request: Request, { params }: Params) {
  const auth = await requireAdminSharedPlugin(request, params);
  if (auth.error) return auth.error;
  return Response.json(getSharedPluginSecretMeta(auth.plugin, "credentials"));
}

export async function PUT(request: Request, { params }: Params) {
  const auth = await requireAdminSharedPlugin(request, params);
  if (auth.error) return auth.error;

  if (auth.form.connect) return Response.json({ error: `Use "${auth.form.connect.label}" instead` }, { status: 400 });
  if (auth.form.removeOnly) return Response.json({ error: `${auth.form.label} is turned off here; it can only be removed` }, { status: 400 });
  const body = await request.json().catch(() => null);
  const result = collectUserSecretValues(auth.form, body);
  if (result.error !== undefined) {
    return Response.json({ error: result.error }, { status: 400 });
  }

  let account: string | undefined;
  if (auth.form.test) {
    const tested = await runUserSecretTest(auth.form, result.values);
    if ("error" in tested) return Response.json({ error: tested.error }, { status: 400 });
    account = tested.account;
  }

  try {
    setSharedPluginSecret(auth.plugin, "credentials", result.values, auth.session.userId);
    const settingsValues = auth.form.settings?.length
      ? resolveSharedSettings(auth.form, readSharedSettings(auth.plugin))
      : undefined;
    const summary = auth.form.summary ? auth.form.summary(result.values, settingsValues) : undefined;
    return Response.json({
      ...getSharedPluginSecretMeta(auth.plugin, "credentials"),
      ...(account ? { account } : {}),
      ...(settingsValues ? { settingsValues } : {}),
      ...(summary !== undefined ? { summary } : {}),
    });
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : "Could not save credentials" }, { status: 500 });
  }
}

export async function PATCH(request: Request, { params }: Params) {
  const auth = await requireAdminSharedPlugin(request, params);
  if (auth.error) return auth.error;
  if (auth.form.removeOnly || !auth.form.settings?.length) {
    return Response.json({ error: `${auth.form.label} has no configurable settings` }, { status: 400 });
  }
  if (!getSharedPluginSecretMeta(auth.plugin, "credentials").configured) {
    return Response.json({ error: `Connect ${auth.form.label} credentials before changing settings` }, { status: 409 });
  }
  const body = await request.json().catch(() => null);
  const patch = collectSharedSettingsPatch(auth.form, body);
  if (patch.error !== undefined) {
    return Response.json({ error: patch.error }, { status: 400 });
  }
  const merged = {
    ...resolveSharedSettings(auth.form, readSharedSettings(auth.plugin)),
    ...patch.values,
  };
  try {
    setSharedPluginSecret(auth.plugin, "settings", merged, auth.session.userId);
    let summary: string | null | undefined;
    if (auth.form.summary) {
      let values: Record<string, string> | undefined;
      try { values = getSharedPluginSecret<Record<string, string>>(auth.plugin, "credentials")?.value; } catch { values = undefined; }
      if (values) summary = auth.form.summary(values, merged);
    }
    return Response.json({
      settingsValues: merged,
      ...(summary !== undefined ? { summary } : {}),
    });
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : "Could not save settings" }, { status: 500 });
  }
}

export async function DELETE(request: Request, { params }: Params) {
  const auth = await requireAdminSharedPlugin(request, params);
  if (auth.error) return auth.error;
  let values: Record<string, string> | undefined;
  try { values = getSharedPluginSecret<Record<string, string>>(auth.plugin, "credentials")?.value; } catch { values = undefined; }
  const warning = await runUserSecretDisconnect(auth.form, values);
  deleteSharedPluginSecret(auth.plugin, "credentials");
  deleteSharedPluginSecret(auth.plugin, "settings");
  return Response.json({ configured: false, updatedAt: null, connectedBy: null, ...(warning ? { warning } : {}) });
}
