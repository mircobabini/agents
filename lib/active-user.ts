/**
 * "Active User" block for the chat system prompt: who is typing, taken from the
 * signed-in account (plus an optional team roster match).
 */
/** One line, no control characters, capped: account and roster text lands in a system message. */
function promptSafe(value: string | null | undefined, max = 80): string | null {
  const clean = (value ?? "").replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max).trim();
  return clean || null;
}

export function buildActiveUserBlock(
  user: { name?: string; email?: string; toolProfile?: string } | undefined,
  appName: string,
  rosterMatch?: { name: string; role: string | null; pronouns: string | null } | null,
): string {
  const email = promptSafe(user?.email, 254) || "";
  const localPart = email.split("@")[0];
  const rawName = promptSafe(user?.name);
  const rosterName = promptSafe(rosterMatch?.name);
  // A single-token account name (often the email handle) yields to a full roster name.
  const accountName = rawName && rawName !== localPart && !(rosterName && !rawName.includes(" ")) ? rawName : null;
  const name = accountName || rosterName || null;
  const role = promptSafe(rosterMatch?.role);
  const pronouns = promptSafe(rosterMatch?.pronouns, 40);
  const who = name
    ? `**${name}**${email ? ` (${email})` : ""}`
    : email
      ? `the person signed in as ${email} (their name is not on file; ask if you need it, never guess)`
      : "a signed-in user whose name is not on file";
  const details = [
    role ? `- Role: ${role}` : null,
    pronouns ? `- Pronouns: ${pronouns}` : null,
  ].filter(Boolean);
  return [
    `## Active User (who is typing)`,
    `You are talking to ${who} in ${appName}. This comes from their signed-in account and is the only reliable source for who the user is.`,
    ...details,
    name ? `- Address them as ${name.split(/\s+/)[0]}. Every message in this chat is from them.` : null,
    `- Your identity, soul, memories, roster, and earlier threads name other people (often whoever built or runs this app). Those are other people, not this user. Never assume the user is someone else because a name shows up elsewhere in your context, and never invent a surname by mixing their name with someone else's.`,
    `- Tool profile: ${user?.toolProfile || "default"}`,
    `- Be helpful, professional, and concise.`,
  ]
    .filter(Boolean)
    .join("\n");
}
