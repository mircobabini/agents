import { getApiSession } from "@/lib/api-auth";
import { mutateDecision } from "@/lib/orchestrator/store";
import { decisionOffResponse, decisionsOffResponse } from "@/lib/orchestrator/enabled";
import { promptSession } from "@/lib/sessions/service";

const ACTIONS = new Set(["undo", "snooze", "unsnooze", "dismiss", "reopen", "confirm_delivery", "abort_delivery", "help"]);

/**
 * Undo, snooze, unsnooze, dismiss, reopen, help (action cards), or confirm/abort client delivery for a decision.
 * `reopen` also puts a card answered in chat back in the pending list.
 * `undo` tells the orchestrator when a dispatched choice is pulled back; `reopen` is silent
 * unless `notifyThread: true`.
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const off = decisionsOffResponse();
  if (off) return off;
  const session = await getApiSession(request, { scope: "inbox:write" });
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const { id } = await params;
  const offDecision = decisionOffResponse(id);
  if (offDecision) return offDecision;

  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }

  const action = typeof body.action === "string" ? body.action : "";
  if (!ACTIONS.has(action)) return Response.json({ error: "Invalid action" }, { status: 400 });

  const result = mutateDecision({
    id,
    userId: session.userId,
    action: action as "undo" | "snooze" | "unsnooze" | "dismiss" | "reopen" | "confirm_delivery" | "abort_delivery" | "help",
    snoozeMinutes: typeof body.snoozeMinutes === "number" ? body.snoozeMinutes : undefined,
    notifyThread: typeof body.notifyThread === "boolean" ? body.notifyThread : undefined,
  });
  if (!result.ok) return Response.json({ error: result.error }, { status: result.status });
  // Undo on a live session: tell the orchestrator now, and say so if it couldn't be told.
  let notified: boolean | null = null;
  if (result.sessionNotice) {
    try {
      await promptSession(result.decision.threadId, result.sessionNotice, null, session.userId);
      notified = true;
    } catch (err) {
      console.error("[orchestrator] reopen notice failed:", err);
      notified = false;
    }
  }
  return Response.json({ ok: true, decision: result.decision, reopenMessage: result.reopenMessage ?? null, notified });
}
