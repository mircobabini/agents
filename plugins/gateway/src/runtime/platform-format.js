// Platforms whose clients render standard Markdown and unicode emoji, so Slack
// mrkdwn escaping (&amp; &lt; &gt;) and :shortcodes: must not be applied.
const STANDARD_MARKDOWN_PLATFORMS = new Set(["discord", "android"]);

export function usesStandardMarkdown(platform) {
  return STANDARD_MARKDOWN_PLATFORMS.has(platform);
}
