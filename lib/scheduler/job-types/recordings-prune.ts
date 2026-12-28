import { z } from "zod";
import { listExpiredAttachments, markAttachmentMediaRemoved } from "@/lib/db";
import { UPLOADS_DIR } from "@/lib/attachments";
import { removeRecordingVideo } from "@/lib/recordings";
import { pruneStaleRecordingUploads } from "@/lib/recording-uploads";
import type { SchedulerJobType } from "@/lib/scheduler/types";

export const recordingsPruneJobType: SchedulerJobType = {
  id: "recordings:prune",
  label: "Remove expired screen recordings",
  description:
    "Deletes the video file of quick screen recordings once they expire (RECORDING_RETENTION_DAYS, 30 by default), with its stills and Gemini copy. The attachment and its transcript stay. HQ recordings are kept. Also removes recording uploads that were never finished. Runs whether or not screen recording is still switched on, so expiry keeps working after it's turned off.",
  sourcePath: "lib/scheduler/job-types/recordings-prune.ts",
  configSchema: z.object({}),
  defaults: {},
  maxRuntimeMs: 10 * 60 * 1000,
  async run(_config, ctx) {
    let removed = 0;
    let failed = 0;
    // One batch a run; anything left (or that failed) is tried again next run.
    for (const att of listExpiredAttachments(new Date().toISOString(), 500)) {
      if (ctx.signal.aborted) break;
      try {
        await removeRecordingVideo(att);
        markAttachmentMediaRemoved(att.id);
        removed++;
      } catch (err) {
        failed++;
        ctx.log(`Couldn't remove ${att.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const stale = await pruneStaleRecordingUploads(UPLOADS_DIR);
    return {
      status: failed ? "partial" : "ok",
      summary: `Removed ${removed} expired recording${removed === 1 ? "" : "s"}${stale ? ` and ${stale} unfinished upload${stale === 1 ? "" : "s"}` : ""}${failed ? `; ${failed} couldn't be removed` : ""}`,
    };
  },
};
