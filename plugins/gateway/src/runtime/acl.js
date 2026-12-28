function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clone(value) {
  if (Array.isArray(value)) return [...value];
  if (isObject(value)) return { ...value };
  return value;
}

export function mergeConfigs(base = {}, override = {}) {
  const result = { ...base };
  for (const [key, value] of Object.entries(override || {})) {
    if (Array.isArray(value)) {
      result[key] = [...value];
      continue;
    }
    if (isObject(value) && isObject(base?.[key])) {
      result[key] = mergeConfigs(base[key], value);
      continue;
    }
    result[key] = clone(value);
  }
  return result;
}

export function resolveAcl({ deployment, context, profileName, profile }) {
  const acl = deployment.acl || {};
  const resolved = mergeConfigs(
    mergeConfigs(acl.defaults || {}, acl.permission_levels?.[context.permissionLevel] || {}),
    acl.profiles?.[profileName] || {},
  );

  // Workspace-scoped verification override: lets a whole Slack workspace turn
  // the claims-verification pass on/off regardless of the user's profile. Only
  // the `verification` key merges here — default_group/members stay private to
  // profile resolution (resolve-profile.js).
  const wsVerification = acl.workspaces?.[context.workspace]?.verification;
  if (wsVerification && typeof wsVerification === "object") {
    resolved.verification = mergeConfigs(resolved.verification || {}, wsVerification);
  }

  const wsReviewPasses = acl.workspaces?.[context.workspace]?.review_passes;
  if (isObject(wsReviewPasses)) {
    resolved.review_passes = mergeConfigs(resolved.review_passes || {}, wsReviewPasses);
  }

  const wsModelPolicyOverrides = acl.workspaces?.[context.workspace]?.model_policy_overrides;
  if (isObject(wsModelPolicyOverrides)) {
    resolved.model_policy_overrides = mergeConfigs(resolved.model_policy_overrides || {}, wsModelPolicyOverrides);
  }

  const wsLanguage = acl.workspaces?.[context.workspace]?.language;
  if (isObject(wsLanguage)) {
    resolved.language = mergeConfigs(resolved.language || {}, wsLanguage);
  }

  if (!resolved.model?.selected_policy && profile?.model_policy) {
    resolved.model = {
      ...(resolved.model || {}),
      selected_policy: profile.model_policy,
    };
  }

  if (typeof resolved.tools?.enabled !== "boolean") {
    resolved.tools = {
      ...(resolved.tools || {}),
      enabled: Boolean(profile?.can_use_tools),
    };
  }

  if (!Array.isArray(resolved.tools?.allow)) {
    resolved.tools = {
      ...(resolved.tools || {}),
      allow: [],
    };
  }

  if (!Array.isArray(resolved.tools?.deny)) {
    resolved.tools = {
      ...(resolved.tools || {}),
      deny: [],
    };
  }

  // Deny-only, so a conversation type can narrow a profile but never widen it.
  const visibility = context.channelVisibility || "public";
  const scopedDeny = acl.workspaces?.[context.workspace]?.channel_types?.[visibility]?.deny_tools;
  if (Array.isArray(scopedDeny) && scopedDeny.length) {
    resolved.tools = {
      ...resolved.tools,
      deny: [...resolved.tools.deny, ...scopedDeny],
    };
  }

  return resolved;
}

// No acl.workspaces.<ws>.dms.allowed_profiles means anyone may DM; admins always may.
export function isDmAllowed(deployment, workspace, resolution) {
  const allowed = deployment?.acl?.workspaces?.[workspace]?.dms?.allowed_profiles;
  if (!Array.isArray(allowed)) return true;
  if (resolution?.permissionLevel === "admin") return true;
  return allowed.includes(resolution?.profileName);
}

// No acl.workspaces.<ws>.model_footer_channels means the model/tier footer shows everywhere; DMs never match a list.
export function isModelFooterChannel(deployment, context = {}) {
  const channels = deployment?.acl?.workspaces?.[context.workspace]?.model_footer_channels;
  if (!Array.isArray(channels)) return true;
  if (context.isDM) return false;
  return channels
    .map((channel) => String(channel || "").replace(/^#/, ""))
    .some((channel) => channel && (channel === context.channelName || channel === context.channelId));
}

// Maps a Slack channel_type to the conversation types channel_types keys on.
export function slackChannelVisibility(channelType) {
  if (channelType === "im") return "dm";
  if (channelType === "mpim") return "group_dm";
  if (channelType === "group" || channelType === "private_channel") return "private";
  return "public";
}

export function resolveAllowedModelPolicy({ deployment, profile, acl }) {
  const defaultPolicy = deployment.profiles?.defaults?.chat?.model_policy;
  const requestedPolicy = acl?.model?.selected_policy || profile?.model_policy || defaultPolicy;
  const allowedPolicies = acl?.model?.allowed_policies || [];

  if (!allowedPolicies.length) return requestedPolicy;
  if (requestedPolicy && allowedPolicies.includes(requestedPolicy)) return requestedPolicy;
  return allowedPolicies[0] || requestedPolicy;
}

export function isToolAllowed(toolName, acl) {
  if (!acl?.tools?.enabled) return false;

  const denied = new Set(acl.tools?.deny || []);
  if (denied.has("*") || denied.has(toolName)) return false;

  const allowed = acl.tools?.allow || [];
  if (!allowed.length) return false;
  if (allowed.includes("*") || allowed.includes(toolName)) return true;
  return false;
}

