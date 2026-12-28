import { getApiSession } from "@/lib/api-auth";
import { listInboxStates } from "@/lib/inbox";
import { isFeatureEnabled } from "@/lib/features";
import { ensureSessionWatcher, sessionWatcherStarted } from "@/lib/sessions/watcher";
import { listedSessionWorkspaceIds } from "@/lib/sessions/guard";

/** The caller's inbox rows. Cookie sessions, unscoped keys, and keys with `inbox:read`. */
export async function GET(request: Request) {
  const session = await getApiSession(request, { scope: "inbox:read" });
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  // A client that only polls still gets live session status after a restart; the workspace check runs only until it starts.
  if (!sessionWatcherStarted() && isFeatureEnabled("sessions") && (session.role === "admin" || listedSessionWorkspaceIds(session.userId).length)) ensureSessionWatcher();
  return Response.json({ items: listInboxStates(session.userId) });
}
