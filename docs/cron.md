# Scheduling feeds and recurring jobs

## In-app scheduler

The in-app scheduler is the preferred way to run recurring jobs. It starts with
the Next.js Node runtime and is enabled by default; set `SCHEDULER_ENABLED=0` to
disable it. Disabling the scheduler also disables automatic workspace pruning.

Four jobs are seeded on a new scheduler database (existing databases get the
newer ones added, disabled, the next time the app initializes its schema):

- **Feeds cycle** — hourly at `:10` UTC, disabled by default.
- **Workspace prune** — every six hours, enabled by default.
- **Refresh agent interests** — daily at 06:30 UTC, disabled by default.
- **Weekly reading digest** — daily at 06:45 UTC, disabled by default.

Digest posts (`feeds:digest_post`) are not seeded: each job is one agent's
stream of markdown posts, so you create one per stream. See
[digest-posts.md](./digest-posts.md).

The external `scripts/run-feeds.mjs` cron runner remains fully supported. Never
run it alongside an enabled in-app Feeds cycle job. To cut over safely, stop or
disable the external cron **first**, verify no external runner is active, and
only then enable the in-app Feeds cycle job.

## External feeds cron

The Stranger Agents feeds plugin ships with a cron-ready runner at
`scripts/run-feeds.mjs`. It does two things per tick:

1. **Refresh** every distinct feed any active agent is subscribed to (polls
   the RSS/Atom XML, dedupes by `guid`, inserts new items).
2. **Run** a fair-share skim → read → deep-read pass across every
   `feeds: enabled` agent, using a single GLOBAL budget split across all
   agents on each tick.

Defaults: 30 skims, 6 reads, 2 deep reads per tick, split across N agents
roughly as `floor(N/total)` with the remainder rotating hourly so nobody
permanently loses a slot. Each agent's slice is sent as a separate HTTP
request, which keeps individual calls well under any proxy idle timeout
even if you scale to many agents.

All writes (interest + surprise scoring, briefs, summaries, highlights,
takes, the per-agent "last seen" pointer, feed metadata) flow through the
admin-authenticated HTTP API — the cron host needs network access to the
server and a valid bearer token, nothing else.

## Prerequisites

- Node.js (whatever version `npm install` ran with on the deployment).
- `flock` for overlap protection. Comes pre-installed on Ubuntu/Debian
  via `util-linux`. On macOS install with `brew install flock`.
- An Stranger Agents API key bound to an admin user — see "Minting a key" below.

## 1. Mint a key

Run on the box that hosts the Stranger Agents SQLite DB, from the repo root:

```bash
node scripts/mint-api-key.mjs --name "feeds-cron"
```

If your DB has multiple users you'll be prompted to disambiguate with
`--email` or `--user-id`. The raw key prints once — save it now, it is
not recoverable.

## 2. Create an env file

Copy the example, restrict perms, paste the key:

```bash
sudo install -m 600 -o root -g root etc/agents-feeds.env.example /etc/agents-feeds.env
sudoedit /etc/agents-feeds.env
```

Make sure the file ends up `chmod 600` — it holds a bearer token.

**Single-user host?** If only one user runs cron jobs on the box, the env
file and log can live under `$HOME` instead — skip the `sudo` and use
e.g. `~/etc/agents-feeds.env` (chmod 600) and `~/logs/agents-feeds.log`.
Adjust the crontab line below to match. The `/etc/` + `/var/log/` paths are
example conventions, not requirements.

## 3. Install the cron line

Edit your crontab (`crontab -e`) and add:

```cron
# Stranger Agents feeds — refresh + run, top of every hour, no overlap
0 * * * * flock -n /tmp/agents-feeds.lock bash -c 'set -a; source /etc/agents-feeds.env; set +a; cd /opt/agents && node scripts/run-feeds.mjs >> /var/log/agents-feeds.log 2>&1'
```

Adjust to your install path. Pieces explained:

| Piece | Why |
|---|---|
| `flock -n /tmp/agents-feeds.lock` | If the previous run is still going, skip this tick instead of piling on. Important once you tighten cadence below 1h or run many agents. |
| `set -a; source /etc/...; set +a` | Loads env vars from the file. `set -a` auto-exports everything sourced. |
| `cd /opt/agents` | The runner uses paths relative to the repo. |
| `>> /var/log/...` | Append stdout+stderr to a log file. Rotate with logrotate if you care. |

## 4. Smoke-test

Without waiting for the cron tick, run the same command in a shell to
verify env + auth:

```bash
sudo bash -c 'set -a; source /etc/agents-feeds.env; set +a; cd /opt/agents && node scripts/run-feeds.mjs --refresh-only'
```

You should see `refresh start` → `refresh done` and exit 0. If you get
401 Unauthorized, the API key is wrong or the user isn't admin. If you
get `fetch failed` immediately, `STRANGER_AGENTS_URL` is wrong.

