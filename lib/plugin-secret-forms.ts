/**
 * Per-user secret forms (Settings > General), also called personal connections.
 *
 * Which plugins accept a user secret, and the fields each one asks for, come
 * from the plugins themselves through the "settings:userSecrets" filter (see
 * PluginUserSecretForm). Core knows no plugin by name: the plugin-secrets API
 * refuses any plugin that did not register a form. This module only validates
 * what was registered; callers pass applyFilters("settings:userSecrets", []).
 * A form may carry server-only hooks (`test`, `session`, `connect`, `disconnect`); publicUserSecretForm
 * is the shape the browser gets.
 */
import type { PluginSharedSecretForm, PluginSharedSettingDef, PluginUserSecretForm } from "./plugins/types";

export type { PluginSharedSettingDef };

export type PublicUserSecretForm = Omit<PluginUserSecretForm, "test" | "session" | "connect" | "disconnect"> & {
  /** The form has a "Test connection" check. */
  testable?: true;
  /** Sign in with the service instead of typing values: the button label. */
  connectLabel?: string;
  /** Env var a session pane reaches this connection through, when it has session access. */
  sessionEnv?: string;
};

export type PublicSharedSecretForm = Omit<PluginSharedSecretForm, "test" | "connect" | "disconnect" | "summary"> & {
  testable?: true;
  connectLabel?: string;
  sessionEnv?: string;
};

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const FIELD_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SETTING_KEY_RE = /^[A-Za-z0-9_]{1,64}$/;

function isValidForm(form: unknown): form is PluginUserSecretForm {
  const f = form as Partial<PluginUserSecretForm> | null;
  if (!f || typeof f.plugin !== "string" || !PLUGIN_ID_RE.test(f.plugin)) return false;
  if (typeof f.label !== "string" || !f.label.trim()) return false;
  // A sign-in (connect) form saves what the service returns, and a remove-only form saves
  // nothing, so either may ask for nothing.
  const fieldless = isConnect(f.connect) || f.removeOnly === true;
  if (!Array.isArray(f.fields) || (f.fields.length === 0 && !fieldless)) return false;
  const keys = new Set<string>();
  for (const field of f.fields) {
    if (!field || typeof field.key !== "string" || !FIELD_KEY_RE.test(field.key)) return false;
    if (typeof field.label !== "string" || !field.label.trim() || keys.has(field.key)) return false;
    keys.add(field.key);
  }
  return true;
}

function isConnect(c: unknown): boolean {
  const x = c as PluginUserSecretForm["connect"] | null | undefined;
  return !!x && typeof x.label === "string" && !!x.label.trim() && typeof x.authorizeUrl === "function" && typeof x.exchange === "function";
}

