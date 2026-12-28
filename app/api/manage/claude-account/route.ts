/**
 * GET    /api/manage/claude-account                      — { connected, updatedAt } for the signed-in user
 * POST   /api/manage/claude-account {action:"start"}      — start `claude setup-token`; returns { url }
 * POST   /api/manage/claude-account {action:"finish", code} — type the code from Claude's page; saves the token
 * POST   /api/manage/claude-account {action:"token", token} — save a token made with `claude setup-token` elsewhere
 * DELETE /api/manage/claude-account                      — forget the saved token
 *
 * Browser sign-ins only (no API keys), behind `sessions.claude_account`.
 */
import { getApiSession, type ApiSession } from "@/lib/api-auth";
import { invalidateUserClaudeCache } from "@/lib/admin-usage";
import { claudeAccountStatus, disconnectClaudeAccount, saveClaudeAccountToken } from "@/lib/claude-account";
import { cancelClaudeLogin, claudeLoginsStorable, ClaudeLoginError, finishClaudeLogin, startClaudeLogin } from "@/lib/claude-login";
import { isFeatureEnabled } from "@/lib/features";

async function requireUser(request: Request): Promise<ApiSession | Response> {
  if (!isFeatureEnabled("sessions.claude_account")) return Response.json({ error: "Not found" }, { status: 404 });
  if (request.headers.get("Authorization")?.startsWith("Bearer ")) {
    return Response.json({ error: "Connect a Claude account from Settings in the browser" }, { status: 403 });
  }
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  return session;
}

function errorResponse(err: unknown): Response {
  if (err instanceof ClaudeLoginError) return Response.json({ error: err.message, code: err.code }, { status: err.status });
  if (err instanceof Error && /Claude token/.test(err.message)) return Response.json({ error: err.message }, { status: 400 });
  console.error("[claude-account]", err);
  return Response.json({ error: "Could not connect the Claude account (see the server log)" }, { status: 500 });
}

export async function GET(request: Request) {
  const user = await requireUser(request);
  if (user instanceof Response) return user;
  return Response.json(claudeAccountStatus(user.userId));
}

export async function POST(request: Request) {
  const user = await requireUser(request);
  if (user instanceof Response) return user;
  const body = (await request.json().catch(() => null)) as { action?: unknown; code?: unknown; token?: unknown } | null;
  try {
    switch (body?.action) {
      case "start":
        return Response.json(await startClaudeLogin(user.userId));
      case "finish": {
        if (typeof body.code !== "string") return Response.json({ error: "Paste the code Claude showed you" }, { status: 400 });
        const status = await finishClaudeLogin(user.userId, body.code);
        invalidateUserClaudeCache(user.userId);
        return Response.json(status);
      }
      case "cancel":
        cancelClaudeLogin(user.userId);
        return Response.json(claudeAccountStatus(user.userId));
      case "token": {
        if (!claudeLoginsStorable()) return Response.json({ error: "This server can't store Claude logins yet (STRANGER_AGENTS_SECRET_KEY isn't set)", code: "claude_login_unavailable" }, { status: 503 });
        if (typeof body.token !== "string") return Response.json({ error: "Paste the token" }, { status: 400 });
        const status = saveClaudeAccountToken(user.userId, body.token);
        invalidateUserClaudeCache(user.userId);
        return Response.json(status);
      }
      default:
        return Response.json({ error: "Unknown action" }, { status: 400 });
    }
  } catch (err) {
    return errorResponse(err);
  }
}

export async function DELETE(request: Request) {
  const user = await requireUser(request);
  if (user instanceof Response) return user;
  cancelClaudeLogin(user.userId);
  invalidateUserClaudeCache(user.userId);
  return Response.json(disconnectClaudeAccount(user.userId));
}
