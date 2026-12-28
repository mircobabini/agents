# Background jobs

Background jobs let an agent hand long-running work (a `claude -p` run, a
render, a script) to a worker, and get the result back in the same chat.

```
chat ──queueJob──▶ app: runs table ◀──claim / heartbeat / progress / complete── agents-worker (pull, HTTP)
                   │  job-type registry (core + plugins)                         executors: claude, exec
                   │  in-process engine (light types, lease expiry, sweeps)      jail: worker/jail/jail-run.sh
                   └──▶ job card (polls /api/jobs?thread=…) + completion message in the thread
```

## Turning it on

Jobs sit behind the experimental `jobs` feature flag ([features.md](./features.md)):
turn on **Settings → Features → Background jobs**, or set
`STRANGER_AGENTS_FEATURES=jobs`. An install that already has rows in `runs`
the first time it sees the flag is grandfathered on. While it's off the engine
idles, `/api/jobs/*` answers 404, chats get no `jobs` tools or "Background
jobs" prompt section, and the Jobs page is hidden. With it on, run a worker
(below) for anything but `in-process` types. Plugins that contribute job types
(e.g. `video`) also need to be listed in `config/plugins.json`.

## Data model

Runs live in their own `runs` table (`lib/jobs/store.ts`), not in the
scheduler's `job_runs`. `job_runs.job_id` is `NOT NULL` (SQLite can't relax
that without a table rebuild), and the scheduler's `executeQueued`, `recover`
and `pruneHistory` act on every `job_runs` row: ad-hoc and remote-worker runs
would be executed in-process, orphaned on every app restart, or pruned. The
`runs` table is shaped so the scheduler can later enqueue into it.

