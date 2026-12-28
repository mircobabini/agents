# Optional live-session bridge integration

Status (2026-09-06): the opt-in local Slack bridge is implemented and deployed
for an operator-authorized pilot. The gateway suite passes tests.
Human round trips confirm Pi forwarding and terminal mirroring; the complete
live control/file/publication pilot and latest visual formatting still require
operator confirmation. Capabilities vary by native adapter; ordinary Codex CLI
panes are not automatically bridge-enabled.

The sections below retain the original design requirements and rationale;
examples and source line numbers may describe the earlier design. The current
implementation is in `src/session-bridge/`; the “Synced threads” section at the
end describes the deployed user-facing behavior. Real host configuration stays
outside this repository. No remote session relay is supported.

## Enablement gate

Native control must preserve the existing interactive process and respect its
advertised capabilities. Do not infer same-process parity for all harnesses from
unit tests or a successful Pi pilot. New integrations need native message,
file/image, output, steering/queue and interrupt validation with the actual
adapter and terminal UI before wider rollout. Do not bypass host or provider
policy to manufacture a successful proof.

## Routing boundary

The bridge belongs at platform ingress behind a small core routing interface,
not in `handleTurn` and not in the existing model tool-plugin system.
Tool plugins are loaded in `src/core/app.js` and become available only during a
regular model turn; deterministic bang-command handling likewise begins inside
`src/runtime/turn-handler.js`. Both are too late to guarantee that `!session`
commands and bound-thread messages bypass attachments, history, skills, memory,
and model selection.

Create one optional bridge service in `src/core/app.js`, inject it through
`src/platforms/slack/adapter.js` into each `SlackWorkspaceClient` and its
`SlackThreadWatcher`, and stop it with the app. A disabled configuration must
construct no adapter, perform no extra identity lookup or state access, and
leave existing routing unchanged.

### Direct Slack messages

`SlackWorkspaceClient.processMessage()` currently has this order:

- event/subtype checks (`src/platforms/slack/workspace-client.js:316`);
- DM and mention handling (`:325`);
- user/profile resolution (`:358`);
- file processing (`:391`);
- conversation history/storage (`:428`); and
- regular `handleTurn` dispatch (`:557`).

For an enabled deployment, add the bridge decision after an exact sender check
but before file processing, conversation history, or `handleTurn`. Intercept
`!session list`, `!session load <opaque-id>`, and `!session detach` there. If the
DM thread is bound, intercept every ordinary message there as well. A claimed
message remains claimed when the native session is unavailable: report the
bridge failure and fail closed instead of falling through to the regular model.

Only Slack `im` conversations with a concrete thread root are initially
eligible. A command posted at the top of a DM may use its message timestamp as
the new thread root and must reply in that thread. An unrelated top-level DM is
not implicitly part of a binding.

### Watched threads

The watcher is an independent model path. It currently classifies a response at
`src/platforms/slack/thread-watcher.js:149`, processes files at `:183`, loads
history at `:220`, and invokes `handleTurn` at `:300`. After fetching replies
and identifying new human messages, it must check the same canonical binding.
When bound, it should route claimed messages in timestamp order and return
before response classification, file intake, or the normal runtime.

Use a persistent bridge cursor plus atomic event claims. Do not depend on the
watcher's current "messages after the last bot reply" heuristic: bridge status
and commentary are bot replies, polling is capped, and the direct event handler
can race the poller.

## Core interface

Keep platform identity and rendering outside the native adapter. A minimal
interface is:

```js
await bridge.routeInbound({
  conversation: { platform, workspace, channelId, threadId, kind },
  actor: { platformUserId, personId, proof },
  message: { id, text, fileRefs },
  transport,
});
// => { handled: boolean, disposition: string }
```

The conversation key must be derived from the complete generic tuple
`platform`, `workspace`, `channelId`, and `threadId`, using an unambiguous
encoding. Never key on a channel, user, or session display name. Do not reuse
the history store's current DM conversation key: `src/history/store.js:134`
intentionally collapses all DMs for one user and discards channel/thread.

On a bound thread, plain text steers an active turn. Parse the explicit controls
with anchored syntax and state-aware validation:

- `queue <text>` schedules a native follow-up;
- standalone `stop` or `stop!` aborts the active native turn and cancels pending
  bridge follow-ups without closing the session; and
- `btw <text>` runs a separate tool-free meta conversation against a session
  snapshot, without steering or adding anything to the native context.

