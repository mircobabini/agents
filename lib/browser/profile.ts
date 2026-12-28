/** The shared-browser profile for a chat: each workspace gets its own logins and tabs. */
export function browserProfileFor(workspaceId: string | null | undefined): string {
  const id = String(workspaceId || "").replace(/[^a-z0-9_-]/gi, "").slice(0, 37);
  return id ? `ws-${id}` : "default";
}
