/**
 * Secret scrubbing for tool subprocess environments (core app twin of
 * plugins/gateway/src/runtime/env-scrub.js — keep the regexes in sync).
 *
 * Tool outputs land in model context, so tool subprocesses don't get the app
 * process's secret-bearing env vars.
 */
const SECRET_ENV_NAME_RE =
  /((TOKEN)|(SECRET)|(PASSWD)|(_PASS$)|(PASSWORD)|(CREDENTIAL)|(KEYRING)|(OAUTH)|(API_?KEY)|(PRIVATE_?KEY)|(^AWS_)|(GOOGLE_APPLICATION)|(^DATABASE_URL$)|(^REDIS_URL$)|(_KEY$)|(_PAT$)|(_PAT_))/i;
// scheme://[user][:password]@host — connection strings are credentials by
// value; username may be empty (redis://:pass@host).
const CREDENTIAL_URL_RE = /:\/\/[^/\s:@]*:[^@\s]+@/;
const KEEP_ENV = new Set(
  (process.env.STRANGER_AGENTS_TOOL_ENV_KEEP || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean),
);

export function scrubToolEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const scrubbed: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (!KEEP_ENV.has(name) && (SECRET_ENV_NAME_RE.test(name) || CREDENTIAL_URL_RE.test(value))) continue;
    scrubbed[name] = value;
  }
  return scrubbed;
}
