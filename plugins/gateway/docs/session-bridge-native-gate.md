# Native session bridge: feasibility gate

Historical feasibility checklist. As of 2026-09-06, an operator-authorized local
Slack pilot is deployed. This document records the original proof requirements,
not a current deployment status or a claim of parity across all harnesses. See
[the integration guide](session-bridge-integration.md) for current status.

The initial release must control existing interactive Claude Code, Codex, and pi
sessions in Herdr. Starting a second headless process with copied context or a
saved session ID does not satisfy that requirement. An opt-in integration on a
new terminal launch is acceptable; changing existing launches requires operator
approval. The preferred direction is Herdr-mediated control of the existing
terminals. Official Claude Channels is optional, not a project prerequisite;
do not enable it unless its necessity is established and the operator approves.

## Required proof per harness

- A terminal prompt and bridge prompt reach the same native session and engine.
- Native image input and session-owned absolute file references reach that agent.
- A mid-turn message steers; an explicit follow-up queues; stop interrupts.
- Submitted terminal input, public assistant text, and turn completion can be
  observed without exposing thinking, raw terminal keystrokes, or tool payloads.
- A canceled session switch preserves the connection; a completed switch or
  process exit invalidates it. Stale commands cannot reach the next occupant.

Mock protocol tests do not prove these live properties. Keep their results
separate from interactive smoke-test evidence.

## Claude Code finding

An isolated interactive test using Claude Code 2.1.261 and a synthetic MCP
channel was blocked at startup by:

> Channels are not enabled for your org

The test used a separately named Herdr server and a newly authored temporary
MCP server. It did not target a pre-existing session, modify managed policy,
or restart shared services. The test server was stopped afterward. No model
turn was sent through the channel, so channel delivery is **not verified**.

The [Channels reference](https://code.claude.com/docs/en/channels-reference)
documents administrator enablement for Team/Enterprise, per-launch opt-in for
development channels, text notifications, and permission relay. It does not
provide the same structured interrupt interface as an agent SDK. Enabling
Channels is therefore necessary for this candidate path but is not proof of
full control parity. Delivery timing, attachment handling, output observation,
and interrupt semantics still need a live test.

The [interactive controls](https://code.claude.com/docs/en/interactive-mode)
are context-sensitive: Escape can interrupt or dismiss a dialog; double Escape
can clear a draft or open rewind. Do not silently replace a missing native
interrupt with blind key injection. The preferred Herdr control path needs a
reviewed state/identity contract, including concurrent terminal drafts and
prompt/dialog state, rather than assuming any key has a single meaning.

## Release boundary

Until the gate passes for all three harnesses, keep companion prototypes
uninstalled and the existing gateway untouched. Next, test Herdr-mediated input
and control with structured transcript/hook output in isolated native sessions.
The failed Channels probe rules out that currently configured candidate, not
the entire bridge. Validate attachments, steer/queue/stop, session identity,
and simultaneous terminal use without requiring Channels or a replacement TUI.
Do not silently drop Claude, weaken steering to queueing, or replace the native
terminal experience.

## Herdr-first follow-up evidence

An isolated Claude Code 2.1.263 native TUI, controlled only through Herdr 0.7.1,
passed same-session text, native image plus absolute text-file input, and
mid-turn steering. A single Escape interrupted an observed streaming public
reply. This verifies that specific state, not a universally safe semantic
interrupt key: a prompt, dialog, and streaming turn interpret input differently.
No Channels integration was enabled.

The checked-in hook collector and transcript reader were also exercised against
the real synthetic transcript. A Stop hook can run **before the final assistant
row reaches disk**. Its byte offset is only an observation watermark. The reader
uses the later native main-chain stop summary, matched to an end-turn assistant
UUID, to mark completion. Public replies were recovered; the interrupted partial
reply was not marked final. Neither raw terminal output nor hidden reasoning is
used for Slack output.

The existing terminal draft test exposed a real limitation: `pane run` pastes at
the current cursor and submits any draft already there. Upstream `agent.prompt`
orders its own input transaction but does not preserve existing drafts.
Ctrl+S is a stash/restore toggle, not a safe automatic draft transaction. An
initial empty-composer operating limitation requires explicit operator acceptance;
it must not be mislabeled draft-safe. Installed Herdr also lacks native-session
compare-and-swap on input, so discovery checks alone do not establish an atomic
dispatch fence against occupant replacement.

Pi 0.84.1's checked-in companion passed a fresh isolated native image/file test
and an in-flight steering/follow-up ordering test. However, an earlier test sent
two messages between scheduling and native startup and exposed an admission race.
The extension's `dispatched` acknowledgment is not a native acceptance receipt.
Do not translate it into `accepted` in a gateway transport. The admission fix
now buffers immediate later inputs until native startup. A fresh live test sent
initial input, steer and follow-up before the first working event: only the
initial input dispatched immediately; buffered steering/follow-up flushed in
order, produced their expected outputs, and did not reproduce the startup error.
Abort-before-start buffering is regression-tested but was not timed reliably
enough for a separate live proof.

### Composed runtime verification

The opt-in runtime now composes the native hub, scoped Slack attachment intake,
private session-owned files, durable input claims, output cursor/outbox, and
displaced-thread closing notices. A real isolated Claude TUI passed image/file
submission and final delivery through the service and output pump using fake
Slack IO, with no manual submission. It also passed queued follow-up delivery,
duplicate input suppression, terminal prompt mirroring, single-key interruption
with queued follow-up cancellation, and reader reconstruction without replay.

Herdr special keys use canonical `enter` and `esc`. Claude attachment paths are
literal labeled absolute paths, not interactive `@file` mentions: completion
can consume Enter without submitting. Do not solve that with a blind second
Enter. The approved v1 operating constraint remains an empty Claude composer
while using the bound Slack thread; connecting displays that warning.

Codex joins only an already-loaded engine through loaded-list and read-only
metadata checks, never `thread/resume`. A secondary client can submit to that
engine, but the tested version does not supply public output notifications or
turn history to it. The integrated fallback reads completed public items from
an explicitly configured, identity-pinned rollout file. No reasoning, tools,
drafts, or injected context are projected. Full output is required for discovery.

Composed live Pi and Codex proofs now also pass. Both native queue APIs retain
follow-ups after interruption, so the gateway owns its durable follow-up queue
and never invokes native queue/follow-up APIs for Slack `queue` commands.
Authoritative native activity plus a startup admission latch prevents a stale
Herdr idle state from converting a follow-up into same-turn steering. Stop
cancels gateway-owned queued rows, not prompts queued directly in the terminal.
Pi also latches a stop requested before `agent_start`, and preserves ordered
completed replies across queued runs. These cases have live and regression
coverage, including a later terminal prompt proving canceled work stayed absent.

Explicit artifact publication is composed through `!session publish filename`.
Each native identity gets a private export directory, shown on connect. Only a
single explicitly named file beneath that directory may upload to the bound DM
thread; mutations, symlinks, traversal, and oversized files fail closed. Upload
ambiguity is not retried. The assembled runtime has passed with a real Claude
TUI and the actual scoped Slack wrapper over a fake SDK client.

A real authenticated Slack smoke test remains necessary after opt-in rollout.
Separate meta chat, cache warning helpers, natural-language discovery, and
native wrap-up/clear need their own integration verification; do not infer
readiness from their presence in the source tree. Claude may restore interrupted
input as a draft; the post-stop warning reiterates the empty-composer constraint.
