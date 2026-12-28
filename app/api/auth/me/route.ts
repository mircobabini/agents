import { appConfig } from "@/config/app";
import { getSessionFromCookie } from "@/lib/auth";
import { listAppsForRole, requestHostOrigins } from "@/lib/apps-config";
import { isInvitedUser } from "@/lib/context";
import { isFeatureEnabled } from "@/lib/features";
import { canManageFeeds, canReadFeeds } from "@/lib/feeds-auth";
import { listedSessionWorkspaceIds } from "@/lib/sessions/guard";

export async function GET(request: Request) {
  const session = await getSessionFromCookie();
  if (!session) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }
  const isTeamMember = session.role === "admin" || !isInvitedUser(session.userId);
  const visibleApps = listAppsForRole(session.role, {
    hostOrigins: requestHostOrigins(request, appConfig.url),
  });
  return Response.json({
    userId: session.userId,
    email: session.email,
    role: session.role,
    toolProfile: session.toolProfile,
    capabilities: session.capabilities,
    isTeamMember,
    canPublishArtifacts: isTeamMember,
    canReadFeeds: canReadFeeds(session),
    canManageFeeds: canManageFeeds(session),
    hasApps: visibleApps.length > 0,
    pinnedApps: visibleApps
      .filter((a) => a.pinnedToRail)
      .map((a) => ({ id: a.id, name: a.name, icon: a.icon || "apps" })),
    // Workspaces a non-admin may run sessions in (and see Files and Terminal for).
    sessionWorkspaces: session.role !== "admin" && isFeatureEnabled("sessions") ? listedSessionWorkspaceIds(session.userId) : [],
  });
}
