export type WorkspaceInspectorTab = "settings" | "manifest" | "files";

/** Admin inspector tabs shown in WorkspacesView: Manifest only exists for managed workspaces, and Terminal lives in the chat workspace panel. */
export function workspaceInspectorTabs(kind: string): WorkspaceInspectorTab[] {
  return kind === "managed" ? ["settings", "manifest", "files"] : ["settings", "files"];
}