/** Shared base validator/cleaner for per-user and shared secret forms. */
function cleanBaseSecretForm(raw: unknown): Omit<PluginUserSecretForm, "session"> | null {
  if (!isValidForm(raw)) return null;
  const form = raw as PluginUserSecretForm;
  const clean: Omit<PluginUserSecretForm, "session"> = {
    plugin: form.plugin,
    label: form.label,
    fields: form.fields.map(({ key, label, secret }) => (secret === false ? { key, label, secret } : { key, label })),
  };
  for (const prop of ["description", "helpUrl", "helpLabel"] as const) {
    if (typeof form[prop] === "string" && form[prop]) clean[prop] = form[prop];
  }
  // Rendered as a link in Settings: plain web URLs only.
  if (clean.helpUrl && !/^https?:\/\//i.test(clean.helpUrl)) delete clean.helpUrl;
  if (typeof form.disconnect === "function") clean.disconnect = form.disconnect;
  // Switched off: keep only what Remove needs.
  if (form.removeOnly === true) {
    clean.removeOnly = true;
    return clean;
  }
  if (typeof form.test === "function") clean.test = form.test;
  if (isConnect(form.connect)) clean.connect = form.connect;
  return clean;
}

/** Drop malformed entries; the first registration per plugin wins. */
export function normalizeUserSecretForms(registered: unknown): PluginUserSecretForm[] {
  const seen = new Set<string>();
  const forms: PluginUserSecretForm[] = [];
  for (const form of Array.isArray(registered) ? registered : []) {
    const base = cleanBaseSecretForm(form);
    if (!base) {
      const plugin = (form as { plugin?: unknown } | null)?.plugin;
      console.warn("[plugin-secrets] Ignoring malformed settings:userSecrets entry", plugin ?? form);
      continue;
    }
    if (seen.has(base.plugin)) continue;
    seen.add(base.plugin);
    const clean: PluginUserSecretForm = { ...base };
    if (!clean.removeOnly) {
      const session = (form as PluginUserSecretForm).session;
      if (session && typeof session.check === "function" && typeof session.headers === "function" && isUpstream(session.upstream)) {
        clean.session = session;
      } else if (session) {
        console.warn("[plugin-secrets] Ignoring session access with no check, headers, or https upstream", clean.plugin);
      }
    }
    forms.push(clean);
  }
  return forms;
}

function cleanSharedSettings(raw: unknown, plugin: string): PluginSharedSettingDef[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    console.warn("[shared-secrets] Ignoring non-array settings for", plugin);
    return undefined;
  }
  const seen = new Set<string>();
  const cleaned: PluginSharedSettingDef[] = [];
  for (const entry of raw) {
    const s = entry as Partial<PluginSharedSettingDef> | null;
    if (!s || typeof s.key !== "string" || !SETTING_KEY_RE.test(s.key) || seen.has(s.key)) {
      console.warn("[shared-secrets] Ignoring invalid or duplicate setting key for", plugin);
      continue;
    }
    if (typeof s.label !== "string" || !s.label.trim()) {
      console.warn("[shared-secrets] Ignoring setting without label for", plugin, s.key);
      continue;
    }
    const description = typeof s.description === "string" && s.description.trim() ? s.description.trim() : undefined;
    if (s.type === "toggle") {
      if (s.defaultValue !== "true" && s.defaultValue !== "false") {
        console.warn("[shared-secrets] Ignoring toggle setting with invalid defaultValue for", plugin, s.key);
        continue;
      }
      seen.add(s.key);
      cleaned.push({ key: s.key, label: s.label.trim(), ...(description ? { description } : {}), type: "toggle", defaultValue: s.defaultValue });
    } else if (s.type === "select") {
      if (!Array.isArray(s.options) || s.options.length === 0) {
        console.warn("[shared-secrets] Ignoring select setting without options for", plugin, s.key);
        continue;
      }
      const optVals = new Set<string>();
      const opts: Array<{ value: string; label: string; description?: string }> = [];
      let validOpts = true;
      for (const opt of s.options) {
        if (!opt || typeof opt.value !== "string" || !opt.value || optVals.has(opt.value) || typeof opt.label !== "string" || !opt.label.trim()) {
          validOpts = false;
          break;
        }
        optVals.add(opt.value);
        const optDesc = typeof opt.description === "string" && opt.description.trim() ? opt.description.trim() : undefined;
        opts.push({ value: opt.value, label: opt.label.trim(), ...(optDesc ? { description: optDesc } : {}) });
      }
      if (!validOpts || typeof s.defaultValue !== "string" || !optVals.has(s.defaultValue)) {
        console.warn("[shared-secrets] Ignoring select setting with invalid options/defaultValue for", plugin, s.key);
        continue;
      }
      seen.add(s.key);
      cleaned.push({ key: s.key, label: s.label.trim(), ...(description ? { description } : {}), type: "select", defaultValue: s.defaultValue, options: opts });
    } else {
      console.warn("[shared-secrets] Ignoring unsupported setting type for", plugin, s.key);
    }
  }
  return cleaned.length ? cleaned : undefined;
}

/** Drop malformed shared-secret entries; the first registration per plugin wins. */
export function normalizeSharedSecretForms(registered: unknown): PluginSharedSecretForm[] {
  const seen = new Set<string>();
  const forms: PluginSharedSecretForm[] = [];
  for (const raw of Array.isArray(registered) ? registered : []) {
    const base = cleanBaseSecretForm(raw);
    if (!base) {
      const plugin = (raw as { plugin?: unknown } | null)?.plugin;
      console.warn("[shared-secrets] Ignoring malformed settings:sharedSecrets entry", plugin ?? raw);
      continue;
    }
    if (seen.has(base.plugin)) continue;
    seen.add(base.plugin);
    const src = raw as PluginSharedSecretForm;
    const clean: PluginSharedSecretForm = { ...base };
    if (typeof src.proxyId === "string" && PLUGIN_ID_RE.test(src.proxyId)) clean.proxyId = src.proxyId;
    if (!clean.removeOnly) {
      if (typeof src.summary === "function") clean.summary = src.summary;
      const settings = cleanSharedSettings(src.settings, clean.plugin);
      if (settings) clean.settings = settings;
    }
    forms.push(clean);
  }
  return forms;
}

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\]|.+\.(localhost|test|local))$/i;

/** https, or http to a local development host. No credentials or fragment in the URL. */
export function isUpstreamUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  let u: URL;
  try { u = new URL(value); } catch { return false; }
  if (u.username || u.password || u.hash || u.search) return false;
  return u.protocol === "https:" || (u.protocol === "http:" && LOCAL_HOST.test(u.hostname));
}

