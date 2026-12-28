// Client-side mapping of disk-workspace file version history onto the artifact pane's versions list.
import type { Artifact, ArtifactVersion } from "./artifacts";

export type WorkspaceVersionPayload = {
  content?: string;
  createdAt: string;
  label: string;
  source: "agent" | "user" | "external";
};

function currentVersion(content: string, createdAt: string): ArtifactVersion {
  return { content, createdAt, label: "current", source: "agent" };
}

/** Server history → pane versions; the last entry always matches the file's current content. */
export function mapWorkspaceVersions(
  versions: WorkspaceVersionPayload[],
  currentContent: string,
  currentAt: string,
): ArtifactVersion[] {
  const mapped: ArtifactVersion[] = versions
    .filter((v) => typeof v.content === "string")
    .map((v) => ({ content: v.content as string, createdAt: v.createdAt, label: v.label, source: v.source }));
  const last = mapped[mapped.length - 1];
  if (!last || last.content !== currentContent) mapped.push(currentVersion(currentContent, currentAt));
  return mapped;
}

/** Keep already-loaded history when a polled refresh rebuilds the artifact, until history is refetched. */
export function carryWorkspaceVersions(prev: Artifact | undefined, next: Artifact): Artifact {
  if (!prev || prev.versions.length < 2) return next;
  const versions = [...prev.versions];
  const last = versions[versions.length - 1];
  if (last.content !== next.content) versions.push(currentVersion(next.content, next.updatedAt));
  return { ...next, versions };
}
