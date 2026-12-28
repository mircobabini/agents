/**
 * Text-stream transforms for the chat pipeline. Feeds streamText's
 * `experimental_transform`. This is the hook for *altering the output text* as
 * it streams — e.g. smoothing token cadence (smoothStream) or future
 * theme-driven rewrites.
 *
 * Phase 1: returns `undefined` (no transform) so streaming behaves exactly as
 * today. Themes/plugins add transforms via the `chat:textTransforms` filter:
 *
 *   import { smoothStream } from "ai";
 *   addFilter("chat:textTransforms", (list) => [...list, smoothStream({ delayInMs: 15 })]);
 *
 * Keeping the seam here (instead of inline in the route) means a theme can opt
 * into a different streaming feel without the route knowing anything about it.
 */

import type { StreamTextTransform, ToolSet } from "ai";
import { applyFilters } from "@/lib/plugins/hooks";
import type { ChatConfigContext } from "./config";

/**
 * Resolve the ordered list of stream transforms for this turn. Returns a value
 * suitable to spread into streamText's `experimental_transform` option, or
 * `undefined` when there are none (the Phase 1 default).
 */
export function composeChatTransforms<TOOLS extends ToolSet>(
  ctx: ChatConfigContext = {},
): StreamTextTransform<TOOLS>[] | undefined {
  const list = applyFilters(
    "chat:textTransforms",
    [] as StreamTextTransform<TOOLS>[],
    ctx,
  ) as StreamTextTransform<TOOLS>[];
  return list.length > 0 ? list : undefined;
}
