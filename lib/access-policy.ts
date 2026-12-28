/**
 * Pure access rules for invited users (outside collaborators). No `@/` imports
 * so node:test can load this file directly.
 */

export type FolderAccess = "none" | "read" | "write";

/** Parses GOOGLE_ALLOWED_DOMAINS ("a.com, B.com") into lowercase domains. */
export function parseAllowedDomains(raw: string | undefined | null): string[] {
  return (raw || "")
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
}

/** True when a domain allowlist is set and the email's domain is not on it. */
export function isOutsideAllowedDomains(email: string, allowedDomains: string[]): boolean {
  if (!allowedDomains.length) return false;
  const at = email.lastIndexOf("@");
  const domain = at >= 0 ? email.slice(at + 1).trim().toLowerCase() : "";
  return !allowedDomains.includes(domain);
}

/** An invited user is only treated as an outsider while their domain is outside the allowlist. */
export function isEffectivelyInvited(invitedFlag: number | undefined | null, email: string, allowedDomains: string[]): boolean {
  return invitedFlag === 1 && isOutsideAllowedDomains(email, allowedDomains);
}

/**
 * What a caller may do with a folder. Admins write everything. A user-scoped folder is
 * writable by its owner and readable by users in sharedWith; others can't see it.
 * Shared-scope folders are writable by team members and read-only for invited users.
 */
export function decideFolderAccess(
  meta: { scope: string; ownerId: number | null; sharedWith?: number[] },
  session: { userId: number; role: string } | null | undefined,
  isInvited: () => boolean,
): FolderAccess {
  if (!session) return "none";
  if (session.role === "admin") return "write";
  if (meta.scope !== "user") return isInvited() ? "read" : "write";
  if (meta.ownerId === session.userId) return "write";
  if ((meta.sharedWith ?? []).includes(session.userId)) return "read";
  return "none";
}

/** Deployment-wide memory auto-recall is withheld from non-admin invited users. */
export function shouldAutoRecall(user: { role?: string } | undefined, isInvited: () => boolean): boolean {
  if (!user || user.role === "admin") return true;
  return !isInvited();
}
