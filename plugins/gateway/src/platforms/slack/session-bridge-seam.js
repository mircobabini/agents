import { SLACK_MESSAGE_TS } from "../../session-bridge/session-thread.mjs";
const GENERIC_BRIDGE_ERROR = "The live session bridge could not process that message. Nothing was sent to the regular assistant runtime.";

export function resolveSessionBridgeIdentity(deployment, workspace, userId) {
  const people = deployment?.people;
  if (!people || typeof people !== "object" || typeof userId !== "string") {
    return { userId, personId: null, canonicalAdmin: false, source: null };
  }
  for (const [personId, person] of Object.entries(people)) {
    if (personId === "admins" || personId === "slack_users") continue;
    if (!person || typeof person !== "object") continue;
    if (person.admin === true && person.slack_ids?.[workspace] === userId) {
      return { userId, personId, canonicalAdmin: true, source: "people.slack_ids" };
    }
  }
  return { userId, personId: null, canonicalAdmin: false, source: null };
}

export function normalizeSlackBridgeEvent(event, { workspaceId, isDm } = {}) {
  return {
    workspaceId,
    channelId: event?.channel,
    ts: event?.ts,
    threadTs: event?.thread_ts || event?.ts,
    userId: event?.user,
    text: typeof event?.text === "string" ? event.text : "",
    isDm: isDm === true,
    attachments: normalizeAttachmentDescriptors(event?.files),
  };
}

export function normalizeAttachmentDescriptors(files) {
  if (!Array.isArray(files)) return [];
  return files.map((file) => ({
    providerFileId: file?.id,
    filename: file?.name || file?.title,
    mime: file?.mimetype,
    size: file?.size,
  }));
}

export function createSlackBridgeIo(client, { channelId, threadTs, botUserId } = {}) {
  const ownedMessageIds = new Set();
  return {
    async postMessage({ text, blocks } = {}) {
      const posted = await client.chat.postMessage({
        channel: channelId,
        thread_ts: threadTs,
        text,
        ...(blocks === undefined ? {} : { blocks }),
        mrkdwn: false,
        unfurl_links: false,
        unfurl_media: false,
      });
      if (typeof posted?.ts === "string") ownedMessageIds.add(posted.ts);
      return posted;
    },
    async adoptMessage({ ts } = {}) {
      if (!SLACK_MESSAGE_TS.test(ts) || typeof botUserId !== "string" || !botUserId) {
        throw new Error("session bridge update target is invalid");
      }
      const page = await client.conversations.replies({
        channel: channelId,
        ts: threadTs,
        oldest: ts,
        latest: ts,
        inclusive: true,
        limit: 100,
      });
      const message = (page.messages || []).find((candidate) => candidate?.ts === ts);
      const messageThread = message?.thread_ts || message?.ts;
      if (!message || message.user !== botUserId || messageThread !== threadTs) {
        throw new Error("session bridge update target is not an owned message in this thread");
      }
      ownedMessageIds.add(ts);
      return { ts };
    },
    async updateMessage({ ts, text, blocks } = {}) {
      if (!ownedMessageIds.has(ts)) {
        throw new Error("session bridge may update only messages posted through this ingress IO");
      }
      return client.chat.update({
        channel: channelId,
        ts,
        text,
        ...(blocks === undefined ? {} : { blocks }),
        mrkdwn: false,
        unfurl_links: false,
        unfurl_media: false,
      });
    },
  };
}

export async function postSessionBridgeError(io) {
  try {
    await io.postMessage({ text: GENERIC_BRIDGE_ERROR });
  } catch {}
}

export { GENERIC_BRIDGE_ERROR };
