# Live-session bridge implementation status

These are opt-in building blocks, not an enabled Slack feature. No configuration
factory constructs the service, and none of the native companion launch settings
are installed automatically. See the native gate before rollout.

## Implemented components

- `session-bridge/ingress-policy.mjs`: exact admin-ID plus DM policy, selective
  commands and bound-thread controls. Unbound `stop`, `queue`, and `btw` remain
  ordinary chat.
- `session-bridge/binding-store.mjs`: native/session-to-thread bindings, atomic
  displacement, revision fences, and persistent inbound delivery claims.
- `session-bridge/service.mjs`: injected native interface, live-only handle
  resolution, owner checks, idempotent load receipt, native dispatch uncertainty,
  and a separate injected meta service. Its watcher method is currently a
  deliberate fail-closed stub. It does not yet consume the output store.
- `session-bridge/output-store.mjs`: atomic event-batch and cursor persistence,
  expected-cursor compare-and-swap, durable pending/claimed/posted/uncertain
  states, and persisted status-card IDs. A crash after Slack accepts a post is
  not an authorization to replay it. This is not exactly-once cross-system I/O.
- `session-bridge/session-files.mjs`: native-session-owned original blobs,
  workspace-namespaced provider IDs, stable paths, atomic manifest generations,
  size/hash verification, and explicit output publication handles. Same-user
  modification is detected at resolution; path-only consumers still have a
  post-verification race. One writer process per session is required.
- `platforms/slack/session-attachments.js`: scoped original download callback,
  authenticated file metadata, bounded streaming, strict download origin,
  no credential-bearing redirects, and atomic native-file manifest publication.
- `session-bridge/presentation.mjs`: public text, safe Slack blocks, one status
  card representation, elapsed operation labels, and known-only model/context
  metadata. Cumulative token usage is never treated as context occupancy.
- `session-bridge/transcripts/claude-transcript.mjs`: pinned incremental JSONL
  reader, bounded/partial UTF-8 handling, rotation detection, public main-chain
  projection and structured native final markers. It does not scrape a TUI.
- `platforms/slack/session-bridge-seam.js`: exact configuration identity proof,
  scoped IO and persisted status-message adoption by fresh bot/thread ownership
  verification. App/direct ingress/watcher accept an optional injected bridge.
  Absent injection leaves existing routing unchanged.

The native interface expected by the service is `listLive`, `getLive`, `submit`,
and `interrupt`. A native identity is `{serverId,terminalId,nativeSessionId}`.
`getLive` returns that identity with a snapshot and advertised capabilities.
`steer` means ordinary delivery (start if truly idle, steer if active); `queue`
means an explicit follow-up. Dispatch must validate live identity at the actual
mutation. A Pi scheduling response is not the `{status:'accepted'}` receipt this
service requires. Adapter/service composition must preserve that distinction.

## Required before test-ready Slack enablement

Complete verified companion composition and input admission/identity handling;
settle Claude's unsent-draft operating policy; approve opt-in launch and exact-ID
configuration; connect output polling to the batch cursor/outbox; implement
reconnect and displaced-thread closing-link delivery; connect scoped original
attachment intake and explicit output-artifact upload; and run end-to-end tests.
Live Codex queue behavior and any changed Pi admission behavior need separate
proof. Native exit/switch, queue cancellation, `btw`, cache warnings and
wrap-up/clear are not complete merely because their interfaces exist.

## Testing

Use the supported system Node toolchain, with gateway dependencies available,
from the `plugins/gateway` working directory:

```sh
node --test tests/*.test.mjs
```

The working directory matters: existing gateway lint tests resolve their source
paths relative to it. Tests use synthetic fixtures and temporary databases;
live smoke-test evidence is tracked separately from unit test counts.
