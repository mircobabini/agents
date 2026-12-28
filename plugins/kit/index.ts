import { isFeatureEnabled } from "@/lib/features";
import { isUpstreamUrl } from "@/lib/plugin-secret-forms";
import { addFilter } from "@/lib/plugins/hooks";
import type {
  PluginSharedSecretForm,
  PluginWorkspaceProxy,
  StrangerAgentsPlugin,
  WorkspaceProxyCheckResult,
  WorkspaceProxyRequest,
} from "@/lib/plugins/types";

const DEFAULT_KIT_BASE = "https://api.kit.com/v4";
const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "DELETE"]);

const FULL_EDIT_ROUTES: Array<{ method: string; pattern: RegExp }> = [
  { method: "POST", pattern: /^subscribers$/ },
  { method: "PUT", pattern: /^subscribers\/\d+$/ },
  { method: "POST", pattern: /^subscribers\/\d+\/tags$/ },
  { method: "DELETE", pattern: /^subscribers\/\d+\/tags\/\d+$/ },
  { method: "POST", pattern: /^tags$/ },
  { method: "PUT", pattern: /^tags\/\d+$/ },
  { method: "POST", pattern: /^tags\/\d+\/subscribers$/ },
  { method: "POST", pattern: /^tags\/\d+\/subscribers\/\d+$/ },
  { method: "DELETE", pattern: /^tags\/\d+\/subscribers\/\d+$/ },
  { method: "POST", pattern: /^sequences\/\d+\/subscribers$/ },
  { method: "POST", pattern: /^forms\/\d+\/subscribers$/ },
  { method: "POST", pattern: /^custom_fields$/ },
  { method: "PUT", pattern: /^custom_fields\/\d+$/ },
];

export function kitApiBase(): string {
  const custom = process.env.KIT_API_BASE?.trim().replace(/\/+$/, "");
  return custom && isUpstreamUrl(custom) ? custom : DEFAULT_KIT_BASE;
}

