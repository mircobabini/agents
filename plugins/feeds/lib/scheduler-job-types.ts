import { z } from "zod";
import { refreshAllAgentInterests } from "@/lib/agent-interests";
import { generateAllAgentDigests } from "@/lib/agent-digest";
import type { SchedulerJobType } from "@/lib/scheduler/types";
import {
  DIGEST_POST_DEFAULTS,
  digestPostConfigSchema,
  withDigestPostDefaults,
} from "./digest-config";
import { runDigestPost } from "./digest-posts";
import {
  FEEDS_CYCLE_DEFAULTS,
  feedsCycleConfigSchema,
  feedsCycleMaxRuntimeMs,
  runFeedsCycle,
} from "./cycle";

const interestsSchema = z.object({ force: z.boolean() });
const digestSchema = z.object({ force: z.boolean() });
const digestPostSchema = z.preprocess(withDigestPostDefaults, digestPostConfigSchema);

export const feedsSchedulerJobTypes: SchedulerJobType[] = [
  {
    id: "feeds:cycle",
    feature: "feeds",
    label: "Feeds cycle",
    description: "Refreshes feeds and runs fair-share reading passes.",
    sourcePath: "plugins/feeds/lib/cycle.ts",
    configSchema: feedsCycleConfigSchema,
    defaults: FEEDS_CYCLE_DEFAULTS,
    // Read when each run starts, so it follows the feeds.video_watch flag.
    get maxRuntimeMs() {
      return feedsCycleMaxRuntimeMs();
    },
    run: (config, ctx) =>
      runFeedsCycle(feedsCycleConfigSchema.parse(config), ctx),
  },
  {
    id: "feeds:refresh_interests",
    feature: "feeds",
    label: "Refresh agent interests",
    sourcePath: "lib/agent-interests.ts",
    configSchema: interestsSchema,
    defaults: { force: false },
    maxRuntimeMs: 600_000,
    async run(config) {
      const results = await refreshAllAgentInterests(
        interestsSchema.parse(config),
      );
      const failed = results.filter((result) => !result.ok);
      if (results.length && failed.length === results.length) {
        throw new Error(
          failed
            .map(
              (result) =>
                `${result.agentSlug}: ${result.error || result.reason}`,
            )
            .join("\n"),
        );
      }
      return {
        status: failed.length ? "partial" : "ok",
        summary: `${results.length - failed.length}/${results.length} agent interests refreshed or current`,
      };
    },
  },
  {
    id: "feeds:weekly_digest",
    feature: "feeds.weekly_digest",
    label: "Weekly reading digest",
    description:
      "Deterministic pass over the last 7 days of agent_reads per agent: top themes, standout items, emerging interests. Writes a digest file and stores an AutoMem recap by default.",
    sourcePath: "lib/agent-digest.ts",
    configSchema: digestSchema,
    defaults: { force: false },
    maxRuntimeMs: 600_000,
    async run(config) {
      const results = await generateAllAgentDigests(digestSchema.parse(config));
      const failed = results.filter((result) => !result.ok);
      if (results.length && failed.length === results.length) {
        throw new Error(
          failed
            .map((result) => `${result.agentSlug}: ${result.error || result.reason}`)
            .join("\n"),
        );
      }
      return {
        status: failed.length ? "partial" : "ok",
        summary: `${results.length - failed.length}/${results.length} agent digests generated or current`,
      };
    },
  },
  {
    id: "feeds:digest_post",
    feature: "feeds.digest_posts",
    label: "Digest post",
    description:
      "Writes one markdown post for one agent from its recent reading history. The job schedule is the cadence. Skips when nothing new was read since the last post; a ledger keeps items from being covered twice.",
    sourcePath: "plugins/feeds/lib/digest-posts.ts",
    configSchema: digestPostSchema,
    defaults: { agentSlug: "", ...DIGEST_POST_DEFAULTS },
    maxRuntimeMs: 600_000,
    async run(config, ctx) {
      const result = await runDigestPost(digestPostSchema.parse(config), { log: ctx.log, signal: ctx.signal });
      if (result.status === "rejected") {
        throw new Error(`${result.agentSlug}/${result.stream}: ${result.reason}`);
      }
      if (result.status === "written") {
        return {
          status: "ok",
          summary: `${result.agentSlug}/${result.stream}: wrote "${result.title}" (${result.items?.length ?? 0} items) to ${result.path}`,
        };
      }
      return { status: "ok", summary: `${result.agentSlug}/${result.stream}: skipped, ${result.reason}` };
    },
  },
];
