# Pi same-process session bridge prototype

This companion extension exposes an authenticated NDJSON control/event stream from the live interactive Pi process. It does not replace Herdr's Pi integration and is intentionally opt-in:

```bash
PI_SESSION_BRIDGE_SOCKET=/absolute/path/pi.sock \
PI_SESSION_BRIDGE_TOKEN='random-secret' \
pi -e /absolute/path/pi-extension.mjs
```

The socket is `0600`; newly created parent directories request `0700`. The caller must secure an existing parent directory. The first client frame must be `{"type":"hello","protocol":1,"token":"..."}`. `ready` reports the native Pi session ID; every mutating command must echo that ID as `sessionId` so stale clients cannot steer or abort a replacement session.

Supported commands are `input`, `abort`, and `status`. `input.deliverAs` is explicitly `steer` or `followUp`; its content may contain text and base64 images. Generic files are pre-materialized by the caller and passed as readable absolute paths in `files`. The extension canonicalizes each path, verifies it is a readable regular file, inserts the path manifest into native user content, and persists the manifest in the Pi session. The gateway remains responsible for constraining attachment paths to its session-owned root before it calls this trusted local surface.

The command response says `dispatched`, not accepted or completed: Pi's extension API schedules `sendUserMessage()` without returning its asynchronous outcome. Observe the separate native `input`, state, output, and output-status events. Native input events do not carry a request ID, so the protocol deliberately does not invent correlation.

Only assistant text is exported. Thinking blocks, tool calls/results, and raw terminal keystrokes are never emitted. Streaming `output_delta` frames are provisional and keyed by `messageId`; a consumer reconciles them with completed `commentary` or `final` output. A final is held until Pi's `agent_settled` event. Error, length, aborted, and deferred stops produce `output_status` rather than a false final.

Command-ID deduplication is bounded and per connection. Durable cross-client/restart delivery belongs in the gateway core. `abort` immediately calls `ctx.abort()` and invalidates bridge inputs that were queued before the abort, but Pi exposes no extension API for clearing already-native queued follow-ups.

On successful new/resume/fork replacement, Pi emits `session_shutdown`; the extension then sends `disconnect: session_switch`, closes clients, and removes its socket. A canceled `session_before_switch` does not disconnect.

## Verification boundary

The installed Pi 0.84.1 interactive TUI was tested in a separately named Herdr server. Same-process text injection, output, and abort were observed live. The test server is stopped; no shared extension or launch configuration was changed.

A subsequent fresh isolated native test passed a valid 256×256 PNG, an absolute text-file reference, mid-turn steering, and an explicit follow-up. The observed order was tool start, tool completion, steering result, then a separate queued follow-up result. An earlier attempt in that test exposed an idle-to-start admission race: two scheduling acknowledgments preceded a native rejection. Scheduling acknowledgments are therefore not proof of acceptance. This companion is not installed or reachable from Slack.

The admission fix was subsequently live-reproved in another isolated native TUI:
three immediate requests produced one initial native dispatch and two explicit
local-buffer acknowledgments. After `agent_start`, steering then follow-up were
flushed with their requested delivery modes; the expected outputs arrived without
the earlier processing error. Local abort-before-start cancellation remains
unit-tested only. Already-native follow-up cancellation is not newly guaranteed.
