import {
  consumeAuthToken,
  getUserByEmail,
  updateLastLogin,
  createSessionToken,
  buildSessionCookie,
  getAppUrl,
} from "@/lib/auth";
import { ensureAdminRole, ensureCapabilities } from "@/lib/admin";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const token = url.searchParams.get("token");

  if (!token) {
    return new Response("Missing token", { status: 400 });
  }

  const email = consumeAuthToken(token);
  if (!email) {
    return Response.redirect(`${getAppUrl()}/login?error=invalid`, 302);
  }

  const user = getUserByEmail(email);
  if (!user) {
    return Response.redirect(`${getAppUrl()}/login?error=unknown`, 302);
  }

  // Promote to admin if email is in STRANGER_AGENTS_ADMIN_EMAILS, then merge any
  // env-granted capabilities into the user's row before minting the token.
  const role = ensureAdminRole(user.email);
  const capabilities = ensureCapabilities(user.email);
  updateLastLogin(user.id);

  const sessionToken = await createSessionToken(user.id, user.email, role, user.tool_profile, capabilities);
  const cookie = buildSessionCookie(sessionToken);

  return new Response(null, {
    status: 302,
    headers: {
      Location: `${getAppUrl()}/`,
      "Set-Cookie": cookie,
    },
  });
}
