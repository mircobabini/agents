import { requireOwnedSessionThreadCaller, sessionErrorResponse } from "@/lib/sessions/guard";
import { performSessionDialogAction, type SessionDialogActionRequest } from "@/lib/sessions/service";
import { DIALOG_ANSWER_MAX_CHARS } from "@/lib/sessions/dialog";
import { tooLongText } from "@/lib/sessions/limits.js";

const SIMPLE_ACTIONS = new Set(["advance", "back", "submit_review", "cancel"]);

export function parseDialogActionBody(
  body: { action?: unknown; index?: unknown; label?: unknown; text?: unknown; question?: unknown; step?: unknown },
): { req: SessionDialogActionRequest } | { error: string; status?: number; code?: string } {
  const question = typeof body.question === "string" ? body.question : null;
  const step = typeof body.step === "number" && Number.isInteger(body.step) && body.step >= 0 && body.step <= 50 ? body.step : null;
  const action = typeof body.action === "string" ? body.action : "custom";

  if (action === "custom") {
    if (typeof body.text !== "string") return { error: "text must be a string" };
    if (body.text.length > DIALOG_ANSWER_MAX_CHARS) return { error: tooLongText(body.text.length, DIALOG_ANSWER_MAX_CHARS, "Answer"), status: 413, code: "text_too_long" };
    return { req: { action: "custom", text: body.text, question, step } };
  }
  if (action === "pick" || action === "step") {
    if (typeof body.index !== "number" || !Number.isInteger(body.index) || body.index < 0 || body.index > 50) {
      return { error: "index must be an integer from 0 to 50" };
    }
    if (action === "pick" && body.label !== undefined && body.label !== null && (typeof body.label !== "string" || body.label.length > 2000)) {
      return { error: "label must be a string (max 2000)" };
    }
    return { req: action === "pick" && typeof body.label === "string" ? { action, index: body.index, label: body.label, question, step } : { action, index: body.index, question, step } };
  }
  if (action === "chat") {
    if (body.text !== undefined && body.text !== null && typeof body.text !== "string") return { error: "text must be a string" };
    if (typeof body.text === "string" && body.text.length > DIALOG_ANSWER_MAX_CHARS) return { error: tooLongText(body.text.length, DIALOG_ANSWER_MAX_CHARS, "Answer"), status: 413, code: "text_too_long" };
    return { req: { action: "chat", text: typeof body.text === "string" ? body.text : null, question, step } };
  }
  if (SIMPLE_ACTIONS.has(action)) {
    return { req: { action: action as "advance" | "back" | "submit_review" | "cancel", question, step } };
  }
  return { error: "Unsupported dialog action" };
}

/** Answer or navigate a blocked session dialog (pick option, custom text, tab switch, submit/cancel, chat). */
export async function POST(request: Request, ctx: { params: Promise<{ threadId: string }> }) {
  const owned = await requireOwnedSessionThreadCaller(request, ctx.params);
  if (owned instanceof Response) return owned;
  const { threadId, caller } = owned;
  let body: { action?: unknown; index?: unknown; label?: unknown; text?: unknown; question?: unknown; step?: unknown };
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }

  const parsed = parseDialogActionBody(body);
  if ("error" in parsed) return Response.json({ error: parsed.error, ...(parsed.code ? { code: parsed.code } : {}) }, { status: parsed.status ?? 400 });

  try {
    return Response.json({ ok: true, ...(await performSessionDialogAction(threadId, parsed.req, caller.userId)) });
  } catch (err) {
    return sessionErrorResponse(err);
  }
}
