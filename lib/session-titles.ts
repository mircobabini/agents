/**
 * Titles for harness-session chats: the first real prompt names the chat, and
 * a reset command (/clear, /new, /reset) starts it over.
 */
export function isSessionResetCommand(text: string): boolean {
  return /^\/(clear|new|reset)\s*$/i.test(text.trim());
}

/** A prompt without harness and paste wrappers, whitespace collapsed; other <tags> (code) stay. */
export function stripPromptWrappers(text: string): string {
  return text.replace(/<\/?(?:pasted_content|task-notification|command-[\w-]+|bash-[\w-]+|local-command-[\w-]+|system-reminder)(?:\s[^>]*)?>/gi, " ").replace(/\s+/g, " ").trim();
}

/** The chat title for a prompt, or null when the prompt can't name it (empty or a slash command). */
export function sessionTitleFrom(text: string): string | null {
  const clean = stripPromptWrappers(text);
  if (!clean || clean.startsWith("/")) return null;
  return clean.length > 60 ? `${clean.slice(0, 59)}…` : clean;
}

/**
 * The title change a prompt causes, or null for none. Reset commands drop any
 * title the user didn't set by hand; the next prompt titles an untitled chat.
 */
export function sessionTitleChange(title: string | null, titleManual: number | null | undefined, text: string): string | null {
  const untitled = !title || title === "New chat";
  if (isSessionResetCommand(text)) return untitled || titleManual === 1 ? null : "New chat";
  return untitled ? sessionTitleFrom(text) : null;
}
