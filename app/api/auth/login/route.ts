import {
  getUserByEmail,
  getOrCreateUser,
  createSessionToken,
  buildSessionCookie,
  createAuthToken,
  sendMagicLinkEmail,
  updateLastLogin,
} from "@/lib/auth";
import { ensureAdminRole, ensureCapabilities } from "@/lib/admin";
import { appConfig } from "@/config/app";
import { getGoogleAuthUrl } from "@/lib/auth/google";
import { verifyCloudflareAccessAssertion } from "@/lib/auth/cloudflare-access";

export async function POST(request: Request) {
  const mode = appConfig.auth.mode;

  // Google mode: return the OAuth URL for redirect
  if (mode === "google") {
    const url = getGoogleAuthUrl();
    return Response.json({ redirect: url });
  }

  // Cloudflare Access mode: cryptographically verify the application JWT,
  // including its issuer and audience, and derive identity from its claims.
  if (mode === "cloudflare-access") {
    const assertion = request.headers.get("Cf-Access-Jwt-Assertion");
    if (!assertion) {
      return Response.json(
        { error: "Cloudflare Access assertion not found. Sign in through Cloudflare Access first." },
        { status: 401 },
      );
    }

    let email: string;
    try {
      ({ email } = await verifyCloudflareAccessAssertion(assertion, {
        teamDomain: appConfig.auth.cloudflareAccessTeamDomain,
        audience: appConfig.auth.cloudflareAccessAudience,
      }));
    } catch (error) {
      console.error("Cloudflare Access JWT verification failed", error);
      return Response.json({ error: "Invalid Cloudflare Access assertion." }, { status: 401 });
    }

    const user = getOrCreateUser(email);
    const role = ensureAdminRole(user.email);
    const capabilities = ensureCapabilities(user.email);
    updateLastLogin(user.id);

    const sessionToken = await createSessionToken(user.id, user.email, role, user.tool_profile, capabilities, user.name);
    const cookie = buildSessionCookie(sessionToken);

    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Set-Cookie": cookie,
      },
    });
  }

  // Email-based modes (email-only and magic-link)
  const body = await request.json();
  const email = body.email?.trim().toLowerCase();

  if (!email) {
    return Response.json({ error: "Email is required" }, { status: 400 });
  }

  const user = getUserByEmail(email);

  if (mode === "email-only") {
    if (!user) {
      return Response.json({ error: "Account not found." }, { status: 403 });
    }

    // Promote to admin if email is in STRANGER_AGENTS_ADMIN_EMAILS, then merge any
    // env-granted capabilities into the user's row before minting the token.
    const role = ensureAdminRole(user.email);
    const capabilities = ensureCapabilities(user.email);
    updateLastLogin(user.id);

    const sessionToken = await createSessionToken(user.id, user.email, role, user.tool_profile, capabilities, user.name);
    const cookie = buildSessionCookie(sessionToken);

    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Set-Cookie": cookie,
      },
    });
  }

  if (mode === "magic-link") {
    // Never reveal whether the email exists (privacy)
    if (!user) {
      return Response.json({ ok: true, message: "If that email is registered, check your inbox." });
    }

    const token = createAuthToken(email);
    const sent = await sendMagicLinkEmail(email, token);

    if (!sent) {
      return Response.json({ error: "Failed to send email. Try again." }, { status: 500 });
    }

    return Response.json({ ok: true, message: "Check your email for a sign-in link." });
  }

  return Response.json({ error: "Invalid auth mode" }, { status: 500 });
}
