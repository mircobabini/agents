import { requireAdminResponse } from "@/lib/admin";
import { getApiSession, type ApiSession } from "@/lib/api-auth";
import { getAppUrl } from "@/lib/auth";
import { normalizeSharedSecretForms } from "@/lib/plugin-secret-forms";
import { applyFilters } from "@/lib/plugins/hooks";
import type { PluginSharedSecretForm } from "@/lib/plugins/types";

type SharedPluginAuth =
  | { session: ApiSession; plugin: string; form: PluginSharedSecretForm; error?: never }
  | { error: Response; session?: never; plugin?: never; form?: never };

/** Resolve a registered shared connection form for an admin API call. */
export async function requireAdminSharedPlugin(
  request: Request,
  params: Promise<{ plugin: string }>,
  opts: { cookieOnly?: boolean; requireConnect?: boolean } = {},
): Promise<SharedPluginAuth> {
  const session = await getApiSession(request);
  if (opts.cookieOnly && (!session || session.authMethod !== "cookie")) {
    return { error: Response.redirect(`${getAppUrl()}/login`, 302) };
  }
  const denied = requireAdminResponse(session);
  if (denied) return { error: denied };
  const { plugin } = await params;
  const form = normalizeSharedSecretForms(applyFilters("settings:sharedSecrets", [])).find((f) => f.plugin === plugin);
  if (!form || (opts.requireConnect && !form.connect)) {
    return { error: Response.json({ error: "Unsupported plugin" }, { status: 404 }) };
  }
  return { session: session!, plugin, form };
}
