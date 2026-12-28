/**
 * Authorization helpers for the Feeds plugin.
 *
 * Two access tiers:
 * - Manage (`canManageFeeds`): admins and users with the `manage_feeds`
 *   capability. Full read/write/run access across all agents.
 * - Read (`canReadFeeds`): managers plus all signed-in team members
 *   (non-invited users per `isInvitedUser`). Read-only access, scoped to
 *   active shared agents plus any user-scoped agents they own or were shared.
 */
import type { ApiSession } from "@/lib/api-auth";
import type { DbAgent } from "@/lib/agents";
import { isInvitedUser } from "@/lib/context";

export type FeedsAuthSession = Pick<ApiSession, "userId" | "role" | "capabilities">;

export function canManageFeeds(session: FeedsAuthSession | null | undefined): boolean {
  if (!session) return false;
  if (session.role === "admin") return true;
  return Boolean(session.capabilities?.includes("manage_feeds"));
}

export function canReadFeeds(
  session: FeedsAuthSession | null | undefined,
  checkInvited: (userId: number) => boolean = isInvitedUser,
): boolean {
  if (!session) return false;
  if (canManageFeeds(session)) return true;
  return !checkInvited(session.userId);
}

export function requireFeedsRead(
  session: FeedsAuthSession | null,
  checkInvited: (userId: number) => boolean = isInvitedUser,
): Response | null {
  if (!session) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }
  if (canReadFeeds(session, checkInvited)) return null;
  return Response.json({ error: "Forbidden" }, { status: 403 });
}

export function canAccessAgentForFeeds(
  agent: Pick<DbAgent, "scope" | "owner_id" | "shared_with" | "active"> | null | undefined,
  session: FeedsAuthSession | null | undefined,
): boolean {
  if (!agent || !session) return false;
  if (canManageFeeds(session)) return true;
  if (agent.active !== 1) return false;
  if (agent.scope === "shared") return true;
  if (agent.owner_id === session.userId) return true;
  if (agent.shared_with) {
    try {
      const parsed = JSON.parse(agent.shared_with);
      if (Array.isArray(parsed) && parsed.includes(session.userId)) return true;
    } catch {}
  }
  return false;
}
