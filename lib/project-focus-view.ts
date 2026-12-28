import type { WorkspaceLayout } from "./workspace-layout";

/** Whether any of `viewIds` is currently visible in the loaded workspace layout. */
export function workspaceViewsVisible(
  store: { loaded: boolean; raw: WorkspaceLayout | null },
  defaultId: string,
  stack: boolean,
  viewIds: readonly string[],
): boolean {
  if (!store.loaded) return false;
  const open = store.raw?.open ?? [defaultId];
  const shown = stack ? open : [open[0] ?? defaultId];
  const maximized = store.raw?.maximized && open.includes(store.raw.maximized) ? store.raw.maximized : null;
  return shown.some((id) => viewIds.includes(id) && (!stack || (
    (!maximized || maximized === id) &&
    (!store.raw?.collapsed.includes(id) || maximized === id)
  )));
}

/** Whether Files or Changed is visible in the loaded workspace layout. */
export function projectFocusViewOpen(store: { loaded: boolean; raw: WorkspaceLayout | null }, defaultId: string, stack: boolean): boolean {
  return workspaceViewsVisible(store, defaultId, stack, ["files", "changed"]);
}
