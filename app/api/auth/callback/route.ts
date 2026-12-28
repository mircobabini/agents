/**
 * Google OAuth callback handler.
 * Google redirects here after user consents → exchange code → create session.
 */
import { verifyGoogleCode } from "@/lib/auth/google";
import {
  getOrCreateUser,
  updateLastLogin,
  createSessionToken,
  buildSessionCookie,
  getAppUrl,
} from "@/lib/auth";
import { ensureAdminRole, ensureCapabilities } from "@/lib/admin";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const error = url.searchParams.get("error");

  if (error || !code) {
    return Response.redirect(`${getAppUrl()}/login?error=google-denied`, 302);
  }

  const googleUser = await verifyGoogleCode(code);
  if (!googleUser) {
    return Response.redirect(`${getAppUrl()}/login?error=google-failed`, 302);
  }

  // Get existing user or auto-create if domain is allowed
  const user = getOrCreateUser(googleUser.email, googleUser.name);
  // Promote to admin if email is in STRANGER_AGENTS_ADMIN_EMAILS, then merge any
  // env-granted capabilities into the user's row before minting the token.
  const role = ensureAdminRole(user.email);
  const capabilities = ensureCapabilities(user.email);
  updateLastLogin(user.id as number);

  const sessionToken = await createSessionToken(
    user.id as number,
    user.email,
    role,
    user.tool_profile,
    capabilities,
    user.name
  );
  const cookie = buildSessionCookie(sessionToken);

  return new Response(null, {
    status: 302,
    headers: {
      Location: `${getAppUrl()}/`,
      "Set-Cookie": cookie,
    },
  });
}