const SERVICE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** One upstream URL, or a non-empty map of service name to upstream URL. */
export function isUpstream(value: unknown): boolean {
  if (typeof value === "string") return isUpstreamUrl(value);
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length > 0 && entries.every(([name, url]) => SERVICE_RE.test(name) && isUpstreamUrl(url));
}

/** The env var a pane reaches `plugin` through: wordpress-blog -> AGENTS_WORDPRESS_BLOG_API. */
export function sessionEnvName(plugin: string): string {
  return `AGENTS_${plugin.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API`;
}

/** What the browser may see of a form: no hooks, just whether it has them. */
export function publicUserSecretForm(form: PluginUserSecretForm): PublicUserSecretForm {
  const { test, session, connect, disconnect: _disconnect, ...rest } = form;
  void _disconnect;
  return {
    ...rest,
    ...(test ? { testable: true as const } : {}),
    ...(connect ? { connectLabel: connect.label } : {}),
    ...(session ? { sessionEnv: sessionEnvName(form.plugin) } : {}),
  };
}

/** What the browser may see of a shared form: no hooks or summary fn, just metadata flags. */
export function publicSharedSecretForm(form: PluginSharedSecretForm): PublicSharedSecretForm {
  const { test, connect, disconnect: _disconnect, summary: _summary, ...rest } = form;
  void _disconnect;
  void _summary;
  return {
    ...rest,
    ...(test ? { testable: true as const } : {}),
    ...(connect ? { connectLabel: connect.label } : {}),
    ...(form.proxyId ? { sessionEnv: sessionEnvName(form.proxyId) } : {}),
  };
}

function isValidSettingValue(def: PluginSharedSettingDef, value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (def.type === "toggle") return value === "true" || value === "false";
  return !!def.options?.some((opt) => opt.value === value);
}

/** Merge stored shared settings with declared defaults, dropping stale or invalid keys. */
export function resolveSharedSettings(
  form: Pick<PluginSharedSecretForm, "settings">,
  stored?: Record<string, string> | null,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const def of form.settings ?? []) {
    const val = stored && isValidSettingValue(def, stored[def.key]) ? stored[def.key] : def.defaultValue;
    out[def.key] = val;
  }
  return out;
}

/** Validate a partial PATCH body against a form's declared shared settings. */
export function collectSharedSettingsPatch(
  form: Pick<PluginSharedSecretForm, "settings">,
  body: unknown,
): { values: Record<string, string>; error?: never } | { error: string; values?: never } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Settings payload must be a JSON object" };
  }
  const defs = new Map((form.settings ?? []).map((s) => [s.key, s]));
  const entries = Object.entries(body as Record<string, unknown>);
  if (entries.length === 0) return { error: "Provide at least one setting to update" };
  const values: Record<string, string> = {};
  for (const [key, raw] of entries) {
    const def = defs.get(key);
    if (!def) return { error: `Unknown setting "${key}"` };
    if (!isValidSettingValue(def, raw)) {
      return { error: `Invalid value for ${def.label}` };
    }
    values[key] = raw;
  }
  return { values };
}

/**
 * Read exactly the fields a form declares from a request body. Every field is
 * required; values are trimmed; undeclared keys are ignored.
 */
export function collectUserSecretValues(
  form: Pick<PluginUserSecretForm, "fields">,
  body: unknown,
): { values: Record<string, string>; error?: never } | { error: string; values?: never } {
  const input = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const values: Record<string, string> = {};
  const missing: string[] = [];
  for (const field of form.fields) {
    const raw = input[field.key];
    const value = typeof raw === "string" ? raw.trim() : "";
    if (value) values[field.key] = value;
    else missing.push(field.label);
  }
  if (missing.length) {
    return { error: `${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} required` };
  }
  return { values };
}

/** Run a form's `test` hook. The error is the hook's message, never the values. */
export async function runUserSecretTest(
  form: Pick<PluginUserSecretForm, "test">,
  values: Record<string, string>,
): Promise<{ account: string } | { error: string }> {
  if (!form.test) return { error: "This connection has no test" };
  try {
    const { account } = await form.test(values);
    return { account: String(account || "").slice(0, 200) || "(unnamed account)" };
  } catch (e) {
    return { error: e instanceof Error && e.message ? e.message.slice(0, 300) : "The connection check failed" };
  }
}

/** Run a form's `disconnect` hook (revoke with the service). Returns a warning, never throws. */
export async function runUserSecretDisconnect(form: Pick<PluginUserSecretForm, "disconnect">, values: Record<string, string> | undefined): Promise<string | null> {
  if (!form.disconnect || !values) return null;
  try {
    await form.disconnect(values);
    return null;
  } catch (e) {
    return e instanceof Error && e.message ? e.message.slice(0, 300) : "Couldn't revoke access with the service";
  }
}
