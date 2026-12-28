/**
 * The feeds.video_watch feature flag (experimental, default off) and the
 * per-agent hourly cap on chat-triggered watches.
 */
import { isFeatureEnabled } from "@/lib/features";
import { videoWatchConfigured } from "./video-watch";

export const VIDEO_WATCH_FEATURE = "feeds.video_watch";

/** Default chat watch attempts per agent per rolling hour (STRANGER_AGENTS_VIDEO_CHAT_WATCHES_PER_HOUR). */
export const DEFAULT_CHAT_WATCHES_PER_HOUR = 5;

export function videoWatchEnabled(): boolean {
  return isFeatureEnabled(VIDEO_WATCH_FEATURE);
}

/** Flag on and a Gemini key configured. */
export function videoWatchAvailable(): boolean {
  return videoWatchEnabled() && videoWatchConfigured();
}

/** Per-agent feeds lock TTL; longer while video watching is on, since watches can take minutes. */
export function feedsAgentLockMs(watching = videoWatchEnabled()): number {
  return watching ? 1_500_000 : 900_000;
}

export function chatWatchesPerHour(env: Record<string, string | undefined> = process.env): number {
  const raw = env.STRANGER_AGENTS_VIDEO_CHAT_WATCHES_PER_HOUR?.trim();
  if (!raw) return DEFAULT_CHAT_WATCHES_PER_HOUR;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_CHAT_WATCHES_PER_HOUR;
}
