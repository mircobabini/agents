/**
 * Conversation resource scope.
 *
 * A deployment can serve several projects from one gateway, each with its own
 * channels and its own external resources. Without a scope, a tool argument is
 * the only thing deciding which resource is touched, and the model picks it
 * from the conversation — so a request phrased as "open an issue on the theme
 * repo" can land on whichever repository looked familiar, including one that
 * belongs to a different project.
 *
 * This resolves an optional per-conversation scope from platform metadata
 * alone (workspace, channel id or channel name) and lets tools check a
 * resource value against it before acting. It reads nothing from the message
 * text: no natural-language matching, no deployment vocabulary in the
 * framework.
 *
 * deployment.yaml:
 *
 *   scopes:
 *     enabled: true
 *     default: open            # open (no restriction) | deny
 *     rules:
 *       - id: project-alpha
 *         workspace: T_TEST_001   # required when `channels` lists names
 *         channels: [C_TEST_001, "#project-alpha"]
 *         resources:
 *           github.repo: ["acme/alpha-*", "acme/alpha-api"]
 *       - id: project-beta
 *         channels: [C_TEST_002]
 *         resources:
 *           github.repo: []    # this project has no repository
 *
 * A `channels` entry written with a leading `#` is a channel *name*, matched
 * against `context.channelName`; every other entry is a channel *id*, matched
 * against `context.channelId`. Ids are matched first across all rules and
 * names only as a fallback, so a channel is never resolved by its name while
 * its id points at a different rule.
 *
 * Channel names are unique per workspace, not per gateway, so a rule that
 * lists names must also declare the `workspace` it belongs to; a rule that
 * declares one applies only inside it. `validateScopesConfig` enforces this at
 * config load.
 *
 * Disabled by default: a deployment without a `scopes` block behaves exactly
 * as before.
 */

/** Namespaces the framework itself checks. A typo in one of these is a config error. */
const CORE_RESOURCES = new Set(["github.repo"]);

const RESOURCE_NAMESPACE = /^[a-z0-9][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)+$/;

function normalize(value) {
  return String(value ?? "").trim().toLowerCase();
}

