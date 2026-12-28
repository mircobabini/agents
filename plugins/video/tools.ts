/**
 * Where the video scripts live and where a jailed job sees them.
 * Pure (node:path only) so job-type tests can use it without the app.
 */
import { join } from "node:path";
import type { JobMount } from "../../lib/jobs/types";

/** Inside the jail: the scripts folder and the worker instructions, both read-only. */
export const VIDEO_TOOLS_PATH = "/opt/job/video-tools";
export const VIDEO_WORKER_DOC_PATH = "/opt/job/WORKER.md";

/** Absolute host path of the bundled scripts. */
export function videoScriptsDir(): string {
  return join(/*turbopackIgnore: true*/ process.cwd(), "plugins", "video", "scripts");
}

/** Absolute host path of the worker instructions a video job reads first. */
export function videoWorkerDoc(): string {
  return join(/*turbopackIgnore: true*/ process.cwd(), "plugins", "video", "worker", "WORKER.md");
}

/** Absolute host path of the job prompt templates (jobs/*.md). */
export function videoPromptsDir(): string {
  return join(/*turbopackIgnore: true*/ process.cwd(), "plugins", "video", "jobs");
}

/**
 * Read-only bind mounts for every video job: the scripts and WORKER.md go into
 * the jail at /opt/job/, so nothing is ever copied into the job-writable workspace.
 */
export function videoMounts(opts: { scriptsDir?: string; workerDoc?: string } = {}): JobMount[] {
  return [
    { source: opts.scriptsDir ?? videoScriptsDir(), target: VIDEO_TOOLS_PATH },
    { source: opts.workerDoc ?? videoWorkerDoc(), target: VIDEO_WORKER_DOC_PATH },
  ];
}
