// Bridge identity shape for companion Android app threads. These keys share the
// Slack-named binding columns but are only valid as a complete android tuple.
export const ANDROID_WORKSPACE_ID = 'android';
export const ANDROID_CHANNEL_ID = 'android';
export const ANDROID_THREAD_ID = /^t_[A-Za-z0-9_-]{6,64}$/;
export const ANDROID_MESSAGE_ID = /^(?:m|tool)_[A-Za-z0-9_-]{6,64}$/;
export const ANDROID_USER_ID = /^android:[A-Za-z0-9_-]{1,64}$/;

export function isAndroidThread(thread) {
  return thread?.workspaceId === ANDROID_WORKSPACE_ID
    && thread?.channelId === ANDROID_CHANNEL_ID
    && ANDROID_THREAD_ID.test(thread?.threadTs ?? '');
}

// True when any key claims the android namespace, valid or not.
export function claimsAndroid(thread) {
  return thread?.workspaceId === ANDROID_WORKSPACE_ID || thread?.channelId === ANDROID_CHANNEL_ID;
}

export function androidThread(threadId) {
  return { workspaceId: ANDROID_WORKSPACE_ID, channelId: ANDROID_CHANNEL_ID, threadTs: threadId };
}

export function androidUserId(personId) {
  return `android:${personId}`;
}
