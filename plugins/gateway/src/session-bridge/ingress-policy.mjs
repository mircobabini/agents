import { ANDROID_CHANNEL_ID, ANDROID_MESSAGE_ID, ANDROID_THREAD_ID, ANDROID_USER_ID, ANDROID_WORKSPACE_ID } from "./android-thread.mjs";
import { SLACK_DM_CHANNEL_ID, SLACK_MESSAGE_TS, SLACK_WORKSPACE_ID } from "./session-thread.mjs";

const SLACK_USER_ID = /^[UW][A-Z0-9]{1,31}$/;
const SESSION_HANDLE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export class SessionIngressPolicyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SessionIngressPolicyError";
    this.code = code;
  }
}

export function normalizeTrustedSlackUserIds(userIds, { pattern = SLACK_USER_ID } = {}) {
  if (!Array.isArray(userIds)) {
    throw new SessionIngressPolicyError(
      "INVALID_TRUSTED_USER_IDS",
      "trusted Slack user IDs must be an array",
    );
  }

  const normalized = new Set();
  for (const userId of userIds) {
    if (typeof userId !== "string" || !pattern.test(userId)) {
      throw new SessionIngressPolicyError(
        "INVALID_TRUSTED_USER_ID",
        "trusted Slack identities must be canonical user IDs",
      );
    }
    normalized.add(userId);
  }
  return normalized;
}

export function buildConversationKey({ platform, workspaceId, channelId, threadId } = {}) {
  for (const [name, value] of Object.entries({ platform, workspaceId, channelId, threadId })) {
    if (typeof value !== "string" || value.length === 0 || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new SessionIngressPolicyError("INVALID_CONVERSATION_KEY", `${name} is invalid`);
    }
  }
  return [platform, workspaceId, channelId, threadId]
    .map((value) => encodeURIComponent(value))
    .join(":");
}

export function buildSlackDmConversation(event = {}) {
  requireSlackId(event.workspaceId, SLACK_WORKSPACE_ID, "workspaceId");
  requireSlackId(event.channelId, SLACK_DM_CHANNEL_ID, "channelId");
  requireSlackId(event.userId, SLACK_USER_ID, "userId");
  requireSlackId(event.ts, SLACK_MESSAGE_TS, "ts");
  if (event.threadTs != null) {
    requireSlackId(event.threadTs, SLACK_MESSAGE_TS, "threadTs");
  }
  if (event.isDm !== true) {
    throw new SessionIngressPolicyError("DM_ONLY", "session bridge ingress is limited to direct messages");
  }

  return {
    platform: "slack",
    scope: "dm_thread",
    workspaceId: event.workspaceId,
    channelId: event.channelId,
    threadId: event.threadTs || event.ts,
  };
}

// Android app threads: one fixed workspace/channel pair, the app thread id as
// the thread key, and an android:<person> actor resolved from the shared secret.
export function buildAndroidThreadConversation(event = {}) {
  if (event.workspaceId !== ANDROID_WORKSPACE_ID || event.channelId !== ANDROID_CHANNEL_ID) {
    throw new SessionIngressPolicyError("INVALID_ANDROID_EVENT", "android ingress must use the android thread namespace");
  }
  requireSlackId(event.threadTs, ANDROID_THREAD_ID, "threadTs");
  requireSlackId(event.ts, ANDROID_MESSAGE_ID, "ts");
  requireSlackId(event.userId, ANDROID_USER_ID, "userId");
  if (event.isDm !== true) {
    throw new SessionIngressPolicyError("DM_ONLY", "session bridge ingress is limited to private threads");
  }
  return {
    platform: "android",
    scope: "app_thread",
    workspaceId: ANDROID_WORKSPACE_ID,
    channelId: ANDROID_CHANNEL_ID,
    threadId: event.threadTs,
  };
}

export function isAndroidEvent(event) {
  return event?.workspaceId === ANDROID_WORKSPACE_ID || event?.channelId === ANDROID_CHANNEL_ID;
}

export function parseSessionControl(text) {
  const source = typeof text === "string" ? text.trim() : "";
  if (!source) return null;

  if (/^stop!?$/i.test(source)) return { kind: "stop" };

  const queued = /^(queue|btw)(?:\s+([\s\S]*))?$/i.exec(source);
  if (queued) {
    const value = queued[2]?.trim();
    if (!value) {
      return {
        kind: "invalid_control",
        code: "CONTROL_TEXT_REQUIRED",
        control: queued[1].toLowerCase(),
      };
    }
    return { kind: queued[1].toLowerCase(), text: value };
  }

  if (!/^!session(?:\s|$)/i.test(source) && !/^session\s+(list|load|detach|status|publish)(?:\s|$)/i.test(source)) return null;
  const command = /^!?session\s+(list|detach|status)\s*$/i.exec(source);
  if (command) return { kind: "session", operation: command[1].toLowerCase() };

  const publish = /^!?session\s+publish\s+([^\r\n]+)$/i.exec(source);
  if (publish) return { kind: "session", operation: "publish", filename: publish[1].trim() };

  const load = /^!?session\s+load\s+(\S+)\s*$/i.exec(source);
  if (load) {
    if (!SESSION_HANDLE.test(load[1])) {
      return { kind: "invalid_control", code: "INVALID_SESSION_HANDLE", control: "load" };
    }
    return { kind: "session", operation: "load", handle: load[1] };
  }

  return { kind: "invalid_control", code: "INVALID_SESSION_COMMAND", control: "session" };
}

