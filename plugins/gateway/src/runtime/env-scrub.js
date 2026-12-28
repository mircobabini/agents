/**
 * Secret scrubbing for tool subprocess environments. Twin implementation with
 * the keep-list in lib/tools/helpers.ts (core app) — keep the regexes in sync.
 *
 * Tool outputs (run_command stdout, error text, `printenv`) end up in model
 * context, and web/feed content steers that context. Any secret the gateway
 * process holds must not ride along in the environment an LLM-invoked shell
 * can print or exfiltrate. Skill runners are exempt on purpose: they receive a
 * deliberate env-file with the credentials their scripts need.
 */

const SECRET_NAME_RE =
  /((TOKEN)|(SECRET)|(PASSWD)|(_PASS$)|(PASSWORD)|(CREDENTIAL)|(KEYRING)|(OAUTH)|(API_?KEY)|(PRIVATE_?KEY)|(^AWS_)|(GOOGLE_APPLICATION)|(^DATABASE_URL$)|(^REDIS_URL$)|(_KEY$)|(_PAT$)|(_PAT_))/i;
// scheme://[user][:password]@host — connection strings are credentials by
// value; username may be empty (redis://:pass@host).
const CREDENTIAL_URL_RE = /:\/\/[^/\s:@]*:[^@\s]+@/;

/**
 * Copy `env` without entries whose name looks secret-bearing. Exact names in
 * `keep` (comma-separated via STRANGER_AGENTS_GATEWAY_TOOL_ENV_KEEP) survive —
 * an escape hatch for tools a deployment genuinely needs inside run_command.
 */
export function scrubToolEnv(env = process.env, keep = parseKeepList(process.env.STRANGER_AGENTS_GATEWAY_TOOL_ENV_KEEP)) {
  const scrubbed = {};
  for (const [name, value] of Object.entries(env)) {
    if (!keep.has(name) && (SECRET_NAME_RE.test(name) || CREDENTIAL_URL_RE.test(value))) continue;
    scrubbed[name] = value;
  }
  return scrubbed;
}

function parseKeepList(raw) {
  return new Set(
    String(raw || "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  );
}