Near misses remain ordinary text. Session commands are intercepted only for an
authorized DM sender; controls are intercepted only inside an owned binding.

`transport` should render typed bridge events rather than parse a model-shaped
blob:

- `status`: create or update one best-effort progress message;
- `commentary`: post incremental user-visible commentary in the bound thread;
- `final`: update or post the final response once;
- `footer`: append a safe bridge/session status footer using the existing Slack
  footer/block helpers; and
- `attachment`: explicitly upload an approved output artifact.

Slack tokens stay in the Slack adapter. Inbound `fileRefs` remain inert until
the bridge claims and authorizes the message; only then may a gateway callback
materialize them with the existing file intake code. Native output must return
an artifact handle or a path beneath a session-owned allowlisted root. The
existing upload classifier accepts any existing regular file, so it is not by
itself an authorization boundary (`src/runtime/upload-paths.js:27`).

## Identity and scope

Authorization must prove an exact configured platform identity on every
message. The canonical source is an admin `people.<person>` record with an
explicit `slack_ids.<workspace>` mapping. Require all of:

- the inbound Socket Mode event's `event.user` exactly equals that mapping;
- the canonical person has `admin: true`;
- the person is explicitly allowed for live sessions; and
- the conversation is a Slack `im` thread in the configured workspace.

Do not trust `real_name`, `name`, channel names, or any other display value.
`lookupUser()` exposes mutable display names (`src/platforms/slack/helpers.js:140`).
The general profile resolver also permits email and legacy-admin matches
(`src/config/resolve-person.js:54`), so `permissionLevel === "admin"` alone is
not sufficient for this feature. Reject email-only, legacy, default ACL, wrong
workspace, non-admin, MPIM, private-channel, and public-channel identities.

Bindings are owner-bound. Reauthorize each steer/control instead of assuming
that authorization at `load` remains valid forever.

## Persistence and deduplication

Use dedicated SQLite tables, not conversation-session metadata:

- bindings, unique by both canonical conversation key and live native session,
  with opaque native session
  identity, owner platform/person ids, status, and timestamps;
- inbound events, unique by platform/workspace/channel/message timestamp, with
  a processing lease and terminal outcome;
- ordered queued turns per binding; and
- emitted output events, unique by binding and native output event id, including
  the posted platform message id when known.

Atomically claim inbound work before invoking the native session. The message
identity above is shared by Socket Mode and polling, unlike Slack envelope
`event_id`, so it deduplicates both Slack retries and direct-handler/watcher
races. Serialize state-changing operations per binding.

Reattaching elsewhere atomically moves the binding and sends a closing notice
with a link in the old thread. Idle time does not detach it. Attachments and
their native-session manifest survive thread moves without reposting or context
imports. A plain detach preserves native context. A requested wrap-up-and-clear
must finish natively, deliver the final Slack response, then clear only if
supported and detach; failed wrap-up must not clear context.

The existing messages-table uniqueness is only
`(platform, platform_message_id)` and storage occurs after most processing
(`src/history/store.js:60`, `:308`); it cannot provide this guarantee. Exact-once
Slack delivery cannot be made transactional with local SQLite, so output event
ids, deterministic client ids where supported, processing leases, and explicit
recovery policy are still required.
An expired processing lease does not authorize resending an ambiguous native
mutation: reconcile its request id/outcome or report uncertainty. Never blindly
repeat a potentially accepted turn or interrupt.

## Configuration and validation

Add a pure `normalizeLiveSessionsConfig()` with strict opt-in semantics:
missing config or `enabled !== true` returns disabled. When enabled, fail boot
loudly unless the provider, state path, supported scope (`dm_thread`), timeouts,
input/output roots, and nonempty canonical admin allowlist are valid. Resolve
environment-backed secrets without logging their values.

The deployment loader currently parses, merges, and expands values without a
schema (`src/config/load-config.js:68`). Follow the existing platform normalizer
and `node:test` pattern in `src/platforms/slack/config.js` and
`tests/slack-config.test.mjs`. Extend `scripts/check-config.mjs` with only safe
booleans and counts. Put generic disabled structure in tracked example config;
real people, workspace ids, sockets, roots, and bindings stay in the gitignored
local overlay or an external deployment repository.

## Required tests

1. Configuration: absent/false is a no-op; every invalid enabled shape fails;
   safe check output contains no secret, identity, path, or session value.
2. Identity: exact configured admin Slack id succeeds; identical display name,
   email-only/legacy admin, non-admin, and wrong-workspace ids fail.
