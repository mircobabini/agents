// Discord has no Block Kit — footers and progress are plain markdown with
// unicode emoji (Discord renders :shortcode: only for custom/guild emoji, not
// the Slack standard set, so use literal unicode here).
import { appendFooters, createToolStatusFormatter } from "../tool-status.js";

const TOOL_EMOJI_MAP = {
  recall_memory: "🧠",
  store_memory: "🧠",
  browse_code: "🔍",
  list_code: "📂",
  search_code: "🔍",
  read_file: "📄",
  write_file: "📝",
  list_directory: "📂",
  run_command: "⚡",
  read_url: "📖",
  web_fetch: "🌐",
  search_messages: "💬",
  get_thread_messages: "💬",
  get_recent_messages: "💬",
  summarize_chat: "🗒️",
  export_content: "📎",
  add_idea: "💡",
  verify_claims: "✅",
  double_take: "👀",
};

export { appendFooters };

export const { buildToolsFooter, buildModelFooter, buildProgressLine } = createToolStatusFormatter({
  emojiMap: TOOL_EMOJI_MAP,
  fallbackEmoji: "🔧",
  footerPrefix: "-# ",
  thinkingEmoji: "💭",
  ellipsis: "…",
});
