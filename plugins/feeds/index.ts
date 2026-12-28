/**
 * Feeds Plugin for Stranger Agents.
 *
 * Per-agent RSS/Atom feed subscriptions, deduped across agents, plus the
 * research-note layer that downstream composition skills query from.
 *
 * Capabilities:
 * - read_url tool: single fetch+extract engine, drives chat reads and feed
 *   fetching
 * - Feed CRUD tools (subscribe / unsubscribe / list / fetch / list-items)
 * - Note tools (save_note for summary / highlight / take)
 * - agents-cli `feeds` subcommand
 * - Admin dashboard panel
 * - Research skill (skim → distill → note)
 *
 * Schema lives in core lib/db.ts (agents cache + feeds + feed_items +
 * agent_feeds + agent_feed_state + agent_reads + agent_notes).
 */

import { addFilter } from "@/lib/plugins/hooks";
import type { StrangerAgentsPlugin } from "@/lib/plugins/types";
import { isFeatureEnabled, type FeatureDef } from "@/lib/features";
import { anyAgentDigestFiles } from "@/lib/agent-digest";
import { workspacePluginAllows, type WorkspacePolicyContext } from "@/lib/workspaces";
import { buildReadUrlTool } from "./tools/read-url";
import { maybeBuildAgentFeedTools } from "./tools/agent-feeds";
import { registerFeedsHooks } from "./hooks";
import { feedsSchedulerJobTypes } from "./lib/scheduler-job-types";
import { VIDEO_WATCH_FEATURE } from "./lib/watch-flag";

const feedsPlugin: StrangerAgentsPlugin = {
  name: "feeds",
  label: "Feeds",
  description:
    "Per-agent feed subscriptions, depth-based reading (skim/read/deep), and atomic research notes (summary/highlight/take) for downstream composition skills.",

  register() {
    // UI hooks (sidebar menu item + plugin view + dashboard widget card).
    // Also auto-registered client-side via lib/plugins/client.ts.
    registerFeedsHooks();
    addFilter("features:list", (features: FeatureDef[]) => [
      ...features,
      {
        id: "feeds",
        label: "Feeds",
        description: "Per-agent feed subscriptions, skim/read/deep reading, and research notes.",
        stage: "stable",
      },
      {
        id: "feeds.weekly_digest",
        parent: "feeds",
        label: "Weekly reading digest",
        description: "A weekly summary of what each agent read, built from its reading history.",
        stage: "experimental",
        inUse: anyAgentDigestFiles,
      },
      {
        id: "feeds.digest_posts",
        parent: "feeds",
        label: "Digest posts",
        description: "Newsletter-style posts an agent writes from its own reads and notes, on a schedule (feeds:digest_post jobs).",
        stage: "experimental",
      },
      {
        id: VIDEO_WATCH_FEATURE,
        parent: "feeds",
        label: "Video watching",
        description: "Agents watch YouTube videos with Gemini (frames and audio) on top of transcripts: a feeds-cycle watch pass for subscriptions set to auto/always, and read_url's watch option in chat (capped per agent per hour). Needs GOOGLE_AI_API_KEY or GEMINI_API_KEY; each watch is a paid Gemini call. Subscriptions default to watch_mode never.",
        stage: "experimental",
      },
    ]);
    addFilter("scheduler:jobTypes", (types: unknown[]) => [
      ...types,
      ...feedsSchedulerJobTypes,
    ]);

    // Tool registration receives an optional context arg with activeAgentSlug
    // (passed by app/api/chat/route.ts). When an agent is in scope, add the
    // agent-scoped feed tools (list_my_feeds, subscribe_feed, read_my_item,
    // etc.) so the model can act on its own subscriptions and reading.
    addFilter(
      "tools:register",
      (tools: Record<string, unknown>, ctx?: WorkspacePolicyContext) => {
        if (!workspacePluginAllows(ctx?.workspacePolicy, "feeds", "tools", "feeds")) return tools;
        if (!isFeatureEnabled("feeds")) return tools;
        return {
          ...tools,
          read_url: buildReadUrlTool(ctx?.activeAgentSlug),
          ...maybeBuildAgentFeedTools(ctx?.activeAgentSlug),
        };
      },
    );
  },
};

export default feedsPlugin;
