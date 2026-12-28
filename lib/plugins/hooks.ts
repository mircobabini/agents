/**
 * WordPress-style hook system for Stranger Agents plugins.
 *
 * Two primitives:
 * - Filters: transform a value through a chain of callbacks (like apply_filters)
 * - Actions: fire callbacks at a specific point (like do_action)
 *
 * Callbacks run in priority order (lower = earlier, default 10).
 * Works on both server and client — no React or Node deps.
 */

type FilterCallback = (value: any, ...args: any[]) => any; // eslint-disable-line @typescript-eslint/no-explicit-any
type ActionCallback = (...args: any[]) => void; // eslint-disable-line @typescript-eslint/no-explicit-any

type HookEntry<T> = {
  callback: T;
  priority: number;
};

const hooksGlobal = globalThis as typeof globalThis & {
  __agentsHooks?: {
    filters: Map<string, HookEntry<FilterCallback>[]>;
    actions: Map<string, HookEntry<ActionCallback>[]>;
    registered?: Set<string>;
  };
};
const { filters, actions } = hooksGlobal.__agentsHooks ??= {
  filters: new Map(),
  actions: new Map(),
};
export const registeredHookGroups = hooksGlobal.__agentsHooks.registered ??= new Set<string>();

function insertSorted<T>(list: HookEntry<T>[], entry: HookEntry<T>): void {
  const idx = list.findIndex((e) => e.priority > entry.priority);
  if (idx === -1) list.push(entry);
  else list.splice(idx, 0, entry);
}

// ─── Filters ───

/**
 * Register a filter callback.
 * The callback receives the current value and returns a (possibly modified) value.
 *
 * @example
 * addFilter('sidebar:menuItems', (items) => [...items, { id: 'voices', label: 'Voices' }]);
 */
export function addFilter(
  hookName: string,
  callback: FilterCallback,
  priority = 10,
): void {
  if (!filters.has(hookName)) filters.set(hookName, []);
  insertSorted(filters.get(hookName)!, { callback, priority });
}

/**
 * Run a value through all registered filter callbacks.
 *
 * @example
 * const items = applyFilters('sidebar:menuItems', defaultItems);
 */
export function applyFilters<T>(hookName: string, value: T, ...args: unknown[]): T {
  const hooks = filters.get(hookName);
  if (!hooks || hooks.length === 0) return value;

  let result = value;
  for (const { callback } of hooks) {
    result = callback(result, ...args);
  }
  return result;
}

// ─── Actions ───

/**
 * Register an action callback.
 * Actions are fire-and-forget — no return value.
 *
 * @example
 * addAction('thread:created', (threadId) => console.log('New thread:', threadId));
 */
export function addAction(
  hookName: string,
  callback: ActionCallback,
  priority = 10,
): void {
  if (!actions.has(hookName)) actions.set(hookName, []);
  insertSorted(actions.get(hookName)!, { callback, priority });
}

/**
 * Fire all action callbacks for a hook.
 *
 * @example
 * doAction('thread:created', threadId);
 */
export function doAction(hookName: string, ...args: unknown[]): void {
  const hooks = actions.get(hookName);
  if (!hooks) return;
  for (const { callback } of hooks) {
    callback(...args);
  }
}
