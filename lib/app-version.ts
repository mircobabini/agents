/** Build identity helpers shared between the server (SSE/health) and client update check. */

export function formatBuildId(sha?: string | null, timestamp?: string | null): string | null {
  const rawSha = sha?.trim() || "";
  const cleanSha = rawSha && rawSha !== "unknown" ? rawSha : "";
  const cleanTs = timestamp?.trim() || "";
  if (cleanSha && cleanTs) return `${cleanSha}:${cleanTs}`;
  return cleanSha || cleanTs || null;
}

export function currentBuildId(): string | null {
  return formatBuildId(process.env.NEXT_PUBLIC_BUILD_SHA, process.env.NEXT_PUBLIC_BUILD_TIMESTAMP);
}

/** Any build ID mismatch (forward deploy or rollback) counts so clients stay aligned with the server. */
export function isDifferentBuild(clientBuildId: string | null, serverBuildId: string | null): boolean {
  if (!clientBuildId || !serverBuildId) return false;
  return clientBuildId !== serverBuildId;
}
