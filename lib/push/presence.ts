/**
 * Whether a person is using the app right now, on any device: each open tab
 * reports, under its own id, the same presence the in-tab notifier uses
 * (focused, input in the last two minutes), and reports not focused when it
 * is hidden or closed. In memory; a restart forgets it, which only means a push
 * may go out until the next report.
 */
export const PRESENT_MS = 2 * 60_000;

/** Most tabs remembered per person; past it the least recently heard from is dropped. */
export const MAX_TABS_PER_USER = 32;

type Entry = { at: number; focused: boolean };

const g = globalThis as typeof globalThis & { __agentsPushPresence?: Map<number, Map<string, Entry>> };
const byUser = (g.__agentsPushPresence ??= new Map());

export function notePresence(userId: number, tabId: string, focused: boolean, now = Date.now()): void {
  let devices = byUser.get(userId);
  if (!devices) byUser.set(userId, (devices = new Map()));
  const id = tabId.slice(0, 64);
  // Re-inserting keeps the map in last-heard order, so the oldest tab is first.
  devices.delete(id);
  devices.set(id, { at: now, focused });
  for (const [key, e] of devices) if (now - e.at > PRESENT_MS) devices.delete(key);
  while (devices.size > MAX_TABS_PER_USER) devices.delete(devices.keys().next().value as string);
}

/** Tabs remembered for a person (tests). */
export function presenceTabCount(userId: number): number {
  return byUser.get(userId)?.size ?? 0;
}

export function isPresent(userId: number, now = Date.now()): boolean {
  const devices = byUser.get(userId);
  if (!devices) return false;
  for (const e of devices.values()) if (e.focused && now - e.at < PRESENT_MS) return true;
  // Nobody here: forget the person until a tab reports again.
  if ([...devices.values()].every((e) => now - e.at > PRESENT_MS)) byUser.delete(userId);
  return false;
}
