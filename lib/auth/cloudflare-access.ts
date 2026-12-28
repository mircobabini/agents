import {
  createRemoteJWKSet,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";

type CloudflareAccessConfig = {
  teamDomain: string;
  audience: string;
};

const jwksByDomain = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

export function normalizeCloudflareAccessTeamDomain(value: string): string {
  const domain = value.trim().replace(/\/+$/, "");
  const url = new URL(domain);
  if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("CF_ACCESS_TEAM_DOMAIN must be an HTTPS origin");
  }
  return url.origin;
}

function getJwks(teamDomain: string) {
  let jwks = jwksByDomain.get(teamDomain);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", teamDomain));
    jwksByDomain.set(teamDomain, jwks);
  }
  return jwks;
}

export async function verifyCloudflareAccessAssertion(
  assertion: string,
  config: CloudflareAccessConfig,
): Promise<{ email: string; payload: JWTPayload }> {
  const teamDomain = normalizeCloudflareAccessTeamDomain(config.teamDomain);
  const audience = config.audience.trim();
  if (!audience) throw new Error("CF_ACCESS_AUD is required");

  return verifyCloudflareAccessJwt(assertion, getJwks(teamDomain), teamDomain, audience);
}

export async function verifyCloudflareAccessJwt(
  assertion: string,
  jwks: JWTVerifyGetKey,
  teamDomain: string,
  audience: string,
): Promise<{ email: string; payload: JWTPayload }> {
  const { payload } = await jwtVerify(assertion, jwks, {
    algorithms: ["RS256"],
    issuer: teamDomain,
    audience,
  });

  if (typeof payload.email !== "string" || !payload.email.trim()) {
    throw new Error("Cloudflare Access JWT does not contain an email claim");
  }

  return { email: payload.email.trim().toLowerCase(), payload };
}