function normalizeChannel(value) {
  return normalize(value).replace(/^#/, "");
}

/**
 * Glob match for one resource value.
 *
 * `*` stands for any run of characters *within* one `/`-separated segment. It
 * deliberately does not cross a separator: `acme/alpha-*` must not match
 * `acme/alpha-web/../../acme/beta-web`, which URL normalization downstream
 * would resolve to a repository in another scope.
 */
export function patternMatches(pattern, value) {
  const normalized = normalize(pattern);
  if (!normalized) return false;
  if (!normalized.includes("*")) return normalized === value;
  const escaped = normalized
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[^/]*");
  return new RegExp(`^${escaped}$`).test(value);
}

function ruleAppliesToWorkspace(rule, context) {
  if (!rule.workspace) return true;
  return normalize(rule.workspace) === normalize(context.workspace);
}

function splitChannels(rule) {
  const ids = [];
  const names = [];
  for (const entry of rule.channels || []) {
    const raw = String(entry ?? "").trim();
    if (raw.startsWith("#")) names.push(normalizeChannel(raw));
    else if (raw) ids.push(normalize(raw));
  }
  return { ids, names };
}

function toScope(rule) {
  return { mode: "scoped", id: rule.id, resources: rule.resources || {} };
}

/**
 * The scope for this turn, from platform metadata alone.
 *
 * Returns one of:
 *   { mode: "open" }                        no restriction
 *   { mode: "scoped", id, resources }       a rule matched this channel
 *   { mode: "deny", channel }               no rule matched and default is deny
 */
export function resolveConversationScope(deployment, context = {}) {
  const config = deployment?.scopes;
  if (!config?.enabled) return { mode: "open" };

  const rules = (config.rules || []).filter((rule) => ruleAppliesToWorkspace(rule, context));
  const channelId = normalize(context.channelId);
  const channelName = normalizeChannel(context.channelName);

  // Ids are globally unique, names are not: resolve by id across every rule
  // before considering any name, so a name never wins over the real channel.
  if (channelId) {
    for (const rule of rules) {
      if (splitChannels(rule).ids.includes(channelId)) return toScope(rule);
    }
  }
  if (channelName) {
    for (const rule of rules) {
      if (splitChannels(rule).names.includes(channelName)) return toScope(rule);
    }
  }

  if (normalize(config.default) === "deny") {
    return { mode: "deny", channel: channelName || channelId };
  }
  return { mode: "open" };
}

/**
 * Check one resource value against the turn's scope.
 *
 * `resource` is a namespace such as "github.repo"; `value` is the concrete
 * identifier a tool is about to act on. A namespace the matched rule does not
 * mention is unrestricted, so adding a scope never silently disables tools the
 * deployment did not intend to scope — `validateScopesConfig` is what keeps a
 * mistyped namespace from reaching that path.
 *
 * Returns { ok: true } or { ok: false, message } — the message is written for
 * the model, and says what is in scope instead of only refusing.
 */
export function checkResourceInScope({ deployment, context, resource, value }) {
  const scope = resolveConversationScope(deployment, context);
  if (scope.mode === "open") return { ok: true, scope };

  const where = normalizeChannel(context?.channelName) || normalize(context?.channelId) || "this conversation";

  if (scope.mode === "deny") {
    return {
      ok: false,
      scope,
      message:
        `${resource} is out of scope in ${where}: this conversation has no configured scope and the deployment `
        + "default is to deny. Ask which one applies instead of choosing one.",
    };
  }

  const wanted = normalize(resource);
  const entry = Object.entries(scope.resources || {}).find(([key]) => normalize(key) === wanted);
  if (!entry) return { ok: true, scope };
  const allowed = entry[1];

  if (!allowed.length) {
    return {
      ok: false,
      scope,
      message: `${scope.id} has no ${resource} in scope. Say so rather than using another scope's ${resource}.`,
    };
  }

  const normalizedValue = normalize(value);
  if (allowed.some((pattern) => patternMatches(pattern, normalizedValue))) return { ok: true, scope };

  return {
    ok: false,
    scope,
    message:
      `${value} is out of scope in ${where}. This conversation is scoped to ${scope.id}, whose ${resource} `
      + `values are: ${allowed.join(", ")}. Do not substitute a different one: if the right value is missing, say so and ask.`,
  };
}

/**
 * Validate the `scopes` block at config load.
 *
 * A scope is a control, so a malformed one must not degrade into "no
 * restriction": a mistyped `default`, a namespace key that no tool will ever
 * look up, or a pattern list that is not a list all fail startup rather than
 * silently granting unrestricted access to the channels they were meant to
 * confine.
 *
 * Throws on the first problem, naming the path. No-ops when there is no
 * `scopes` block.
 */
export function validateScopesConfig(config, { where = "deployment config" } = {}) {
  const scopes = config?.scopes;
  if (scopes === undefined || scopes === null) return;

  const fail = (message) => { throw new Error(`Invalid scopes config in ${where}: ${message}`); };

  if (typeof scopes !== "object" || Array.isArray(scopes)) fail("`scopes` must be a mapping.");
  if (scopes.enabled !== undefined && typeof scopes.enabled !== "boolean") {
    fail("`scopes.enabled` must be true or false.");
  }
  if (scopes.default !== undefined && !["open", "deny"].includes(normalize(scopes.default))) {
    fail(`\`scopes.default\` must be "open" or "deny", got "${scopes.default}".`);
  }
  if (scopes.rules !== undefined && !Array.isArray(scopes.rules)) fail("`scopes.rules` must be a list.");

  const seen = new Set();
  (scopes.rules || []).forEach((rule, index) => {
    const at = `scopes.rules[${index}]`;
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) fail(`${at} must be a mapping.`);
    if (typeof rule.id !== "string" || !rule.id.trim()) fail(`${at}.id is required and must be a non-empty string.`);
    if (seen.has(rule.id)) fail(`${at}.id "${rule.id}" is used by more than one rule.`);
    seen.add(rule.id);

    if (rule.workspace !== undefined && (typeof rule.workspace !== "string" || !rule.workspace.trim())) {
      fail(`${at}.workspace must be a non-empty string when present.`);
    }
    if (!Array.isArray(rule.channels) || !rule.channels.length) {
      fail(`${at}.channels must be a non-empty list.`);
    }
    for (const entry of rule.channels) {
      if (typeof entry !== "string" || !entry.trim() || entry.trim() === "#") {
        fail(`${at}.channels entries must be non-empty strings (an id, or a name written as "#name").`);
      }
    }
    // Channel names are unique per workspace only, so an unqualified name rule
    // would capture a same-named channel in every workspace this gateway serves.
    if (splitChannels(rule).names.length && !rule.workspace) {
      fail(`${at} lists channel names, so it must declare \`workspace\`: names are unique per workspace, not per gateway.`);
    }

    if (rule.resources !== undefined) {
      if (!rule.resources || typeof rule.resources !== "object" || Array.isArray(rule.resources)) {
        fail(`${at}.resources must be a mapping of namespace to a list of patterns.`);
      }
      for (const [namespace, patterns] of Object.entries(rule.resources)) {
        const key = normalize(namespace);
        if (!RESOURCE_NAMESPACE.test(key)) {
          fail(`${at}.resources has namespace "${namespace}", which is not a dotted lowercase name such as "github.repo".`);
        }
        // Core owns the namespaces it checks, so it can reject a typo in one
        // ("github.repos") that would otherwise never be looked up. A plugin's
        // own namespace is only checked for shape.
        if (key.startsWith("github.") && !CORE_RESOURCES.has(key)) {
          fail(`${at}.resources has unknown namespace "${namespace}". Known: ${[...CORE_RESOURCES].join(", ")}.`);
        }
        if (!Array.isArray(patterns)) {
          fail(`${at}.resources["${namespace}"] must be a list of patterns ([] means the scope has none).`);
        }
        for (const pattern of patterns) {
          if (typeof pattern !== "string" || !pattern.trim()) {
            fail(`${at}.resources["${namespace}"] entries must be non-empty strings.`);
          }
        }
      }
    }
  });
}
