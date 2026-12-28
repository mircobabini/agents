import "@/lib/plugins/registry";
import { getApiSession } from "@/lib/api-auth";
import { normalizeUserSecretForms, publicUserSecretForm } from "@/lib/plugin-secret-forms";
import { applyFilters } from "@/lib/plugins/hooks";
import { getUserPluginSecretMeta } from "@/lib/secrets";

/**
 * Secret forms registered by plugins, with the caller's configured status. Never returns secret
 * values. A switched-off (removeOnly) form is listed only to people with something to remove.
 */
export async function GET(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const forms = normalizeUserSecretForms(applyFilters("settings:userSecrets", []))
    .map((form) => ({
      ...publicUserSecretForm(form),
      ...getUserPluginSecretMeta(session.userId, form.plugin, "credentials"),
    }))
    .filter((form) => !form.removeOnly || form.configured);
  return Response.json({ forms });
}
