/**
 * Match an inbound user / peer agent against the canonical `people.*` config
 * shape. Returns a person record if matched, null otherwise.
 *
 * New shape (preferred):
 *
 *   people:
 *     <person_id>:
 *       emails:
 *         - <primary@example.com>
 *         - <alias@example.com>
 *       slack_ids:
 *         <slack_workspace_id>: U...
 *       walkie_ids:
 *         <walkie_channel_id>: <peer_id>
 *       ember_ids:
 *         <ember_workspace>: <ember user id>
 *       x_ids:
 *         global: "<numeric X user id>"
 *       admin: true | false
 *
 * Legacy shape (fallback):
 *
 *   people:
 *     admins:
 *       - slack_id: U...
 *         email: <admin@example.com>
 *
 * `workspace` is optional. When provided together with `platform`, the
 * per-platform id map (`slack_ids[workspace]`, `walkie_ids[workspace]`, etc.)
 * is checked against userInfo.id. Defaults to `slack` for back-compat with
 * existing callers. When omitted, only email matching can succeed.
 *
 * Admin status comes only from a platform-managed ID match. Slack (and
 * similar) profile emails are user-editable display fields, so an email match
 * still resolves the person (groups, profiles) but never grants admin.
 */
export function resolvePerson(config, userInfo, { workspace, platform = "slack" } = {}) {
  const id = userInfo?.id || null;
  const email = userInfo?.email ? userInfo.email.toLowerCase() : null;
  const idMapKey = `${platform}_ids`;

  const people = config?.people || {};

  for (const [personId, person] of Object.entries(people)) {
    if (personId === "admins" || personId === "slack_users") continue;
    if (!person || typeof person !== "object") continue;

    const emails = Array.isArray(person.emails) ? person.emails : (person.email ? [person.email] : []);
    const platformIds = person[idMapKey] && typeof person[idMapKey] === "object" ? person[idMapKey] : {};

    // Walkie ids are freeform human-chosen names, so match case-insensitively.
    // Slack ids are fixed and stay exact (YAML may still parse an id as a number).
    const mapped = workspace ? platformIds[workspace] : null;
    const idMatches = mapped && id && (platform === "walkie"
      ? String(mapped).toLowerCase() === String(id).toLowerCase()
      : String(mapped) === String(id));
    if (idMatches) {
      return { personId, person, isAdmin: Boolean(person.admin), matchedBy: "id" };
    }

    if (email && emails.some((e) => e && e.toLowerCase() === email)) {
      // Emails are spoofable profile fields — never an admin proof.
      return { personId, person, isAdmin: false, matchedBy: "email" };
    }
  }

  const legacyAdmins = Array.isArray(people.admins) ? people.admins : [];
  for (const admin of legacyAdmins) {
    if (!admin) continue;
    if (admin.slack_id && id && admin.slack_id === id) {
      return { personId: null, person: admin, isAdmin: true, matchedBy: "id-legacy" };
    }
    if (admin.email && email && admin.email.toLowerCase() === email) {
      return { personId: null, person: admin, isAdmin: false, matchedBy: "email-legacy" };
    }
  }

  return null;
}
