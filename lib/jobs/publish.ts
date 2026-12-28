/**
 * App-side "publish without upload": copy a folder from a job's workspace into
 * a published artifact bundle. Used from job types' onComplete, so workers
 * never need an artifact API key.
 */
import { join } from "node:path";
import {
  createPublishedArtifact,
  deletePublishedArtifact,
  getDb,
  getPublishedArtifact,
  updatePublishedArtifact,
} from "@/lib/db";
import { bundleDir, deleteBundle, maxMediaBundleBytes, maxMediaFileBytes, MAX_BUNDLE_BYTES } from "@/lib/published-artifacts-storage";
import { isSafeRelativePath, publishWorkspaceDir, readRegularInside, type PublishDirOutcome, type PublishedRows } from "@/lib/publish-dir";
import { getWorkspace } from "@/lib/workspaces";

const rows: PublishedRows = {
  get: (code) => getPublishedArtifact(code),
  create: (data) => createPublishedArtifact({ ...data, fileCount: 0, totalBytes: 0, sourceArtifactId: null }),
  update: (code, patch) => void updatePublishedArtifact(code, patch),
  remove: (code) => {
    deleteBundle(code);
    deletePublishedArtifact(code);
  },
  bundleDir,
};

export type PublishFolderRequest = {
  workspaceId: string;
  /** Workspace-relative folder holding index.html. */
  dir: string;
  title: string;
  userId: number;
  threadId?: string | null;
  /** Media bundles get the larger PUBLISHED_MEDIA_MAX_BYTES cap. */
  media?: boolean;
  visibility?: "public" | "private";
};

/** Publish (or republish to the same short code) a workspace folder. Throws with a readable reason. */
export function publishWorkspaceFolder(req: PublishFolderRequest): PublishDirOutcome & { workspaceRoot: string } {
  const ws = getWorkspace(req.workspaceId);
  if (!ws || ws.status !== "ready") throw new Error("workspace unavailable");
  const outcome = publishWorkspaceDir(getDb(), rows, {
    workspaceId: ws.id,
    workspaceRoot: ws.root_path,
    dir: req.dir,
    title: req.title.slice(0, 200) || "Published folder",
    visibility: req.visibility ?? "private",
    createdBy: req.userId,
    threadId: req.threadId ?? null,
    maxBytes: req.media ? maxMediaBundleBytes() : MAX_BUNDLE_BYTES,
    maxFileBytes: req.media ? maxMediaFileBytes() : MAX_BUNDLE_BYTES,
  });
  return { ...outcome, workspaceRoot: ws.root_path };
}

/**
 * Parse a JSON file a job wrote in its workspace. Read through a no-follow
 * descriptor and capped (default 256 KB); null when missing, invalid, a
 * symlink, or anything other than a regular file inside the workspace.
 */
export function readWorkspaceJson(workspaceId: string, rel: string, maxBytes = 256 * 1024): unknown {
  const ws = getWorkspace(workspaceId);
  if (!ws || ws.status !== "ready" || !isSafeRelativePath(rel)) return null;
  try {
    return JSON.parse(readRegularInside(ws.root_path, join(ws.root_path, rel), maxBytes).toString("utf8"));
  } catch {
    return null;
  }
}
