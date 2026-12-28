import "@/lib/plugins/registry";
import { getApiSession, type ApiSession } from "@/lib/api-auth";
import { collectUserSecretValues, normalizeUserSecretForms, runUserSecretDisconnect, runUserSecretTest } from "@/lib/plugin-secret-forms";
import { applyFilters } from "@/lib/plugins/hooks";
import type { PluginUserSecretForm } from "@/lib/plugins/types";
import {
  deleteUserPluginSecret,
  getUserPluginSecret,
  getUserPluginSecretMeta,
  setUserPluginSecret,
} from "@/lib/secrets";

type Params = { params: Promise<{ plugin: string }> };

type PluginAuth =
  | { session: ApiSession; plugin: string; form: PluginUserSecretForm; error?: never }
  | { error: Response; session?: never; plugin?: never; form?: never };

async function requirePlugin(request: Request, params: Promise<{ plugin: string }>): Promise<PluginAuth> {
  const session = await getApiSession(request);
  if (!session) return { error: Response.json({ error: "Not authenticated" }, { status: 401 }) };
  const { plugin } = await params;
  // Only plugins that registered a Settings form accept a user secret.
  const form = normalizeUserSecretForms(applyFilters("settings:userSecrets", [])).find((f) => f.plugin === plugin);
  if (!form) {
    return { error: Response.json({ error: "Unsupported plugin" }, { status: 404 }) };
  }
  return { session, plugin, form };
}

export async function GET(request: Request, { params }: Params) {
  const auth = await requirePlugin(request, params);
  if (auth.error) return auth.error;
  return Response.json(getUserPluginSecretMeta(auth.session.userId, auth.plugin, "credentials"));
}

export async function PUT(request: Request, { params }: Params) {
  const auth = await requirePlugin(request, params);
  if (auth.error) return auth.error;

  // Sign-in connections are saved by their callback, never typed in.
  if (auth.form.connect) return Response.json({ error: `Use "${auth.form.connect.label}" instead` }, { status: 400 });
  if (auth.form.removeOnly) return Response.json({ error: `${auth.form.label} is turned off here; it can only be removed` }, { status: 400 });
  const body = await request.json().catch(() => null);
  const result = collectUserSecretValues(auth.form, body);
  if (result.error !== undefined) {
    return Response.json({ error: result.error }, { status: 400 });
  }

  // A form with a check: refuse values the service rejects, and say whose account they are.
  let account: string | undefined;
  if (auth.form.test) {
    const tested = await runUserSecretTest(auth.form, result.values);
    if ("error" in tested) return Response.json({ error: tested.error }, { status: 400 });
    account = tested.account;
  }

  try {
    setUserPluginSecret(auth.session.userId, auth.plugin, "credentials", result.values);
    return Response.json({ ...getUserPluginSecretMeta(auth.session.userId, auth.plugin, "credentials"), ...(account ? { account } : {}) });
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : "Could not save credentials" }, { status: 500 });
  }
}

export async function DELETE(request: Request, { params }: Params) {
  const auth = await requirePlugin(request, params);
  if (auth.error) return auth.error;
  // Revoke with the service first (best effort); the saved values go either way.
  let values: Record<string, string> | undefined;
  try { values = getUserPluginSecret<Record<string, string>>(auth.session.userId, auth.plugin, "credentials")?.value; } catch { values = undefined; }
  const warning = await runUserSecretDisconnect(auth.form, values);
  deleteUserPluginSecret(auth.session.userId, auth.plugin, "credentials");
  return Response.json({ configured: false, updatedAt: null, ...(warning ? { warning } : {}) });
}
