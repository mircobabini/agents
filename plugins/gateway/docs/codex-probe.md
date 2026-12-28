# Codex native live-session probe

Status: isolated prototype only. No gateway routing or deployment configuration is enabled.

## Environment

- Codex CLI: `0.153.4`
- Herdr named test session: `bridge-codex-test`
- Herdr workspace/panes: `w1`, app-server `w1:p1`, remote TUI `w1:p2`
- Native app-server PID during every proof: `863879`
- App-server transport: explicit Unix socket, WebSocket endpoint `/rpc`
- Native thread/session ID: `01a0775a-15d7-7b02-bdf0-24ac5f1944a9`

The app-server, TUI, auth copy, rollout, image fixture, and generated `0.153.4`
protocol schemas all lived under temporary paths. No shared service, active user pane,
global Codex configuration, or deployment configuration was changed.

## Live proof

The TUI connected with `codex --remote unix:///.../app.sock`. A separate WebSocket
client initialized against that same socket, found the TUI thread, and called
`thread/resume`. The response returned the same thread ID and session ID with
`canAcceptDirectInput: true`. `turn/start` returned turn
`01a0775d-2cef-7e90-a5ca-5cfda71c1efc`; the bridge stream and TUI both rendered the
submitted prompt and final `BRIDGE_SHARED_7E91`. The app-server PID remained `863879`.

Live capabilities tested:

- PASS: text input, streamed final, and terminal coexistence in the same thread/engine.
- PASS: same-turn steer. `turn/steer` returned the original active turn ID and changed
  the requested final from `STEER_ORIGINAL` to `STEER_APPLIED`.
- PASS: interrupt. `turn/interrupt` returned `{}` and `turn/completed` reported
  `interrupted`; `SHOULD_NOT_APPEAR` was not emitted.
- PASS: native local image. A 2x2 red PNG arrived as `localImage`; the same thread
  returned `IMAGE_RED`.
- PASS: native absolute file reference. `AGENTS.md` arrived as a `mention`; the same
  thread returned `FILE_NEXTJS`.
- PASS: the checked-in adapter itself discovered, attached, submitted, streamed, and
  completed `ADAPTER_LIVE_C3A4` in the same TUI thread.
- UNPROVEN live: `thread/queue/add`. Its exact `0.153.4` schema and request mapping are
  covered by mocked tests, but no live queued follow-up was executed.

The protocol exposed public commentary as `agentMessage.phase = commentary`, final
text as `phase = final_answer`, and sanitized lifecycle boundaries. The adapter does
not project reasoning, plans, command/MCP arguments or output, or terminal stdin.

## Compatibility and adoption blockers

The Unix listener rejects the `ws` package's default compression handshake. Clients
must connect to `/rpc` with `perMessageDeflate: false`.

There is no atomic live-only join operation in the `0.153.4` protocol. The prototype
checks `thread/loaded/list` before `thread/resume`, but the thread can unload between
those requests; `thread/resume` would then restore historical state. This race means
the adapter cannot by itself prove that an interactive TUI still owns the engine at
the instant of attach. Production adoption remains blocked until Codex provides an
atomic join-only precondition or the reviewed core supplies an equivalent process
ownership contract. Every later mutation also rechecks loaded state and session
identity, but that does not repair the initial atomicity gap.

The adapter imports `ws`. It is available at the monorepo root for the prototype, but
`plugins/gateway/package.json` does not directly declare it. A production integration
must add the direct dependency in a separately owned change.

The caller must intersect app-server loaded IDs with exact live Herdr pane-reported
native session IDs before attach, preserve the returned thread/session identity, and
reauthorize the live pane before every command. The adapter invalidates local
attachments on `thread/closed`, `thread/archived`, `thread/deleted`, and
`thread/status/changed` with `notLoaded`; it must never be used as a historical-session
resumer.

Official protocol overview: [Codex App Server](https://developers.openai.com/codex/app-server/).
The installed generated schemas remain the compatibility source for the pinned CLI.
