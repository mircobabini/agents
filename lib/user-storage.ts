/**
 * User-scoped localStorage wrapper.
 *
 * Prefixes all keys with the current user's email so multiple
 * users on the same browser don't share chat threads, settings, etc.
 *
 * Usage:
 *   setStorageUser("user@example.com");
 *   userSet("agents-voice", "studio");
 *   userGet("agents-voice"); // → "studio"
 *
 * Keys that should remain global (e.g. theme) use localStorage directly.
 */

let currentEmail: string | null = null;
const warnedSetKeys = new Set<string>();

export function setStorageUser(email: string) {
  currentEmail = email;
}

function scopedKey(key: string): string {
  if (!currentEmail) return key;
  return `${currentEmail}::${key}`;
}

export function userGet(key: string): string | null {
  return localStorage.getItem(scopedKey(key));
}

export function userSet(key: string, value: string): boolean {
  const storageKey = scopedKey(key);
  try {
    localStorage.setItem(storageKey, value);
    return true;
  } catch (error) {
    if (!warnedSetKeys.has(storageKey)) {
      warnedSetKeys.add(storageKey);
      console.warn(`[Stranger Agents] Could not cache local setting "${key}":`, error);
    }
    return false;
  }
}