3. Parsing and keys: exact commands and controls, near misses, DM root/thread
   stability, and future channel-safe canonical keys.
4. Direct routing: claimed commands/bound messages call no regular file,
   history, skill, memory, or model path; disabled and unbound messages preserve
   current behavior.
5. Watcher routing: a bound key bypasses response decision, attachments, and
   `handleTurn`; batched messages route once and in order.
6. Persistence: load/detach/owner checks survive restart; direct plus watcher
   races invoke one native operation; expired processing leases recover safely.
7. Controls: native steer, queue, stop map only to advertised capabilities;
   `btw` never reaches the native session. Check races around detach/abort and
   wrap-up/clear, and ensure queued inputs do not block an immediate interrupt.
8. Output: status updates, commentary, final, safe footer, attachment input,
   explicit allowed output upload, and rejection of missing/out-of-root or
   symlink-escaping artifacts.
9. Failure behavior: native timeout/disconnect, Slack post/update/upload errors,
   attachment failures, and restart mid-turn never fall through to the regular
   model or duplicate an accepted native action.

Logs should contain only bounded state, opaque or hashed binding/session ids,
and event ids. Never log message text, attachment contents, credentials, native
session files, host paths, or raw configuration identities.

### Multiple local Slack workspaces

A native runtime can serve multiple Slack workspaces handled by the same local
gateway. Configure `live_sessions.workspaces.<workspace>.allowedUserIds`; each ID
must also map to a canonical admin in `people.<person>.slack_ids.<workspace>`.
The older `workspace` + `allowedUserIds` shape remains supported. Remote relays
are not supported: a remote gateway host must not be trusted to assert the
identity of someone controlling local terminal sessions.

Gateways without native access can set `live_sessions.enabled: false` and
`live_sessions.unavailableNotice` to direct authorized admins to an appropriate
workspace. This handles `!session` commands without native access or normal chat
fallback; other messages continue to normal chat. Add deployment prompt guidance
for natural-language requests about these sessions as well.

Native Unix sockets and transcripts must be visible inside the gateway service
namespace. With systemd `PrivateTmp=true`, prefer private directories outside
`/tmp`. Existing sessions can use narrowly scoped `BindReadOnlyPaths` entries.
Unavailable sessions are omitted without hiding healthy ones; all-failed
discovery produces an unavailable error.

### Synced threads

The user-facing name is **synced thread**: one Slack DM thread attached to an
existing native session. `session list` (or `!session list`) returns numbered
entries and a load hint. `session load 1` uses the requesting user's latest list
in that same thread, persisted across gateway restarts. Numbers never select a
different session because discovery order changed. Handles remain supported.

Once connected, ordinary replies and Slack attachments go directly to the native
session without an @mention. A forwarding/queue notice confirms the handoff; it
does not claim completion. Native output and status use a dedicated pump. The
ordinary chat watcher skips active and previously synced threads; disconnected
threads explain how to reconnect instead of silently becoming normal chat.

Incoming attachments are downloaded and supplied automatically. The separate
`session publish filename` command concerns native-generated output files sent
back to Slack; it is not needed for files attached to an incoming Slack message.

Public replies use Slack rich-text blocks with explicit ordered lists and
paragraph sections, including inline bold and code. Submitted terminal input
is mirrored with a `Name (terminal):` prefix. Unsubmitted drafts are not mirrored.
For Pi, the forwarding notice becomes a progress card updated approximately
every five seconds while working. It shows elapsed time and curated tool
categories/counts, then a completion summary before the public answer. It never
uses hidden thinking, tool arguments, or tool results as progress content.

Include a short synced-thread guide in admin prompt context for every harness
and gateway. Explain that `session detach` disconnects Slack while leaving the
native session running; standalone `stop` interrupts work and cancels bridge
follow-ups; exiting the native harness is a separate action. Disabled gateways
should explain where admins can connect, never attempt a relay workaround.

For local Pi discovery, set a Herdr server's `piConnectionDir` to a private,
canonical registry directory. A local Pi extension can call
`registerLocalPiSessionBridge(pi, { directory })` from
`src/session-bridge/adapters/pi-registration.mjs`. Supply the stable Herdr
terminal ID through `env.HERDR_TERMINAL_ID` if the host integration does not
export it. Private descriptors update on session start; the gateway verifies
live native identity and transcript path before allowing control. Registry
sockets stay outside /tmp. No remote registry/relay is supported.

## Model-callable tools (admin DM or Android app thread)