Columns: `job_type`, `title`, `input` (JSON), `status`, `trigger`
(`api`/`chat`/`child`), `executor`, `thread_id`, `workspace_id`,
`parent_run_id`, `requested_by`, `agent_slug`, `requires` (capabilities JSON),
`priority`, `attempt`, `max_attempts`, `timeout_ms`, `session_id` (claude
session for resume), `runner_id`, `lease_expires_at`, `heartbeat_at`,
`cancel_requested_at`, `progress` (last line + percent), `progress_log` (last
50 lines), `result` (JSON: `summary`, `files`, `artifacts`, `data`), `error`,
`usage` (cost/tokens), `notified_at`, `hooks_done_at` / `hooks_attempts` /
`hooks_error` (the type's `onComplete`, below), and timestamps.

### Statuses

| Status | Meaning |
|---|---|
| `queued` | Waiting for a worker (or the in-process engine) with the required capabilities |
| `running` | Leased by `runner_id` until `lease_expires_at`; heartbeats extend the lease |
| `waiting_children` | Done itself (or a pure fan-out parent); finishes when every child run is terminal |
| `ok` / `error` / `timed_out` / `cancelled` | Terminal |
| `orphaned` | Terminal: the lease ran out (or the worker stopped) with no attempts left |

A lease that expires, or a worker that reports `orphaned` on shutdown,
requeues the run (`attempt + 1`) while `attempt < max_attempts`. A job that
itself fails (`error`) is not retried. Cancelling a queued or waiting run ends
it at once; a running run gets `cancel_requested_at` and its worker stops it on
the next heartbeat. Cancel cascades to child runs.

### Child runs

A parent fans out in either of two ways:

- **At enqueue:** the type's `children(input)` returns `[{ type, input, title? }]`.
  The parent starts in `waiting_children` and never executes itself.
- **At runtime:** the job writes `children` into its `result.json` (e.g. a
  claude run that plans four options). The run goes to `waiting_children` and
  the children are queued.

When every child is terminal the parent becomes `ok` (all children ok) or
`error`, its result gains `childRuns` and the union of the children's `files`,
and the type's `onComplete(result, ctx)` may rewrite the result.

### onComplete is durable

A type's `onComplete` (e.g. publishing a review page) runs app-side after the
run's end is recorded. For a run that ends `ok`, `hooks_done_at` stays unset
until `onComplete` returns; until then the completion message is held and a
parent doesn't settle. If the app dies in between, the engine's sweep runs
`onComplete` again, so it must be idempotent (republishing a workspace folder
is). A waiting parent runs its `onComplete` before it leaves
`waiting_children`, so a crash there just re-settles it. A throwing
`onComplete` is retried with backoff (`JOBS_HOOK_RETRY_MS`, default 30 s,
doubling); after `JOBS_HOOK_ATTEMPTS` (default 4) tries the run ends `error`
with the reason.

**Fan-in:** a type with `afterChildren(input, ctx)` gets one more step. When
every child is terminal it may return a child spec (e.g. "build the review
page from these four options", with the children's results in `ctx.children`);
that run is queued under the same parent (`trigger: "after"`), and the parent
settles when it finishes, taking its status (failed siblings stay listed in
`childRuns`). Returning null skips the step. It is asked once per parent. Children
share the parent's workspace when their mode is `thread`, and don't count toward the
per-user limit. Only top-level runs post a completion message.

Every child, from any of the three sources, must pass the same checks:

- its type is listed in the parent type's `spawns` (default: none, so a type
  that never declares `spawns` can't fan out, and a claude run can't invent
  child types from its `result.json`);
- the requester could enqueue that type directly (`canRunJobType`: profile and
  `jobs:` capability; members running `video:animatic` therefore need grants
  covering `video:option` and `video:review` too, e.g. `jobs:video:*`);
- the tree stays within `JOBS_MAX_DEPTH` levels below the top-level run
  (default 3) and `JOBS_MAX_DESCENDANTS` runs in total (default 50, counting
  finished ones).

A run that asks for a child that fails these checks ends `error`. If a cancel
is pending when a run reports `ok` with children, it finishes `cancelled` and
no children are queued; a cancelled parent never queues its fan-in step.

## Job types

Built in (`lib/jobs/builtin.ts`): `agent:task` (claude; a brief run in the
thread's workspace), `exec:echo` and `core:echo` (test types, hidden from the
agent's prompt). The video plugin adds `video:animatic`, `video:revise`, and
`video:deliver` (plus the internal `video:option` and `video:review` steps);
see `plugins/video/README.md`. Plugins add types with the `jobs:types` filter:

```ts
addFilter("jobs:types", (types: JobTypeDefinition[]) => [...types, {
  id: "acme:report",               // "group:name"
  label: "Report",
  description: "One line the agent sees",
  input: z.object({ topic: z.string().describe("What to research") }),
  executor: "claude",              // "claude" | "exec" | "in-process"
  requires: [],                    // extra worker capabilities, e.g. ["render"], ["gpu"]
  model: "claude-opus-5-5",        // default: JOBS_DEFAULT_MODEL, else claude-opus-5-5
  effort: "high",
  timeoutMs: 30 * 60_000,          // default 30 min
  maxAttempts: 2,                  // default 2 for claude, 1 otherwise
  allowedProfiles: ["team"],       // default ["admin"]; "*" = any profile
  jail: true,                      // default true; false = host env, admin-only
  cpu: "200%", mem: "6G", gpu: false,
  env: ["ACME_API_TOKEN"],         // worker env vars passed into the job (never JOB_*, PATH, ANTHROPIC_*, CLAUDE_CODE_*, …)
  mounts: () => [{ source: "/abs/host/dir", target: "/opt/job/acme-tools" }],  // read-only into the jail
  spawns: ["acme:summary"],        // child types this type may queue (default none)
  workspace: { mode: "thread", template: "acme-studio" },  // thread | new | none
  prompt: (input, ctx) => `Research ${input.topic}…`,      // claude
  // command: (input, ctx) => ["node", "scripts/x.mjs"],   // exec (argv, no shell)
  // run: async (input, ctx) => ({ summary: "…" }),         // in-process
  // children: (input) => [...],
  // afterChildren: (input, ctx) => ({ type: "acme:summary", input: { … } }),  // fan-in step
  // prepare: (input, ctx) => { … },                                        // app side, on every claim
  // onComplete: (result, ctx) => result,
}]);
```

`mounts()` returns host files or folders to bind read-only into the jail, each
at a `target` under `/opt/job/` (the video plugin mounts its scripts at
`/opt/job/video-tools` and `WORKER.md` at `/opt/job/WORKER.md`). The claim
payload carries them as `jail.mounts` and the worker passes them to
`jail-run.sh --ro-bind-extra SRC:DST`. Use mounts, not copies, for anything a
job needs: the workspace is job-writable, so app-side writes into it can be
redirected by symlinks a previous job left there.

`prepare(input, ctx)` runs in the app on every claim, before the prompt or
command is rendered, with `ctx.workspaceRoot` (host path). Throwing fails the
run. Don't write into the workspace from it (see above). Like the claim
payload, it assumes the worker shares the app's filesystem.

Workspace modes: `thread` uses the thread's workspace, creating a managed one
(from `template`, or blank) and binding it to the thread on first use; `new`
creates one per run; `none` runs in a scratch directory the worker deletes.

### The job's side of the contract

The job runs with its workspace as the current directory (`/work` inside the
jail) and these env vars:

| Var | |
|---|---|
| `JOB_PROGRESS_FILE` | Append one line per milestone; the user sees them live. A leading `NN%` sets the percent. Same contract as the gateway's `SKILL_PROGRESS_FILE`. |
| `JOB_RESULT_FILE` | Optional JSON: `{ "summary": "…", "files": ["artifacts/…"], "artifacts": ["<short-code>"], "data": {…}, "children": [{ "type", "input", "title" }] }` |
| `JOB_INPUT`, `JOB_INPUT_FILE` | The validated input as JSON (exec jobs also get it on stdin) |
| `JOB_RUN_ID`, `JOB_TYPE`, `JOB_ATTEMPT` | Identity |

Inside the jail the three files are `/job/progress`, `/job/result.json` and
`/job/input.json`. On the host they live outside the workspace, in the
worker's state dir (below), so a job never controls where the worker reads or
writes them; the worker opens them with `O_NOFOLLOW` and requires regular
files, and caps `result.json` at 256 KB. Progress lines are cut at 300
characters (a line with no newline is cut there and the rest skipped), and at
most 200 unsent lines are buffered; past that the oldest are dropped and a
`[worker] N progress lines dropped` line says so. Without a `summary` the worker
uses claude's final message (or the tail of stdout); without `files` it lists
files under `artifacts/` changed during the run. `"ok": false` in the result
file fails the run even when the process exits 0 (a claude run that gives up
still exits cleanly). Any other top-level keys (a job's own fields, such as
`options` or `review_dir`) are kept under `data` (64 KB cap).

`result.data.preview` (`{ url, title, items: [{ label, video, poster }] }`,
`/artifacts/…` URLs only) makes the job card show a page link and, in the
completion message, the videos. Job types should set it in `onComplete` (app
side) and drop any value the worker wrote.

### Publishing from a workspace

`lib/jobs/publish.ts` `publishWorkspaceFolder({ workspaceId, dir, title, userId, threadId, media })`
copies a workspace folder (with an `index.html`) into a published artifact,
with the same tmp-dir + rename swap as uploads. The first publish of a
workspace folder creates a private bundle; later publishes of the same folder
replace that bundle's files at the same short code (the mapping lives in the
`workspace_publications` table, not in the workspace, so a job can't point it
at someone else's bundle). Symlinks and paths outside the workspace are
skipped. Call it from `onComplete`, so workers never need an artifact key.

The page is job-written HTML served on the app's origin, so every file of a
bundle in `workspace_publications` is served with a locked-down
`Content-Security-Policy`: inline script and style only; images, media, fetches,
fonts and `<base>` only from the bundle's own `/artifacts/<code>/` path (plus
`data:`/`blob:`); no forms, frames, workers, or external hosts. It also gets
`X-Content-Type-Options: nosniff` and `Cross-Origin-Opener-Policy: same-origin`
(so the page can't script an app window it opens). A review page plays its
videos (blob or plain `src`), shows posters and downloads; it can't call
`/api/*` with a viewer's session. Uploaded bundles are served as before.

| Env | Default | |
|---|---|---|
| `PUBLISHED_ARTIFACT_MAX_BYTES` | 20 MB | Uploads and thread-artifact publishes (also the proxy body limit) |
| `PUBLISHED_MEDIA_MAX_BYTES` | 250 MB | A media bundle published from a workspace, or a bundle grown with streamed uploads |
| `PUBLISHED_MEDIA_MAX_FILE_BYTES` | 95 MB | One file in a media bundle, or one streamed upload |

Sizes accept `250MB`, `1.5GB`, or plain bytes. Uploading large files from
outside a workspace: [published artifacts](published-artifacts.md#large-files).
`/artifacts/<code>/…` answers
`Range` requests with 206 and streams only the requested bytes from disk (full GETs stream too).

## Access control

- **Enqueue:** admins can run any type. A member needs both the type's
  `allowedProfiles` to include their tool profile and a `jobs:<pattern>`
  capability on their user (`jobs:video:*`, `jobs:agent:task`, `jobs:*`).
  Types with `jail: false` are admin-only. Non-admins are limited to
  `JOBS_MAX_ACTIVE_PER_USER` (default 3) live top-level runs. Inputs are
  validated with the type's zod schema.
- **Read:** the requester, admins, and anyone who can read the run's thread
  (the run's `input`, i.e. the brief, and its raw `result` and `usage`, which
  can quote it, only for the requester and admins).
  **Cancel:** the requester and admins.
- **Chat tools:** the `jobs` group (`queueJob`, `getJob`, `listJobs`,
  `cancelJob`) is in the admin profile and is added for any user holding a
  `jobs:` capability. Thread, agent and user come from the turn's context,
  never from the model. A prompt section lists the types the user may run with
  their input fields.
- **API key scopes** (`lib/api-scopes.ts`): only the enforced scopes `jobs`
  and `jobs:worker` restrict a key. Keys with no scopes, or only legacy labels
  such as `admin` (what `scripts/mint-api-key.mjs` has always written), keep
  full access. A key with an enforced scope works only on routes that name it:
  `jobs` on the user-facing `/api/jobs` routes, `jobs:worker` on the worker
  routes, which also require the key's user to be an admin.

## API

User routes (cookie session or API key):

| Route | |
|---|---|
| `GET /api/jobs?thread=&status=a,b&limit=&all=1` | List top-level runs: yours, a thread's, or everyone's (`all=1`, admins) |
| `POST /api/jobs` `{ type, input, title?, threadId?, priority?, workspaceId? }` | Enqueue (`priority` and `workspaceId` are admin-only) |
| `GET /api/jobs/types` | Types you may enqueue, with input JSON schemas |
| `GET /api/jobs/[id]` | One run with its progress log and children; `input`, `result` and `usage` only for the requester and admins |
| `POST /api/jobs/[id]/cancel` | Cancel |

Worker routes (`jobs:worker` key, body includes `workerId`):

| Route | |
|---|---|
| `POST /api/jobs/claim` `{ capabilities, max }` | Lease runs; each comes with the rendered `prompt`/`command`, `model`, `effort`, `timeoutMs`, `jail` caps and `mounts`, `workspace.rootPath`, `env` names, `sessionId`/`resume`, `leaseMs` |
| `POST /api/jobs/[id]/heartbeat` `{ progress? }` | Extend the lease → `{ ok, cancel }`; `cancel: true` means stop now |
| `POST /api/jobs/[id]/progress` `{ lines }` | Append progress lines |
| `POST /api/jobs/[id]/complete` `{ status, result?, error?, usage? }` | Finish (`ok`, `error`, `timed_out`, `cancelled`, `orphaned`) |

CLI: `agents-cli jobs types|list|get <id>|cancel <id>|enqueue <type> --input '{…}' [--thread ID] [--title X]`.

## Results in the chat

A `queueJob` tool result renders as a live job card (status, last progress
lines, elapsed time, cancel, outputs). The thread polls `GET
/api/jobs?thread=<id>` every 4 s while any of its jobs is live. When a
top-level run finishes, the app (not the worker) inserts an assistant message
`job-<id>-result` with the summary, output links, and a `data-job` part; an
open chat pulls that message in when it sees the job settle, and anyone
opening the thread later sees it in the history. Plugins can react with the
`jobs:runFinished` action (e.g. email or chat notifications).

The **Jobs** page in the sidebar (admins, and users with a `jobs:`
capability) lists runs with details, progress log, children and cancel.

## The in-process engine

`lib/jobs/engine.ts` starts with the app (`instrumentation.ts`) and every
`JOBS_TICK_MS` (5 s) expires leases, settles waiting parents, posts missed
completion messages, and runs `in-process` types (`JOBS_INPROCESS_CONCURRENCY`,
default 2); its ticks do nothing while the `jobs` flag is off. `JOBS_LEASE_MS` (default
90 s) is the lease each claim or heartbeat grants. A run nobody claims within
`JOBS_QUEUED_TTL_MS` (default 24 h; `0` = never) ends `error` with "no worker
picked this job up", so a type whose capability no worker offers doesn't sit
queued forever.

## Running a worker

The worker (`bin/agents-worker.mjs`) pulls over HTTP, so it can run on the app
box or anywhere that can reach the app.

1. Mint a worker key for an admin user:
   `node scripts/mint-api-key.mjs --email admin@example.com --name worker-1 --scopes jobs:worker`
   (or `agents-cli api-keys create --name worker-1 --scopes jobs:worker`).
2. Prepare the jail toolchain (`worker/jail/README.md`). The worker must run
   as a user with a systemd user manager (the jail uses `systemd-run --user`),
   and for `claude` jobs that user needs a Claude login. The login never
   enters the jail: `worker/jail/anthropic-proxy.mjs` runs host-side per claude job
   and adds the token to the jailed claude's API calls (see
   `worker/jail/README.md`). Either keep the host's own Claude Code login
   fresh (`~/.claude/.credentials.json`, re-read on every request) or set
   `CLAUDE_CODE_OAUTH_TOKEN` in the worker's environment to a long-lived token
   from `claude setup-token`.
3. Configure and start it (`etc/agents-worker.env.example`,
   `etc/agents-worker.service.example`):

```bash
STRANGER_AGENTS_URL=http://127.0.0.1:3017 \
STRANGER_AGENTS_WORKER_KEY=fg_… \
WORKER_CAPABILITIES=claude,exec \
WORKER_CONCURRENCY=claude=3,exec=2 \
/usr/bin/node bin/agents-worker.mjs
```

| Env / flag | Default | |
|---|---|---|
| `STRANGER_AGENTS_URL` / `--url` | `http://127.0.0.1:3017` | Instance to pull from |
| `STRANGER_AGENTS_WORKER_KEY` / `--key` | — | Admin key with scope `jobs:worker` |
| `WORKER_ID` / `--worker-id` | hostname | Shown as `runner_id` |
| `WORKER_CAPABILITIES` / `--capabilities` | `claude,exec` | What this box can run (`render`, `gpu`, …) |
| `WORKER_CONCURRENCY` / `--concurrency` | 1 each | Per capability, e.g. `claude=3,render=1` |
| `WORKER_MAX_TOTAL` | sum of the above | Cap on concurrent runs |
| `JAIL_RUN` / `--jail-run` | `worker/jail/jail-run.sh` | `passthrough` skips the jail; jailed types are then refused unless `WORKER_ALLOW_UNJAILED=1` (tests/dev only) |
| `WORKER_POLL_MS`, `WORKER_HEARTBEAT_MS` | 5000, 15000 | |
| `WORKER_GRACE_MS`, `WORKER_KILL_GRACE_MS` | 120000, 10000 | Shutdown grace, then SIGTERM→SIGKILL |
| `WORKER_SCRATCH_DIR` | `$TMPDIR/agents-worker` | For `workspace: none` runs |
| `JOBS_STATE_DIR` / `--state-dir` | `~/.local/state/agents-jobs` | Jail state, outside every workspace (below) |
| `WORKER_CLAUDE_BIN` | `claude` | For unjailed claude runs |
| `JOBS_DISK_MAX` | `20G` | Most the workspace + jail home + io dir may grow in one jailed run (`0` = no cap); see `worker/jail/README.md` |
| `JOBS_DISK_MIN_FREE`, `JOBS_DISK_CHECK_S` | `5G`, `10` | Free-space floor on the host filesystem, and how often the jail checks |
| `JOBS_EGRESS_PORTS` | `80,443` | Ports the jail's egress proxy dials |
| `JOBS_EGRESS_DENY` | — | Extra IPs/CIDRs the jail may never reach, e.g. this host's NAT'd public IP (its interface addresses and subnets are always refused) |
| `--once` | | Claim what's available, run it, exit |

Claude runs use `claude -p --model <m> [--effort e] --dangerously-skip-permissions
--disallowedTools Skill --output-format json`, with the prompt on stdin. The
first attempt passes `--session-id <run session>`; a retry passes `--resume
<same id>` when the transcript exists (in the workspace's jail HOME, below),
with a short "continue where you left off" message. So a worker restart
mid-run continues the same conversation in the same workspace.

Jail state never lives in the workspace (a job could swap a path there for a
symlink and have the next run's host-side setup follow it). Per workspace,
keyed by the first 16 hex digits of the sha256 of its real path, the worker
keeps, all mode 700 and checked to be real directories it owns:

```
$JOBS_STATE_DIR/<key>/home/            the jail's HOME (/home/job): claude config + session transcripts
$JOBS_STATE_DIR/<key>/runs/<run id>/   output.log (stdout+stderr, 5 MB cap), egress.log (both proxies)
$JOBS_STATE_DIR/<key>/runs/<run id>/io/  bound at /job: input.json, progress, result.json
```

Run dirs older than 14 days are pruned. The worker logs each jailed run's
state and egress-log paths when it starts. Workspaces from before this layout
may still hold a `.jail-home/` folder; delete it by hand (it is no longer read
or written).

On SIGTERM the worker stops claiming, gives running jobs `WORKER_GRACE_MS` to
finish, then stops them and reports them `orphaned`, which requeues them while
attempts remain. A second SIGTERM stops them immediately. If heartbeats fail
for longer than the lease, the worker kills the job locally (the app will have
requeued it). Jobs are launched under `setpriv --pdeathsig TERM`, so if the
worker itself is killed outright, `jail-run.sh` still tears the jail down
instead of leaving the job running unsupervised. Cancel reaches a running job
on its next heartbeat or progress flush.

## Tests

From a clean checkout (after `/usr/bin/npm install`):

```bash
/usr/bin/npm test                                    # root test/*.test.ts|mjs (not plugins/gateway, which has its own)
python3 -m unittest discover -s plugins/video/tests  # video scripts; the jobs toolchain python (numpy, librosa, Pillow, soundfile) and ffmpeg
```

The real-jail tests in `test/jail-escape.test.ts` skip themselves where
bubblewrap or a systemd user manager is unavailable.

## Known gaps

- **Remote workers and files:** the claim payload carries the workspace's
  absolute path and the job types' mount sources, so a worker must share the
  app's filesystem. A worker on another box needs a project tarball down and
  `artifacts/`/`renders/` back, plus its own copy of the mount sources. Jail
  state and run files already live outside the workspace, so a synced
  workspace brings no worker-side paths with it.
- Secrets passed with `env` reach the jail as `--env K=V` arguments, visible in
  the host's process list to the same user.
- No per-user daily budget yet (only the live-run limit), no retry button, and
  no SSE: cards poll.
- The scheduler still uses `job_runs`; moving scheduled runs onto `runs` is
  future work.
