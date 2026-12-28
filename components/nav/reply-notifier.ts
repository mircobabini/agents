"use client";

import { useEffect, useRef, useState } from "react";

/** Input in a focused tab within this window means the person is at the app. */
const PRESENT_MS = 2 * 60_000;
const PRESENCE_KEY = "agents-presence";
const LOCK_NAME = "agents-reply-notifier";

type Presence = { at: number; focused: boolean };

function readPresence(): Presence | null {
  try { return JSON.parse(localStorage.getItem(PRESENCE_KEY) || "null"); } catch { return null; }
}

function writePresence(p: Presence) {
  try { localStorage.setItem(PRESENCE_KEY, JSON.stringify(p)); } catch { /* private mode */ }
}

/** True when some tab of the app in this browser is focused and was used in the last two minutes. */
export function isPresentInBrowser(now = Date.now()): boolean {
  const p = readPresence();
  return !!p && p.focused && now - p.at < PRESENT_MS;
}

/**
 * Desktop notifications (replies, decision cards, chats that need you) without duplicates: every tab records presence
 * (shared through localStorage), and one tab, elected with the Web Locks API,
 * shows notifications. When that tab closes, another takes the lock. Nothing
 * pops up while the person is actively using the app in this browser.
 */
export function useReplyNotifier(enabled: boolean, opts: { onPresence?: (focused: boolean) => void } = {}) {
  const [isNotifier, setIsNotifier] = useState(false);
  const lastWrite = useRef(0);
  const onPresenceRef = useRef(opts.onPresence);
  useEffect(() => {
    onPresenceRef.current = opts.onPresence;
    // Reporting can switch on after load (feature flags arrive late): send this tab's state now.
    opts.onPresence?.(document.visibilityState === "visible" && document.hasFocus());
  }, [opts.onPresence]);

  // Presence: focus, blur, and throttled input.
  useEffect(() => {
    const mark = (focused: boolean, force = false) => {
      const now = Date.now();
      if (!force && now - lastWrite.current < 15_000) return;
      lastWrite.current = now;
      writePresence({ at: now, focused });
      onPresenceRef.current?.(focused);
    };
    const onInput = () => { if (document.hasFocus()) mark(true); };
    const onFocus = () => mark(true, true);
    const onBlur = () => mark(false, true);
    // A closed tab or a backgrounded app stops counting as present right away.
    const onPageHide = () => mark(false, true);
    const onVisibility = () => mark(document.visibilityState === "visible" && document.hasFocus(), true);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibility);
    for (const type of ["keydown", "pointerdown", "pointermove", "wheel", "touchstart"]) window.addEventListener(type, onInput, { passive: true });
    if (document.hasFocus()) mark(true, true);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibility);
      for (const type of ["keydown", "pointerdown", "pointermove", "wheel", "touchstart"]) window.removeEventListener(type, onInput);
    };
  }, []);

  // Leader election: hold the lock until notifications are turned off or the tab closes.
  useEffect(() => {
    if (!enabled) return;
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    if (!locks) {
      // No Web Locks: every tab notifies, and the shared notification tag collapses duplicates.
      const t = setTimeout(() => setIsNotifier(true), 0);
      return () => { clearTimeout(t); setIsNotifier(false); };
    }
    const abort = new AbortController();
    let release: () => void = () => {};
    locks.request(LOCK_NAME, { signal: abort.signal }, () => {
      setIsNotifier(true);
      return new Promise<void>((resolve) => { release = resolve; });
    }).catch(() => { /* aborted while waiting */ });
    return () => {
      abort.abort();
      release();
      setIsNotifier(false);
    };
  }, [enabled]);

  /** Whether a notification raised now would show: this tab is the notifier and the person isn't at the app. */
  function canNotify(): boolean {
    if (!enabled || !isNotifier || isPresentInBrowser()) return false;
    return typeof Notification !== "undefined" && Notification.permission === "granted";
  }

  /** Show a notification if canNotify(); `tag` is the same in every tab, so a second copy replaces the first. */
  function notify(opts: { tag: string; title: string; body: string; onClick: () => void }) {
    if (!canNotify()) return;
    const note = new Notification(opts.title, { body: opts.body, tag: opts.tag });
    note.onclick = () => { window.focus(); opts.onClick(); note.close(); };
  }

  return { isNotifier, canNotify, notify };
}
