/**
 * Attachment configuration and helpers.
 */

import { join } from "node:path";
import { appConfig } from "@/config/app";
export { MAX_FILE_SIZE, MAX_VIDEO_FILE_SIZE, maxUploadBytes, BLOCKED_EXTENSIONS, getExtension, isBlocked } from "@/lib/attachment-rules";

import { existsSync } from "node:fs";
// Prefer agents-uploads; fall back to legacy autobrew-uploads for un-migrated data dirs
const uploadsCandidates = ["agents-uploads", "autobrew-uploads"].map((d) =>
  join(appConfig.paths.dataDir, d),
);
export const UPLOADS_DIR = uploadsCandidates.find(existsSync) ?? uploadsCandidates[0];
// MIME types we consider images (previewable)
export const IMAGE_MIME_TYPES = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml", "image/bmp",
]);

export const OVERSIZED_MESSAGE =
  "This file is too large to attach. If it should be reusable context, ask an admin to add it to the agent's reference files.";

export function isImage(mimeType: string): boolean {
  return IMAGE_MIME_TYPES.has(mimeType);
}