/**
 * Classify a normalized Slack message before normal model or attachment work.
 * `canonicalAdmin` must come from the platform's verified identity path; names
 * and email addresses are deliberately absent from this interface.
 */
export function classifySessionIngress({
  enabled = false,
  trustedSlackUserIds = [],
  canonicalAdmin = false,
  event = {},
  binding = null,
} = {}) {
  if (enabled !== true) return normalDecision();

  const control = parseSessionControl(event.text);
  if (!binding && isNativeOnlyControl(control)) return normalDecision();
  if (!binding && !control) return normalDecision();
  // Unbound session commands from non-admins are ordinary chat, not a notice.
  if (!binding && canonicalAdmin !== true) return normalDecision();

  let trustedIds;
  try {
    trustedIds = normalizeTrustedSlackUserIds(trustedSlackUserIds, { pattern: isAndroidEvent(event) ? ANDROID_USER_ID : SLACK_USER_ID });
  } catch (error) {
    return rejectDecision(error.code ?? "INVALID_POLICY");
  }

  let conversation;
  try {
    conversation = isAndroidEvent(event) ? buildAndroidThreadConversation(event) : buildSlackDmConversation(event);
  } catch (error) {
    return rejectDecision(error.code ?? "INVALID_SLACK_EVENT");
  }

  const conversationKey = buildConversationKey(conversation);
  if (canonicalAdmin !== true || !trustedIds.has(event.userId)) {
    return rejectDecision("UNAUTHORIZED", { conversation, conversationKey });
  }

  if (binding) {
    const bindingError = validateBinding(binding, conversation, conversationKey);
    if (bindingError) {
      return rejectDecision(bindingError, { conversation, conversationKey });
    }
  }

  if (control?.kind === "invalid_control") {
    return rejectDecision(control.code, { conversation, conversationKey });
  }

  if (control?.kind === "session") {
    return sessionDecision(control, conversation, conversationKey, binding);
  }

  if (control) {
    if (!binding) {
      return rejectDecision("SESSION_NOT_BOUND", { conversation, conversationKey });
    }
    return sessionDecision(control, conversation, conversationKey, binding);
  }

  if (!binding) return normalDecision();

  const attachmentCount = Array.isArray(event.attachments) ? event.attachments.length : 0;
  const text = typeof event.text === "string" ? event.text : "";
  if (text.trim().length === 0 && attachmentCount === 0) {
    return rejectDecision("EMPTY_MESSAGE", { conversation, conversationKey });
  }

  return sessionDecision(
    {
      kind: "message",
      text,
      attachmentCount,
      attachmentOnly: text.trim().length === 0 && attachmentCount > 0,
    },
    conversation,
    conversationKey,
    binding,
  );
}

function isNativeOnlyControl(control) {
  if (!control) return false;
  if (["stop", "queue", "btw"].includes(control.kind)) return true;
  return control.kind === "invalid_control" && ["queue", "btw"].includes(control.control);
}

function validateBinding(binding, conversation, conversationKey) {
  if (!binding || typeof binding !== "object" || Array.isArray(binding)) return "INVALID_BINDING";
  if (!binding.conversation || typeof binding.conversation !== "object") return "INVALID_BINDING";
  let boundKey;
  try {
    boundKey = buildConversationKey(binding.conversation);
  } catch {
    return "INVALID_BINDING";
  }
  if (boundKey !== conversationKey || binding.conversation.scope !== conversation.scope) {
    return "BINDING_MISMATCH";
  }
  return null;
}

function requireSlackId(value, pattern, field) {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new SessionIngressPolicyError("INVALID_SLACK_EVENT", `${field} is not a canonical Slack ID`);
  }
}

function normalDecision() {
  return { disposition: "normal" };
}

function rejectDecision(code, context = {}) {
  return { disposition: "reject", code, ...context };
}

function sessionDecision(action, conversation, conversationKey, binding) {
  return {
    disposition: "session",
    action,
    conversation,
    conversationKey,
    binding,
  };
}
