import "@/lib/plugins/registry";
import { getApiSession } from "@/lib/api-auth";
import { normalizeSharedSecretForms, publicSharedSecretForm, resolveSharedSettings } from "@/lib/plugin-secret-forms";
import { applyFilters } from "@/lib/plugins/hooks";
import { getSharedPluginSecret, getSharedPluginSecretMeta } from "@/lib/secrets";
import { workspaceSessionProxies } from "@/lib/sessions/connection-proxy";
import { runAsServerKeys } from "@/lib/sessions/herdr.js";
import { canUseWorkspaceSessions, readSessionsConfig } from "@/lib/sessions/workspace-config";
import { listWorkspaces } from "@/lib/workspaces";

/**
 * Shared connections registered by plugins, with configured metadata and safe summaries.
 * Admins see all enabled shared connections (and removeOnly when configured) so they can
 * connect/test/remove them. Members see configured connections as read-only status cards
 * showing which of their workspaces can use them.
 */
export async function GET(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const isAdmin = session.role === "admin";
  let runAs: string[] = [];
  try { runAs = runAsServerKeys(); } catch { runAs = []; }
  const readyWorkspaces = listWorkspaces().filter((w) => w.status === "ready");

  const forms = normalizeSharedSecretForms(applyFilters("settings:sharedSecrets", []))
    .flatMap((form) => {
      const meta = getSharedPluginSecretMeta(form.plugin, "credentials");
      if (form.removeOnly && (!isAdmin || !meta.configured)) return [];
      if (!isAdmin && !meta.configured) return [];
      let storedSettings: Record<string, string> | undefined;
      if (form.settings?.length) {
        try {
          storedSettings = getSharedPluginSecret<Record<string, string>>(form.plugin, "settings")?.value;
        } catch {
          storedSettings = undefined;
        }
      }
      const settingsValues = form.settings?.length ? resolveSharedSettings(form, storedSettings) : undefined;
      let summary: string | null = null;
      if (meta.configured && form.summary) {
        try {
          const values = getSharedPluginSecret<Record<string, string>>(form.plugin, "credentials")?.value;
          if (values) summary = form.summary(values, settingsValues);
        } catch {
          summary = null;
        }
      }
      const workspaces = form.proxyId
        ? readyWorkspaces
            .filter((w) => readSessionsConfig(w).proxies?.includes(form.proxyId!))
            .filter((w) => isAdmin || canUseWorkspaceSessions(w, { userId: session.userId, isAdmin: false }, runAs))
            .map((w) => ({ id: w.id, name: w.name }))
        : [];
      const pub = publicSharedSecretForm(form);
      if (!isAdmin) {
        return [{
          plugin: pub.plugin,
          label: pub.label,
          ...(pub.description ? { description: pub.description } : {}),
          ...(pub.proxyId ? { proxyId: pub.proxyId } : {}),
          ...(pub.sessionEnv ? { sessionEnv: pub.sessionEnv } : {}),
          fields: [],
          canManage: false,
          ...meta,
          summary,
          workspaces,
        }];
      }
      return [{
        ...pub,
        canManage: true,
        ...meta,
        summary,
        ...(settingsValues ? { settingsValues } : {}),
        workspaces,
      }];
    });

  return Response.json({
    forms,
    ...(isAdmin ? { proxies: workspaceSessionProxies().map((p) => ({ id: p.id, label: p.label })) } : {}),
  });
}