## Tuning

- **Cadence.** Default recipe is hourly. For more responsiveness drop to
  `*/30 * * * *` or `*/15 * * * *`. The `flock` keeps overlaps safe.
- **Budget.** Add `STRANGER_AGENTS_FEEDS_SKIM`, `_READ`, `_DEEP`,
  `_READING_LIST`, `_WATCH` to the env file or pass
  `--skim=N --read=N --deep=N --reading-list=N --watch=N` on the command line.
  Watches (YouTube, see [feeds-setup.md](./feeds-setup.md#7-watching-youtube-videos-optional))
  default to 1 per run because each can take a couple of minutes, and only
  run with the `feeds.video_watch` feature flag on.
- **Reading list.** Each tick drains a small slice of the per-agent
  reading list (default 9 split across agents). LLMs add to it via
  the `add_to_reading_list` chat tool; 50-item per-agent cap and a
  14-day auto-expire on unread items keep it from snowballing.
- **INTERESTS.md.** Set `STRANGER_AGENTS_FEEDS_REFRESH_INTERESTS=1` (or pass
  `--refresh-interests`) and the runner calls
  `POST /api/feeds/refresh-interests` after each tick. The endpoint
  is freshness-gated at 7 days, so the cron is cheap — only stale
  agents trigger an LLM pass that rewrites their
  `context/agents/<slug>/INTERESTS.md` from the last 30 days of reads.
  Pass `--refresh-interests-force` (or
  `STRANGER_AGENTS_FEEDS_REFRESH_INTERESTS_FORCE=1`) for a manual catch-up
  run that ignores the freshness gate.
- **Weekly reading digest.** Set `STRANGER_AGENTS_FEEDS_WEEKLY_DIGEST=1` (or
  pass `--weekly-digest`) and the runner calls
  `POST /api/feeds/weekly-digest` after each tick. Same freshness-gate
  shape as INTERESTS.md (7 days per agent), but no LLM call — it's a
  deterministic pass over `agent_reads` (`lib/agent-digest.ts`) that
  clusters top themes, ranks standout items by interest score, and finds
  emerging interests (themes that grew vs. the prior 7-day window). Pass
  `--weekly-digest-force` (or `STRANGER_AGENTS_FEEDS_WEEKLY_DIGEST_FORCE=1`)
  to ignore the freshness gate. Or trigger the in-app scheduler job
  `feeds:weekly_digest` instead of the external runner flag — see below.

  Output is configurable per agent via
  `context/agents/<slug>/digest-config.json` (all keys optional):

  ```json
  { "automem": true, "file": true, "slackDm": false, "crierPost": false }
  ```

  Defaults (used when the file is absent) are AutoMem + a written file
  (`context/agents/<slug>/digests/<YYYY-MM-DD>.md`). `slackDm` and
  `crierPost` are wired but intentionally off — this deployment has no
  agent-owner → Slack-DM mapping or per-agent blog-publish path yet, so
  flipping either flag today just logs a "not implemented, needs a
  decision" reason instead of sending anything. Once a fresh digest
  exists, `lib/agent-interests.ts`'s refresh pass picks it up automatically
  as an extra input (if it's <=14 days old) instead of re-deriving themes
  from raw reads.
- **Cost ceiling.** Cost is bounded by the global budget × cadence,
  regardless of how many agents you run. Adding agents redistributes the
  same budget; it does not multiply it.
- **Catch-up.** On the first run after subscribing a bunch of feeds,
  the skim queue is large. Either bump the budget for a one-off
  catch-up run, or let the cron drain it across several ticks.

## Operating tips

- The script exits non-zero on fatal errors (auth, server down,
  unreachable). Per-item errors (one bad feed, one LLM call timing out)
  are logged but do not fail the run.
- `tail -F /var/log/agents-feeds.log` to watch live during a tick.
- If a feed keeps failing to refresh, check its `last_status` /
  `last_error` columns in the `feeds` table or the source's
  homepage — many feeds drop RSS without notice.
- The `feeds_enabled` flag on an agent is read from the
  `feeds: enabled` line in their `identity.md` frontmatter at sync
  time. Add the line, run `POST /api/feeds/sync-agents` (or click
  "Re-sync agents" in the UI), and the cron will start picking that
  agent up on the next tick.

## Security

- The cron's API key has full admin scope today. A leak is a full
  compromise of the Stranger Agents instance. Keep the env file `chmod 600`
  and don't commit it.
- The key is stored hashed (SHA-256) in the `api_keys` table; only
  the prefix is recoverable from the DB. The raw key only ever exists
  in your env file.
- Rotate by minting a new key, swapping the env file, then deleting
  the old row from `api_keys`.
