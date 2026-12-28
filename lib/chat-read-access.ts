/**
 * Who besides a chat's owner may read it (see requireThreadAccess).
 *
 * - Owner: read and write. Admins: read-only, always (unchanged).
 * - Other signed-in members, when `chat.team_read` is on: read-only, by link only.
 *   Invited outside collaborators never qualify.
 * - The older per-thread `shared` flag (API only, no UI) still grants read-only access.
 *
 * Both member paths stop at a hold, and a held chat answers 404 like a missing one:
 * - private: `threads.is_private` is a tri-state. 1 = marked private, 0 = opened to the team,
 *   NULL = never chosen, which means private when the owner is an admin *now* and readable
 *   otherwise. Checked at read time so existing rows need no rewrite and an explicit choice
 *   always sticks (a promoted member's untouched chats close; a demoted admin's open).
 * - admin_workspace: bound (thread or session) to a workspace no non-admin can use. Wins over
 *   an explicit "opened".
 * New exclusion rules belong in `nonAdminReadHold`, so every route picks them up at once.
 */
import { getDb, type DbThread } from "./db";
import { isFeatureEnabled } from "./features";
import { isInvitedUser } from "./context";
import { getWorkspace } from "./workspaces";
import { runAsServerKeys } from "./sessions/herdr.js";
import { canUseWorkspaceSessions, isAdminOnlyWorkspace } from "./sessions/workspace-config";

export const TEAM_READ_FEATURE = "chat.team_read";

export type ReadHold = "private" | "admin_workspace";
/** How a non-owner, non-admin got read access. */
export type MemberReadVia = "team" | "shared";

function runAsServers(): string[] {
  // An unreadable sessions config means no runAs servers: every workspace reads as admin-only.
  try { return runAsServerKeys(); } catch { return []; }
}

function userRole(userId: number | null | undefined): string | null {
  if (!userId) return null;
  const row = getDb().prepare("SELECT role FROM users WHERE id = ?").get(userId) as { role: string } | undefined;
  return row?.role ?? null;
}

/** An existing user who isn't an admin: the only kind of listing that opens a workspace. */
function isNonAdminUser(userId: number): boolean {
  const role = userRole(userId);
  return role !== null && role !== "admin";
}

/** Private in effect: marked private, or never chosen and the owner is an admin. Pure, for tests. */
export function effectivePrivate(mark: number | null | undefined, ownerIsAdmin: boolean): boolean {
  return mark === 1 || (mark == null && ownerIsAdmin);
}

/**
 * The chat's private state for its owner and admins: in effect, and whether that's the default.
 * An owner we can't name (legacy NULL user_id, or a deleted user) is treated like an admin, so
 * such a chat starts private: fail closed.
 */
export function privateState(thread: Pick<DbThread, "user_id" | "is_private">): { private: boolean; privateDefault: boolean } {
  const role = userRole(thread.user_id);
  const privateByDefault = role === null || role === "admin";
  return { private: effectivePrivate(thread.is_private, privateByDefault), privateDefault: thread.is_private == null && privateByDefault };
}

/** The workspaces a chat touches: its own binding and its harness session's. */
export function chatWorkspaceIds(thread: Pick<DbThread, "id" | "workspace_id">): string[] {
  const row = getDb().prepare("SELECT workspace_id FROM agent_sessions WHERE thread_id = ?").get(thread.id) as { workspace_id: string | null } | undefined;
  return [...new Set([thread.workspace_id, row?.workspace_id].filter((id): id is string => !!id))];
}

/** Why non-admins other than the owner can't read this chat, or null when nothing holds it back. */
export function nonAdminReadHold(thread: Pick<DbThread, "id" | "user_id" | "workspace_id" | "is_private">): ReadHold | null {
  // The workspace hold first: it wins even over a chat its owner opened.
  const ids = chatWorkspaceIds(thread);
  if (ids.length) {
    const servers = runAsServers();
    if (ids.some((id) => isAdminOnlyWorkspace(getWorkspace(id), servers, isNonAdminUser))) return "admin_workspace";
  }
  if (privateState(thread).private) return "private";
  return null;
}

/**
 * Read access for a signed-in non-owner, non-admin: how they get it, "held" when a hold stops a
 * path that would otherwise let them in (routes answer 404, as for a missing chat), else null.
 * Checked on every request, so a change applies at once.
 */
export function memberReadVia(thread: DbThread, viewerUserId: number): MemberReadVia | "held" | null {
  const team = isFeatureEnabled(TEAM_READ_FEATURE) && !isInvitedUser(viewerUserId);
  if (!team && !thread.shared) return null;
  if (nonAdminReadHold(thread)) return "held";
  return team ? "team" : "shared";
}

/** memberReadVia as a yes/no, re-read from the DB (for checks during a long-lived response). */
export function memberCanStillRead(threadId: string, viewerUserId: number): boolean {
  const thread = getDb().prepare("SELECT * FROM threads WHERE id = ?").get(threadId) as DbThread | undefined;
  if (!thread) return false;
  const via = memberReadVia(thread, viewerUserId);
  return via === "team" || via === "shared";
}

/**
 * Ends a reader's live stream once they lose access: checked before every chunk and on a timer,
 * so marking the chat private or turning the setting off cuts an open stream, quiet or not.
 */
export function cutWhenUnreadable<T>(source: ReadableStream<T>, stillReadable: () => boolean, intervalMs = 1000): ReadableStream<T> {
  const reader = source.getReader();
  let timer: ReturnType<typeof setInterval> | null = null;
  let closed = false;
  // A check that throws (say, a transient DB error) counts as "no longer readable": fail closed.
  const readable = () => { try { return stillReadable(); } catch { return false; } };
  const finish = (controller?: ReadableStreamDefaultController<T>) => {
    if (closed) return;
    closed = true;
    if (timer) clearInterval(timer);
    reader.cancel().catch(() => {});
    try { controller?.close(); } catch { /* already closed */ }
  };
  return new ReadableStream<T>({
    start(controller) {
      timer = setInterval(() => { if (!readable()) finish(controller); }, intervalMs);
      (timer as { unref?: () => void }).unref?.();
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (closed) return;
      if (done) return finish(controller);
      if (!readable()) return finish(controller);
      controller.enqueue(value);
    },
    cancel() { finish(); },
  });
}

/**
 * A team reader may open the chat's workspace files only when they could work in that
 * workspace themselves; otherwise they get the transcript and the chat's own artifacts.
 */
export function teamReaderMayUseWorkspace(workspaceId: string, viewerUserId: number): boolean {
  return canUseWorkspaceSessions(getWorkspace(workspaceId), { userId: viewerUserId, isAdmin: false }, runAsServers());
}

/** "<name>" for the read-only label: the user's name, else the part of the email before @. */
export function chatOwnerName(userId: number | null): string {
  if (!userId) return "Someone";
  const row = getDb().prepare("SELECT name, email FROM users WHERE id = ?").get(userId) as { name: string | null; email: string } | undefined;
  return row?.name?.trim() || row?.email.split("@")[0] || "Someone";
}
