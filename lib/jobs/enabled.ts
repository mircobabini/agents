/**
 * Background jobs sit behind the `jobs` feature flag (Settings → Features, or
 * STRANGER_AGENTS_FEATURES=jobs). Off, the engine idles, /api/jobs/* answers
 * 404, and chats get no `jobs` tools or prompt section.
 */
import { isFeatureEnabled } from "@/lib/features";

export function jobsEnabled(): boolean {
  return isFeatureEnabled("jobs");
}
