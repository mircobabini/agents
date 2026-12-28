import assert from "node:assert/strict";
import test from "node:test";
import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  SignJWT,
  type JSONWebKeySet,
} from "jose";
import {
  normalizeCloudflareAccessTeamDomain,
  verifyCloudflareAccessJwt,
} from "../lib/auth/cloudflare-access.ts";

const issuer = "https://example.cloudflareaccess.com";
const audience = "application-aud";

test("normalizes a valid HTTPS team origin", () => {
  assert.equal(normalizeCloudflareAccessTeamDomain(`${issuer}/`), issuer);
});

test("rejects a team URL with a path", () => {
  assert.throws(() => normalizeCloudflareAccessTeamDomain(`${issuer}/unexpected`));
});

async function fixture() {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = "test-key";
  const jwks = createLocalJWKSet({ keys: [publicJwk] } as JSONWebKeySet);

  const sign = (claims: { email?: string; issuer?: string; audience?: string } = {}) =>
    new SignJWT(claims.email === undefined ? {} : { email: claims.email })
      .setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setIssuer(claims.issuer || issuer)
      .setAudience(claims.audience || audience)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

  return { jwks, sign };
}

test("accepts a valid assertion and normalizes its verified email", async () => {
  const { jwks, sign } = await fixture();
  const result = await verifyCloudflareAccessJwt(
    await sign({ email: "USER@Example.com" }),
    jwks,
    issuer,
    audience,
  );
  assert.equal(result.email, "user@example.com");
});

test("rejects an assertion for another audience", async () => {
  const { jwks, sign } = await fixture();
  await assert.rejects(
    verifyCloudflareAccessJwt(
      await sign({ email: "user@example.com", audience: "other-app" }),
      jwks,
      issuer,
      audience,
    ),
  );
});

test("rejects an assertion for another issuer", async () => {
  const { jwks, sign } = await fixture();
  await assert.rejects(
    verifyCloudflareAccessJwt(
      await sign({ email: "user@example.com", issuer: "https://attacker.example" }),
      jwks,
      issuer,
      audience,
    ),
  );
});

test("rejects an assertion without an email claim", async () => {
  const { jwks, sign } = await fixture();
  await assert.rejects(verifyCloudflareAccessJwt(await sign(), jwks, issuer, audience));
});