export async function testKit(
  values: Record<string, string>,
  fetchImpl: typeof fetch = fetch,
  base: string = kitApiBase(),
): Promise<{ account: string }> {
  const apiKey = values.apiKey?.trim();
  if (!apiKey) throw new Error("Kit v4 API key is required.");
  let res: Response;
  try {
    res = await fetchImpl(`${base}/account`, {
      headers: { "x-kit-api-key": apiKey, accept: "application/json", "user-agent": "stranger-agents" },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`Couldn't reach Kit API: ${err instanceof Error ? err.message : "network error"}`);
  }
  if (res.status === 401 || res.status === 403) {
    throw new Error("Kit rejected that API key. Check it under Kit → Settings → Developer → API keys.");
  }
  if (!res.ok) {
    throw new Error(`Kit returned ${res.status}. Try again.`);
  }
  const data = (await res.json().catch(() => null)) as {
    account?: { name?: unknown; primary_email_address?: unknown };
    user?: { email?: unknown };
  } | null;
  const name = typeof data?.account?.name === "string" ? data.account.name.trim() : "";
  const email = typeof data?.account?.primary_email_address === "string"
    ? data.account.primary_email_address.trim()
    : typeof data?.user?.email === "string"
      ? data.user.email.trim()
      : "";
  const account = name && email ? `${name} (${email})` : name || email || "Kit account";
  return { account };
}

/**
 * Validate a proxied Kit v4 API request synchronously.
 * Reads and unscheduled private broadcast drafts are always open (normalizing
 * `send_at: null` and `public: false`); other writes require `allowFullEdits`
 * and match an explicit allowlist. Query strings on writes are always refused.
 */
export function checkKitRequest(
  req: Pick<WorkspaceProxyRequest, "method" | "path" | "search" | "contentType" | "body">,
  allowFullEdits: boolean,
): WorkspaceProxyCheckResult {
  const method = req.method.toUpperCase();
  if (!ALLOWED_METHODS.has(method)) {
    return "That HTTP method isn't allowed through the Kit proxy.";
  }
  if (method === "GET" || method === "HEAD") {
    return null;
  }
  if (req.search) {
    return "Query parameters are not allowed on Kit write requests.";
  }

  const isDraftBroadcastWrite =
    (method === "POST" && req.path === "broadcasts") ||
    (method === "PUT" && /^broadcasts\/\d+$/.test(req.path));

  if (isDraftBroadcastWrite) {
    if (!req.contentType?.toLowerCase().startsWith("application/json")) {
      return "Kit broadcast drafts must be sent as application/json.";
    }
    if (!req.body?.length) {
      return "Kit broadcast draft body cannot be empty.";
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(req.body.toString("utf8"));
    } catch {
      return "Kit broadcast draft body must be valid JSON.";
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return "Kit broadcast draft body must be a JSON object.";
    }
    const obj = parsed as Record<string, unknown>;
    if ("send_at" in obj && obj.send_at !== null) {
      return "Kit broadcast scheduling and live sends (send_at) are blocked by the proxy. Review and schedule broadcasts in Kit.";
    }
    if ("public" in obj && obj.public !== false && obj.public !== null) {
      return "Kit public newsletter feed publishing (public: true) is blocked by the proxy. Review and publish broadcasts in Kit.";
    }
    return {
      body: Buffer.from(JSON.stringify({ ...obj, send_at: null, public: false }), "utf8"),
    };
  }

  if (!allowFullEdits) {
    return 'Kit full edits are disabled (currently read + draft broadcasts only). An admin can turn on "Allow full edits (no broadcast sends)" under Settings → General → Shared connections → Kit.';
  }

  if (FULL_EDIT_ROUTES.some((r) => r.method === method && r.pattern.test(req.path))) {
    return null;
  }
  return "That Kit endpoint or method isn't allowed through the session proxy.";
}

async function checkDraftBroadcastTarget(
  base: string,
  values: Record<string, string> | undefined,
  path: string,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  const apiKey = values?.apiKey?.trim();
  if (!apiKey) return "Kit credentials are missing. Ask an admin to reconnect Kit in Settings.";
  let res: Response;
  try {
    res = await fetchImpl(`${base}/${path}`, {
      headers: { "x-kit-api-key": apiKey, accept: "application/json", "user-agent": "stranger-agents" },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return "Couldn't verify the target broadcast in Kit. Try again.";
  }
  if (res.status === 404) return "That Kit broadcast was not found.";
  if (!res.ok) return `Couldn't verify the target broadcast in Kit (${res.status}).`;
  const data = (await res.json().catch(() => null)) as {
    broadcast?: { send_at?: unknown; published_at?: unknown; status?: unknown };
  } | null;
  const b = data?.broadcast;
  if (!b) return "Couldn't read the target broadcast state from Kit.";
  const status = typeof b.status === "string" ? b.status : "";
  if (
    status !== "draft" ||
    (b.send_at !== null && b.send_at !== undefined) ||
    (b.published_at !== null && b.published_at !== undefined)
  ) {
    return `That Kit broadcast is already ${status || "scheduled or published"} and cannot be edited through the proxy.`;
  }
  return null;
}

export function kitConnectionSummary(_values: Record<string, string>, settings?: Record<string, string>): string {
  return settings?.allowFullEdits === "true"
    ? "Access: Full edits (broadcast sends blocked)"
    : "Access: Read + draft broadcasts only";
}

export function kitSharedForm(base: string = kitApiBase(), fetchImpl: typeof fetch = fetch): PluginSharedSecretForm {
  return {
    plugin: "kit",
    proxyId: "kit",
    label: "Kit",
    description: "Connect your Kit v4 API key once as an admin. Opted-in workspaces read campaigns, subscribers, tags, segments, and stats and draft broadcasts through $AGENTS_KIT_API without seeing the key; broadcast sends stay blocked.",
    helpUrl: "https://developers.kit.com/api-reference/overview",
    helpLabel: "Kit v4 API docs",
    fields: [{ key: "apiKey", label: "Kit v4 API key", secret: true }],
    settings: [
      {
        key: "allowFullEdits",
        label: "Allow full edits (no broadcast sends)",
        description: "Lets agents manage subscribers, tags, sequence and form enrollments, and custom fields. Broadcast scheduling, broadcast sends, broadcast/tag/custom-field deletes, and webhooks stay blocked. Note: enrolling subscribers in sequences or forms, or adding tags, can trigger automated Kit sequence/automation emails.",
        type: "toggle",
        defaultValue: "false",
      },
    ],
    test: (values) => testKit(values, fetchImpl, base),
    summary: kitConnectionSummary,
  };
}

export function kitRemoveOnlySharedForm(): PluginSharedSecretForm {
  return {
    plugin: "kit",
    proxyId: "kit",
    label: "Kit",
    description: "Kit shared connections are turned off here. Remove to delete the saved API key.",
    fields: [],
    removeOnly: true,
  };
}

export function kitWorkspaceProxy(base: string = kitApiBase(), fetchImpl: typeof fetch = fetch): PluginWorkspaceProxy {
  return {
    id: "kit",
    label: "Kit",
    sharedSecretPlugin: "kit",
    upstream: base,
    headers: ({ values }) => ({ "x-kit-api-key": values?.apiKey ?? "" }),
    check: async (req) => {
      const mode = req.settings?.allowFullEdits === "true" ? "edits" : "drafts";
      const auditBlocked = (msg: string) => {
        if (req.method !== "GET" && req.method !== "HEAD") {
          console.info(`[kit-audit] user=${req.email} thread=${req.threadId} workspace=${req.workspaceId} mode=${mode} BLOCKED ${req.method} ${req.path} -> 403 (${msg})`);
        }
        return msg;
      };
      const result = checkKitRequest(req, mode === "edits");
      if (typeof result === "string") return auditBlocked(result);
      if (req.method.toUpperCase() === "PUT" && /^broadcasts\/\d+$/.test(req.path)) {
        const targetRefusal = await checkDraftBroadcastTarget(base, req.values, req.path, fetchImpl);
        if (targetRefusal) return auditBlocked(targetRefusal);
      }
      return result;
    },
    onResult: (req, status) => {
      if (req.method === "GET" || req.method === "HEAD") return;
      const mode = req.settings?.allowFullEdits === "true" ? "edits" : "drafts";
      console.info(`[kit-audit] user=${req.email} thread=${req.threadId} workspace=${req.workspaceId} mode=${mode} ${req.method} ${req.path} -> ${status}`);
    },
  };
}

const kitPlugin: StrangerAgentsPlugin = {
  name: "kit",
  label: "Kit",
  description: "Admin-managed shared Kit.com v4 connection with drafts-only vs full-edits (no live sends) mode toggle",

  register() {
    const base = kitApiBase();
    const sharedForm = kitSharedForm(base);
    const removeOnly = kitRemoveOnlySharedForm();
    addFilter("settings:sharedSecrets", (list: PluginSharedSecretForm[]) => [
      ...list,
      isFeatureEnabled("sessions.connections") ? sharedForm : removeOnly,
    ]);
    if (isFeatureEnabled("sessions.connections")) {
      const proxy = kitWorkspaceProxy(base);
      addFilter("sessions:proxies", (list: PluginWorkspaceProxy[]) => [...list, proxy]);
    }
  },
};

export default kitPlugin;
