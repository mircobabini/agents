/**
 * Shared jsdom VirtualConsole for the feeds reader/discover pipeline.
 *
 * jsdom can't parse modern CSS (@layer, container queries, etc.) that many
 * remote pages ship. On every failure it emits a `jsdomError` carrying the
 * entire offending stylesheet, which the default VirtualConsole dumps to
 * console.error. Fetching dozens of feeds an hour turned the journal into a
 * wall of multi-kilobyte CSS blobs.
 *
 * This VirtualConsole throttles that one benign, unactionable error to once
 * per 24h (process-wide) and logs a single terse line instead of the sheet.
 * Every other jsdom error still passes straight through to console.error.
 */

import { VirtualConsole } from "jsdom";

const CSS_WARN_INTERVAL_MS = 24 * 60 * 60 * 1000;
const CSS_ERROR_MARKER = "Could not parse CSS stylesheet";

// Process-wide so the throttle holds across every JSDOM instance.
let lastCssWarnAt = 0;
let suppressedSinceWarn = 0;

export function quietJsdomConsole(): VirtualConsole {
  const vc = new VirtualConsole();
  vc.on("jsdomError", (err: Error) => {
    if (err?.message?.includes(CSS_ERROR_MARKER)) {
      suppressedSinceWarn += 1;
      const now = Date.now();
      if (now - lastCssWarnAt >= CSS_WARN_INTERVAL_MS) {
        const dropped = suppressedSinceWarn - 1;
        const tail = dropped > 0 ? ` (${dropped} more suppressed since last notice)` : "";
        console.warn(
          `[jsdom] Could not parse CSS stylesheet on a remote page. Benign, suppressing repeats for 24h${tail}.`,
        );
        lastCssWarnAt = now;
        suppressedSinceWarn = 0;
      }
      return;
    }
    // Anything that isn't the CSS-parse noise still gets surfaced in full.
    console.error(err);
  });
  return vc;
}
