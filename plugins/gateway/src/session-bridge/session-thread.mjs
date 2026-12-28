import { isAndroidThread } from "./android-thread.mjs";

export const SLACK_WORKSPACE_ID = /^T[A-Z0-9]{1,31}$/;
export const SLACK_DM_CHANNEL_ID = /^D[A-Z0-9]{1,31}$/;
export const SLACK_MESSAGE_TS = /^\d{10,}(?:\.\d{1,6})?$/;

/** A canonical Slack DM or Android thread as `{ workspaceId, channelId, threadTs }`, or throws `new errorClass(code, message)`. */
export function canonicalSessionThread(thread, errorClass, code, message) {
  if (!isAndroidThread(thread) && (!thread || !SLACK_WORKSPACE_ID.test(thread.workspaceId ?? "")
    || !SLACK_DM_CHANNEL_ID.test(thread.channelId ?? "") || !SLACK_MESSAGE_TS.test(thread.threadTs ?? ""))) {
    throw new errorClass(code, message);
  }
  return { workspaceId: thread.workspaceId, channelId: thread.channelId, threadTs: thread.threadTs };
}
