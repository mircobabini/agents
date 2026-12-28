/**
 * Walkie activity relay (Slack by default, or any registered gateway messenger
 * such as Ember via `platform: "ember"`). Backwards-compatible wrapper around
 * `ActivityRelay`.
 */

import { ActivityRelay } from "../relay.js";

export class WalkieSlackRelay extends ActivityRelay {
  constructor(opts) {
    super({
      sourceLabel: "walkie",
      inboundIcon: "📡",
      outboundIcon: "🪨",
      ...opts,
    });
  }
}
