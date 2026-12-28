import { callerMayRunHarness, callerPicksRun, requireOwnedSessionThreadCaller, sessionErrorResponse } from "@/lib/sessions/guard";
import { sessionSkipPermissions } from "@/lib/sessions/workspace-config";
import { resumeTarget, startSession } from "@/lib/sessions/service";
import { ensureSessionWatcher } from "@/lib/sessions/watcher";
import { getWorkspace } from "@/lib/workspaces";

/** Reopen an ended session in a new pane, with its full history loaded back into the harness. */
export async function POST(request: Request, ctx: { params: Promise<{ threadId: string }> }) {
  const owned = await requireOwnedSessionThreadCaller(request, ctx.params);
  if (owned instanceof Response) return owned;
  const { threadId, caller } = owned;
  let body: { clientId?: unknown } = {};
  try { body = await request.json(); } catch { /* no body is fine */ }
  try {
    const { session: s, resume, skipPermissions } = resumeTarget(threadId);
    const workspace = s.workspace_id ? getWorkspace(s.workspace_id) : null;
    if (s.workspace_id && (!workspace || workspace.status !== "ready")) return Response.json({ error: "Workspace unavailable" }, { status: 409 });
    // A member's earlier pick (from before members lost the picker) doesn't come back on resume,
    // and a session from a non-default harness can't be silently switched to another harness kind.
    const pickOk = callerPicksRun(threadId, null, caller);
    if (!callerMayRunHarness(workspace, s.harness, threadId, caller)) {
      return Response.json(
        { error: "This session uses a harness other than the workspace default, so only an admin can resume it", code: "harness_not_allowed" },
        { status: 403 },
      );
    }
    ensureSessionWatcher();
    const started = await startSession({
      threadId,
      harness: s.harness,
      model: pickOk ? s.model : null,
      effort: pickOk ? s.effort : null,
      workspace,
      agentSlug: s.agent_id,
      resume,
      resumeCwd: s.cwd,
      skipPermissions: sessionSkipPermissions(skipPermissions, caller.isAdmin),
      clientId: typeof body.clientId === "string" ? body.clientId : null,
      // Already running in a terminal's pane: admins adopt it into this chat.
      adoptLivePane: caller.isAdmin,
      caller,
    });
    return Response.json(started, { status: 201 });
  } catch (err) {
    return sessionErrorResponse(err);
  }
}
