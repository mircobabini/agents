/**
 * Helpers for opening published artifact URLs across browser tabs and installed PWAs.
 *
 * Inside a mobile standalone PWA (Android Chrome WebAPK, `display-mode: standalone`
 * with a coarse pointer), opening a same-origin `/artifacts/<code>` link with `_blank`
 * spawns a second standalone PWA window with an empty back stack, so Android's back
 * swipe exits the app. Navigating in the same tab builds normal history
 * (`/#artifacts` -> `/artifacts/<code>`) so the native back gesture returns to the
 * app cleanly without framing the artifact. Desktop PWAs (no back swipe) and iOS
 * home-screen apps (`navigator.standalone`, which already use an in-app Safari sheet)
 * keep opening in a new window/sheet.
 */

type MatchMediaFn = (query: string) => { matches: boolean };

/** True when running inside a coarse-pointer (mobile) standalone PWA. */
export function shouldKeepArtifactInApp(matchMedia?: MatchMediaFn): boolean {
  const mm =
    matchMedia ??
    (typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia.bind(window)
      : null);
  if (!mm) return false;
  return mm("(display-mode: standalone)").matches && mm("(pointer: coarse)").matches;
}

export function isSameOriginArtifactUrl(href: string | null | undefined, currentOrigin: string): boolean {
  if (!href || !currentOrigin) return false;
  try {
    const url = new URL(href, currentOrigin);
    return url.origin === currentOrigin && /^\/artifacts\/[^/]+/.test(url.pathname);
  } catch {
    return false;
  }
}

export function shouldOpenArtifactInSameTab(
  href: string | null | undefined,
  opts: { keepInApp: boolean; currentOrigin: string },
): boolean {
  return opts.keepInApp && isSameOriginArtifactUrl(href, opts.currentOrigin);
}

export function openArtifactUrl(
  url: string,
  opts: { keepInApp: boolean; win?: Pick<Window, "location" | "open"> },
): void {
  const win = opts.win ?? (typeof window !== "undefined" ? window : null);
  if (!win) return;
  if (shouldOpenArtifactInSameTab(url, { keepInApp: opts.keepInApp, currentOrigin: win.location.origin })) {
    win.location.assign(url);
    return;
  }
  win.open(url, "_blank", "noopener,noreferrer");
}
