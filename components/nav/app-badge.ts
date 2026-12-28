"use client";

import { useEffect } from "react";

type BadgeNavigator = Navigator & {
  setAppBadge?: (count?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
};

/** The Badging API is here (it only shows on an installed app's icon). */
export function appBadgeSupported(): boolean {
  return typeof navigator !== "undefined" && typeof (navigator as BadgeNavigator).setAppBadge === "function";
}

/** Running as an installed app window rather than a browser tab. */
export function isInstalledApp(): boolean {
  if (typeof window === "undefined") return false;
  if ((navigator as Navigator & { standalone?: boolean }).standalone) return true;
  return ["standalone", "window-controls-overlay", "minimal-ui", "fullscreen"].some((mode) => window.matchMedia?.(`(display-mode: ${mode})`).matches);
}

/** Show `count` on the installed app's icon, cleared at zero. A no-op where the Badging API is missing. */
export function setAppBadgeCount(count: number): void {
  const nav = typeof navigator !== "undefined" ? (navigator as BadgeNavigator) : null;
  if (!nav?.setAppBadge) return;
  // Rejects when the platform wants a permission the person hasn't given (iOS, Safari web apps).
  const done = count > 0 ? nav.setAppBadge(count) : nav.clearAppBadge ? nav.clearAppBadge() : nav.setAppBadge(0);
  done?.catch?.(() => {});
}

/** Keep the app icon badge at `count` while `ready` (the inbox has loaded). */
export function useAppBadge(count: number, ready: boolean) {
  useEffect(() => {
    if (ready) setAppBadgeCount(count);
  }, [count, ready]);
}
