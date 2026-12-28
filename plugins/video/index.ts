/**
 * Video Plugin for Stranger Agents.
 *
 * Contributes:
 * - the "video-studio" workspace template (workspaces/video-studio.md), picked
 *   up by lib/workspaces.ts from plugins/<name>/workspaces/ like music-studio
 * - the mechanical scripts every video job calls (scripts/*.py: fetch-audio,
 *   fetch-logos, beat-map, contact-sheet, render, loudness, package,
 *   review-page) and the worker instructions (worker/WORKER.md)
 * - the video job types (job-types.ts, prompts in jobs/*.md) through `jobs:types`:
 *   video:animatic (fans out to video:option runs, then video:review),
 *   video:revise, video:deliver
 *
 * Workers never re-derive ffmpeg/HyperFrames flags; they run these scripts
 * inside the project workspace. Every video job type mounts the scripts and
 * WORKER.md read-only into the jail at /opt/job/ (job type `mounts`), so the
 * app never writes into a job-controlled workspace. The review page is
 * published app-side when a step finishes, so workers never hold an artifact key.
 */

import { addFilter } from "@/lib/plugins/hooks";
import type { StrangerAgentsPlugin } from "@/lib/plugins/types";
import type { JobTypeDefinition } from "@/lib/jobs/types";
import { maxMediaBundleBytes, maxMediaFileBytes } from "@/lib/publish-dir";
import { videoJobTypes } from "./job-types";
import { videoMounts, videoPromptsDir } from "./tools";

const videoPlugin: StrangerAgentsPlugin = {
  name: "video",
  label: "Video",
  description: "Video studio workspace, the render/beat-map/package scripts, and background video jobs (animatic, revise, deliver)",

  register() {
    addFilter("jobs:types", (types: JobTypeDefinition[]) => [
      ...types,
      ...videoJobTypes({
        mounts: () => videoMounts(),
        publish: async (req) => {
          const { publishWorkspaceFolder } = await import("@/lib/jobs/publish");
          return publishWorkspaceFolder({ ...req, media: true });
        },
        readJson: async (workspaceId, rel) => {
          const { readWorkspaceJson } = await import("@/lib/jobs/publish");
          return readWorkspaceJson(workspaceId, rel);
        },
        promptsDir: videoPromptsDir(),
        caps: { bundleBytes: maxMediaBundleBytes(), fileBytes: maxMediaFileBytes() },
      }),
    ]);
  },
};

export default videoPlugin;
