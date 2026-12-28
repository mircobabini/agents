// Deployment-configured emoji allowlist for final replies.
//
// deployment.yaml:
//   response:
//     emoji_shortcodes:
//       allowed: [white_check_mark, warning, rocket]
//       fallback: white_check_mark   # optional; must itself be allowed
//
// When `allowed` is non-empty, every :shortcode: in the reply that is not on
// the list is replaced with :fallback: (or removed when no usable fallback is
// set), and every Unicode emoji is replaced the same way, since a model that
// is told "only use these" still reaches for its favourites. Text inside
// inline code and fenced code blocks is left untouched. With no config the
// reply passes through unchanged.

// :name: optionally followed by a Slack skin-tone modifier (:+1::skin-tone-3:).
// The \w guards keep clock times (10:30:45) and similar prose out of it.
const SHORTCODE_RE = /(?<!\w):([a-z0-9_+-]+):(:skin-tone-[2-6]:)?(?!\w)/gi;

// A keycap (digit, # or * plus U+20E3), a flag (two regional indicators), or
// an emoji-presentation / VS16 pictograph
// with its skin-tone modifiers and ZWJ-joined parts, so a composed emoji is
// replaced once instead of leaving modifier or joiner debris behind.
const PART = String.raw`(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F)(?:\p{Emoji_Modifier}|\uFE0F)*`;
const UNICODE_EMOJI_RE = new RegExp(
  String.raw`[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|${PART}(?:\u200D\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|\uFE0F)*)*`,
  "gu",
);

// Fenced blocks first so a backtick inside a fence is not read as inline code.
const CODE_RE = /(```[\s\S]*?```|`[^`\n]*`)/g;

export function resolveEmojiShortcodeConfig(deployment) {
  const config = deployment?.response?.emoji_shortcodes;
  if (!config || !Array.isArray(config.allowed)) return null;
  // Shortcodes are matched case-insensitively, so compare in lower case.
  const allowed = new Set(config.allowed.map((name) => String(name ?? "").trim().toLowerCase()).filter(Boolean));
  if (!allowed.size) return null;
  const fallback = String(config.fallback ?? "").trim().toLowerCase();
  return { allowed, fallbackToken: fallback && allowed.has(fallback) ? `:${fallback}:` : "" };
}

function normalizeSegment(text, { allowed, fallbackToken }) {
  return text
    .replace(SHORTCODE_RE, (match, name, skinTone = "") => {
      const key = name.toLowerCase();
      return allowed.has(key) ? `:${key}:${skinTone}` : fallbackToken;
    })
    .replace(UNICODE_EMOJI_RE, fallbackToken);
}

export function normalizeEmojiShortcodes(responseText, deployment) {
  const config = resolveEmojiShortcodeConfig(deployment);
  if (!config || !responseText) return responseText;
  const normalized = String(responseText)
    .split(CODE_RE)
    .map((segment, index) => (index % 2 === 1 ? segment : normalizeSegment(segment, config)))
    .join("");
  // An emoji-only reply with no fallback leaves nothing worth posting.
  return normalized.trim() ? normalized : "";
}
