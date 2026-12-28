/**
 * GET    /api/manage/github-account               — { connected, login, last4, updatedAt } for the signed-in user
 * POST   /api/manage/github-account {token}       — check the token with GitHub and save it (encrypted)
 * POST   /api/manage/github-account {commitEmail} — the email session commits use (null or "" = default)
 * DELETE /api/manage/github-account               — forget it
 *
 * The token is never returned. Browser sign-ins only (no API keys), behind `sessions.github_grants`.
 */
import { getApiSession, type ApiSession } from "@/lib/api-auth";
import { deleteGitHubToken, GitHubAccountError, gitHubAccountStatus, saveGitHubToken, setCommitEmail } from "@/lib/github-account";
import { isFeatureEnabled } from "@/lib/features";

async function requireUser(request: Request): Promise<ApiSession | Response> {
  if (!isFeatureEnabled("sessions.github_grants")) return Response.json({ error: "Not found" }, { status: 404 });
  if (request.headers.get("Authorization")?.startsWith("Bearer ")) {
    return Response.json({ error: "Save a GitHub token from Settings in the browser" }, { status: 403 });
  }
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  return session;
}

export async function GET(request: Request) {
  const user = await requireUser(request);
  if (user instanceof Response) return user;
  return Response.json(gitHubAccountStatus(user.userId));
}

export async function POST(request: Request) {
  const user = await requireUser(request);
  if (user instanceof Response) return user;
  if (!process.env.STRANGER_AGENTS_SECRET_KEY) return Response.json({ error: "This server can't store tokens yet (STRANGER_AGENTS_SECRET_KEY isn't set)" }, { status: 503 });
  const body = (await request.json().catch(() => null)) as { token?: unknown; commitEmail?: unknown } | null;
  try {
    if (body && "commitEmail" in body) {
      if (body.commitEmail !== null && typeof body.commitEmail !== "string") return Response.json({ error: "commitEmail must be a string or null" }, { status: 400 });
      return Response.json(setCommitEmail(user.userId, body.commitEmail));
    }
    if (typeof body?.token !== "string") return Response.json({ error: "Paste the token" }, { status: 400 });
    return Response.json(await saveGitHubToken(user.userId, body.token));
  } catch (err) {
    if (err instanceof GitHubAccountError) return Response.json({ error: err.message }, { status: err.status });
    console.error("[github-account]", err);
    return Response.json({ error: "Couldn't save the token (see the server log)" }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  const user = await requireUser(request);
  if (user instanceof Response) return user;
  return Response.json(deleteGitHubToken(user.userId));
}
