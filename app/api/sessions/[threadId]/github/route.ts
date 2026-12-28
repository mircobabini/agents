/**
 * GET    /api/sessions/:threadId/github                 — { available, lent, expiresAt, account }
 * POST   /api/sessions/:threadId/github {minutes?: 15}  — lend the owner's GitHub token to this session
 * DELETE /api/sessions/:threadId/github                 — stop lending now
 *
 * Owner only, behind `sessions.github_grants`. `available` is false when the session's pane has no
 * proxy key (started before the flag was on, or on a remote server): restart it to use GitHub.
 */
import { isFeatureEnabled } from "@/lib/features";
import { gitHubAccountStatus } from "@/lib/github-account";
import { requireOwnedSessionThreadCaller } from "@/lib/sessions/guard";
import { grantStatus, lendGitHub, stopLending } from "@/lib/sessions/github-grants";
import { getDb } from "@/lib/db";

type Ctx = { params: Promise<{ threadId: string }> };

function hasKey(threadId: string): boolean {
  return !!getDb().prepare("SELECT 1 FROM session_github_grants WHERE thread_id = ?").get(threadId);
}

function state(threadId: string, userId: number) {
  const account = gitHubAccountStatus(userId);
  return { available: hasKey(threadId), ...grantStatus(threadId), account: { connected: account.connected, login: account.login } };
}

async function owned(request: Request, ctx: Ctx) {
  if (!isFeatureEnabled("sessions.github_grants")) return Response.json({ error: "Not found" }, { status: 404 });
  // Lending is a person's click in the browser; an agent holding an API key can't lend itself GitHub.
  if (request.headers.get("Authorization")?.startsWith("Bearer ")) return Response.json({ error: "Lend GitHub from the chat in the browser" }, { status: 403 });
  return requireOwnedSessionThreadCaller(request, ctx.params);
}

export async function GET(request: Request, ctx: Ctx) {
  const o = await owned(request, ctx);
  if (o instanceof Response) return o;
  return Response.json(state(o.threadId, o.caller.userId));
}

export async function POST(request: Request, ctx: Ctx) {
  const o = await owned(request, ctx);
  if (o instanceof Response) return o;
  const body = (await request.json().catch(() => ({}))) as { minutes?: unknown };
  const minutes = typeof body.minutes === "number" && Number.isFinite(body.minutes) ? body.minutes : 15;
  if (!gitHubAccountStatus(o.caller.userId).connected) return Response.json({ error: "Save a GitHub token in Settings → General first", code: "github_token_required" }, { status: 409 });
  if (!lendGitHub(o.threadId, o.caller.userId, minutes)) return Response.json({ error: "This session started before GitHub lending was on. Close and resume it to use GitHub.", code: "github_unavailable" }, { status: 409 });
  return Response.json(state(o.threadId, o.caller.userId));
}

export async function DELETE(request: Request, ctx: Ctx) {
  const o = await owned(request, ctx);
  if (o instanceof Response) return o;
  stopLending(o.threadId);
  return Response.json(state(o.threadId, o.caller.userId));
}