`src/session-bridge/tools.mjs` builds five tools — `list_terminal_sessions`,
`connect_terminal_session`, `send_to_terminal_session`,
`detach_terminal_session`, `spawn_terminal_session` — so an admin can say
"pull up the Claude session about X" instead of typing `!session` commands.
They are only constructed when all of these hold: the deployment's live-session
runtime is local (`toolsAvailable: true`), the platform is Slack, the message is
a DM, and the resolved permission level is `admin` (or the platform is the
Android app with `live_sessions.android` enabled; see "Android app threads"). Elsewhere the model gets a
one-line reminder that the tools exist but only work in the admin's DM; a
disabled gateway (`unavailableNotice`) tells the model to relay that notice.

Every tool call is re-verified server-side (`resolveSessionBridgeIdentity`) and
then executed as an ordinary DM ingress event through `LiveSessionBridge`, so
policy, dedup, fencing, and notices are identical to the bang commands.
`list_terminal_sessions` ranks by token overlap of the query against harness,
terminal title, and cwd, and saves that ranked order as the thread's numbered
list, so `session load 1` refers to what the model just showed. The tool names
still have to appear in the admin profile's `acl` tool allow-list.

`spawn_terminal_session` opens a new Herdr tab (`herdr tab create --no-focus`)
and runs `herdr agent start --kind <claude|codex|pi>` with the model flag for
that harness (`--model`, `-m`, `--model`), then polls discovery for ~12s and
optionally connects the thread. Configure under `live_sessions.spawn`:
`enabled` (default false; turning it on requires `cwdRoots`), `cwdRoots`
(absolute directories new sessions may start in), `defaultCwd`. A Claude session becomes
discoverable after its first prompt writes the transcript; Pi needs the
synced-thread extension registration.

## Android app threads

`live_sessions.android: { enabled: true }` (default false) lets a companion Android
app thread start, connect to, talk to, and detach from a live session through
the same `LiveSessionBridge`. The caller is `platforms.android.person`, proven
by the channel's shared secret; that `people.*` record must have `admin: true`
or `createLiveSessionRuntime` fails before writing state, and
`platforms.android.host` must be loopback. The channel registers with the bridge
before its listener opens; a bound thread with no registered channel gets an
error row, and `start()` releases such bindings (`android_unavailable`). Booting
with the lane off releases active android bindings (`android_disabled`). No Slack ids are
involved, and an android-only bridge may omit `workspaces` entirely; the
workspace key `android` is reserved.

- **Binding key.** `workspace_id = channel_id = "android"`, `thread_ts` = the
  app thread id (`t_…`), actor `android:<person>`, message ids `m_…` (app rows)
  or `tool_…` (model tool calls). `android-thread.mjs` owns the shape; the
  binding store, ingress policy, lifecycle and queue notices, and artifact
  publisher accept it only as a complete tuple. One active binding per thread
  and per native session, as on Slack, so loading an android-bound session from
  Slack (or another app thread) displaces it with a closing notice.
- **Inbound.** `AndroidChannelClient.acceptMessage` stores the user row, then
  asks `runtime.androidThreadWantsBridge` (active binding, or a session control
  word). If so it calls `runtime.routeAndroidInbound` (source `android`) and
  returns `handled: "session"` instead of running a turn. Detached threads
  return to normal chat unless the text is a control. Bridge errors post a
  `kind: "error"` status row and never fall through to the model. App
  attachments are copied into the session file store (same limits as Slack);
  inline base64 `images` are refused with an error row. Voice-relay delegate
  lookups always run a turn. Deleting a bound thread detaches it
  (`thread_deleted`).
- **Output.** The runtime's IO factory returns `createAndroidBridgeIo` for
  android threads: status cards and service notices become `role: "status"`
  rows (`progress`, updated in place; footers folded into the text; `error`
  for failures), native output becomes `assistant`/`reply` rows with
  `meta: { terminal: true, binding: { server_id, terminal_id,
  native_session_id, harness }, footer? }`, and `session publish` stores the
  file in the app store and posts it as a message with files.
- **Thread meta.** The runtime mirrors android binding rows onto `threads.meta`
  after every android or tool route and on the 2s lifecycle poll, so Slack
  displacement and native exit converge too. Shape documented in the plugin
  README ("Android app channel").
- **Tools.** `sessionToolsEligible` accepts `platform: "android"` when the
  runtime reports `androidToolsAvailable` (lane enabled) and the turn is
  admin; tool calls bind the current app thread, and spawn keeps its
  `cwdRoots`/model validation.
