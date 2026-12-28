/**
 * Canonical name of a Slack emoji, for comparing a reaction event with a name
 * written in deployment config.
 *
 * Slack sends skin-toned emoji as "name::skin-tone-N"; hand-edited config
 * often wraps the name in colons (":name:") or leaves stray whitespace.
 */
export function baseReactionName(reaction) {
  return String(reaction || "").split("::")[0].trim().replace(/^:+|:+$/g, "");
}
