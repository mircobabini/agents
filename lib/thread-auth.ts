/**
 * Thread ownership check helper.
 *
 * Verifies the current user owns a thread (or has read access if shared).
 * Used by all /api/threads/[id]/* routes.
 */
import { getSessionFromCookie } from "./auth";
import { getApiSession } from "./api-auth";
import { getThread, type DbThread } from "./db";
import { isValidThreadId } from "./thread-id";
import type { ScopeRequirement } from "./api-scopes";
import { memberReadVia, TEAM_READ_FEATURE, type MemberReadVia } from "./chat-read-access";
import { isFeatureEnabled } from "./features";

type AuthResult =
  | {
    ok: true; thread: DbThread; userId: number; isOwner: boolean; isAdmin: boolean; canWrite: boolean;
    /** Set when a non-owner, non-admin reads through `chat.team_read` ("team") or the older `shared` flag. */
    memberRead?: MemberReadVia;
  }
  | { ok: false; response: Response };

/**
 * Check that the current user can access a thread.
 *
 * - Owner: full access (read + write)
 * - Admin: read-only access to any thread
 * - Other members: read-only when `chat.team_read` is on or the thread is `shared`,
 *   unless it's held back (private, admin-only workspace); see lib/chat-read-access.ts
 * - Otherwise: 404 when held or when team read is on (existence isn't confirmed), else 403
 *
 * @param threadId - The thread ID from the URL
 * @param requireOwner - If true, shared read-only access is not enough (use for mutations)
 * @param scopeReq - Scope a scoped API key needs for this route (see lib/api-scopes.ts)
 */
export async function requireThreadAccess(
  threadId: string,
  requireOwner = false,
  request?: Request,
  scopeReq: ScopeRequirement = {},
): Promise<AuthResult> {
  // Try API key auth first (for CLI/external tools), then fall back to cookie
  const session = request ? await getApiSession(request, scopeReq) : await getSessionFromCookie();
  if (!session) {
    return { ok: false, response: Response.json({ error: "Not authenticated" }, { status: 401 }) };
  }

  // Routes build upload paths from this id: one that isn't a plain id never names a chat.
  const thread = isValidThreadId(threadId) ? getThread(threadId) : null;
  if (!thread) {
    return { ok: false, response: Response.json({ error: "Not found" }, { status: 404 }) };
  }

  const isOwner = thread.user_id === session.userId;
  const isAdmin = session.role === "admin";
  const forbidden = () => ({ ok: false as const, response: Response.json({ error: "Forbidden" }, { status: 403 }) });

  if (isOwner) {
    return { ok: true, thread, userId: session.userId, isOwner, isAdmin, canWrite: true };
  }
  if (isAdmin) {
    return requireOwner ? forbidden() : { ok: true, thread, userId: session.userId, isOwner, isAdmin, canWrite: false };
  }

  // Non-owner, non-admin: read-only. Decide read access before the ownership check, so a write
  // route answers a caller who can't read the chat the same way a read route does.
  const via = memberReadVia(thread, session.userId);
  if (via === "team" || via === "shared") {
    if (requireOwner) return forbidden();
    return { ok: true, thread, userId: session.userId, isOwner: false, isAdmin: false, canWrite: false, memberRead: via };
  }
  // Can't read: held (private, admin-only workspace), or team read is on and they don't qualify
  // (an invited outsider). Look missing, so the chat's existence isn't confirmed. With the
  // setting off, other members keep the 403 they always got.
  if (via === "held" || isFeatureEnabled(TEAM_READ_FEATURE)) {
    return { ok: false, response: Response.json({ error: "Not found" }, { status: 404 }) };
  }

  return forbidden();
}
