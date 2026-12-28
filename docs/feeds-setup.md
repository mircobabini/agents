---
title: Enabling the Feeds Plugin
summary: End-to-end setup for per-agent RSS/Atom feed subscriptions and the hourly research loop
read_when:
  - Turning on feeds for a fresh Stranger Agents install
  - Adding feeds to an agent that didn't have them before
  - Debugging "feeds routes 404" after a deploy
---

# Enabling the Feeds Plugin

The feeds plugin gives any agent the ability to subscribe to RSS/Atom feeds, fetch items, and produce research notes on a schedule. This doc walks the full setup, from a fresh clone to a running cron.

If you only need the cron piece (plugin already enabled), see [cron.md](./cron.md).

## 1. Enable the plugin

The feeds plugin is bundled but gated by `config/plugins.json` (operator-local, gitignored). Without it in the active list, every `/api/feeds/*` route returns 404 with no other signal.

```bash
# In the repo root:
cp config/plugins.example.json config/plugins.json
```

The shipped example includes `feeds`. If you have an existing `config/plugins.json` that predates the addition, append `"feeds"` to the array.

The plugin pulls in `rss-parser`, `jsdom`, and `@mozilla/readability`. They are listed in `package.json`, so a fresh `npm install` is enough — no extra steps. After enabling the plugin for the first time on a host where these were not previously installed, run `npm install` before the next build.

Optional: set a public contact URL in feed-reader user agents. By default the
feeds plugin uses `STRANGER_AGENTS_URL` when building its user agent strings.

```bash
STRANGER_AGENTS_URL=https://agents.example.com
# Override the full strings only if your deployment needs custom crawler IDs:
# STRANGER_AGENTS_FEEDS_USER_AGENT="Mozilla/5.0 (compatible; MyFeedsBot/1.0; +https://agents.example.com)"
# STRANGER_AGENTS_READER_USER_AGENT="Mozilla/5.0 (compatible; MyReaderBot/1.0; +https://agents.example.com)"
```

## 2. Build and restart

Next serves the built `.next/` bundle, so a new plugin doesn't take effect until you rebuild.

```bash
npm run build
# then restart your Stranger Agents process (systemd unit, pm2, however you run it)
```

After restart, the startup log should include feeds in the loaded set:

```
[plugins] Loaded: voices, github, agents, suno, feeds
```

If you see a warning that says "N agent(s) have feeds: enabled but the feeds plugin is not loaded", it means step 1 was missed.

## 3. Opt agents in

Each agent that should use feeds gets a `feeds: enabled` line in its `identity.md` frontmatter.

```yaml
---
emoji: "📚"
accentColor: "#6366f1"
feeds: enabled
---
```

Then sync the filesystem state into the `agents` cache table:

```bash
# From the repo root, with STRANGER_AGENTS_URL + STRANGER_AGENTS_API_KEY in the env:
node bin/agents-cli.mjs feeds sync-agents
```

The response shows `upserted` (how many agent rows were touched) and `deactivated` (how many folders were missing on disk).

## 4. Subscribe agents to feeds

Pass any feed URL — or an HTML homepage URL and let autodiscovery find the feed.

```bash
node bin/agents-cli.mjs feeds sub <agent-slug> https://example.com/feed
```

Repeat per agent / per feed. Inspect a subscription set with:

```bash
node bin/agents-cli.mjs feeds list <agent-slug>
```

A successful subscribe seeds the latest items (typically 10-30) so the research loop has something to chew on without waiting for the next refresh.

## 5. Smoke-test the runner

Before installing cron, hit the runner manually.

```bash
STRANGER_AGENTS_URL=http://localhost:3017 \
STRANGER_AGENTS_API_KEY=fg_... \
  node scripts/run-feeds.mjs --refresh-only
```

You should see `refresh start` → `refresh done — feedsRefreshed=N` and exit 0. Then run a tiny research pass to verify LLM access works:

```bash
node scripts/run-feeds.mjs --skim=2 --read=1 --deep=0
```

Watch for `[run-feeds] plan <agent>: skim=…` and `ok: <agent> skim item <id> interest=<score>` lines.

## 6. Wire up cron

See [cron.md](./cron.md) for the full crontab recipe. Short form: one line at the top of every hour, wrapped in `flock` so overlapping runs are skipped.

```cron
0 * * * * flock -n /tmp/agents-feeds.lock bash -c 'set -a; source ~/etc/agents-feeds.env; set +a; cd /path/to/agents && node scripts/run-feeds.mjs >> ~/logs/agents-feeds.log 2>&1'
```

## 7. Watching YouTube videos (optional, experimental)

Video watching sits behind the experimental `feeds.video_watch` feature flag,
off by default (Settings → Features, or
`STRANGER_AGENTS_FEATURES=feeds.video_watch`). While it is off nothing below
runs: no watch pass, no `watch` option on `read_url`, no `watch_mode` in the
agent's feed tools or the Feeds view, and the `read_url` description, result
shape, and system prompt are the same as without this feature.

Agents read YouTube videos through their transcripts. With the flag on and a
Gemini key set (`GOOGLE_AI_API_KEY`, or `GEMINI_API_KEY`), they can also actually *watch* a
video: a Gemini video model sees the frames and hears the audio and writes a
neutral audiovisual description (timeline, editing, on-screen text, sound and
music), then the agent's own reading model writes its impressions from that
description plus the transcript. Captionless videos — most music videos — can
only be covered this way.

Watching is a second pass in each feed cycle, after skim/read/deep and the
reading list (`watch` budget, default 3 per cycle, at most 1 per source).
`POST /api/feeds/run` and `agents-cli feeds run` watch only when given a
`watch` budget (`--watch=N`); `scripts/run-feeds.mjs` passes one. Each
YouTube subscription has a `watch_mode`:

| watch_mode | Behaviour |
|---|---|
| `never` (default) | Transcripts only. |
| `auto` | A cheap classifier (the configured classifier model, with a heuristic fallback) decides per video: watch when the visuals or sound are the point — music videos, performances, visual tutorials, demos — or when there is no transcript. Talking heads stay transcript-only. |
| `always` | Watch every video the agent rated worth a full read (interest ≥ 6). |

Every subscription, existing or new, starts at `never`, so turning the flag on
costs nothing until an admin or the agent opts a channel in.

Set it from the Feeds view (source `⋯` menu → Watch), the API
(`PATCH /api/feeds { agentSlug, feedId, watch_mode }`), or let the agent use its
`subscribe_feed` / `update_feed` tools.

With the flag on, the system prompt sends YouTube URLs and "watch this video"
requests to the feeds `read_url` tool, and keeps core `readUrl` for articles.
In chat, `read_url` on a YouTube URL uses the subscription's `watch_mode` when
the channel is one the agent follows, and the `auto` classifier otherwise. The
word "watch" in a message does not force a watch; the tool's `watch: "force"`
option does (meant for questions about the visuals or sound, or a captionless
video the user wants covered). Earlier watches are returned from the database
instead of re-watching, and the result always states whether a watch happened.
Chat watches (forced or not) are capped per agent per rolling hour
(`STRANGER_AGENTS_VIDEO_CHAT_WATCHES_PER_HOUR`, default 5); past the cap the
read returns the transcript with the watch skipped. A chat watch is reserved
before the paid call, so concurrent turns can't exceed the cap or watch the
same video twice, and it is cancelled when the chat turn or request ends, or
after 4 minutes.

Every attempt is recorded in `agent_watches` (description, impressions, token
usage, status, classifier reason). Status is `ok`/`failed` for a watch that
ran, `skipped` for a classifier "no", `pending` while a watch is in flight
(abandoned reservations turn `failed` after the timeout), and `blocked` when
a chat watch was refused for the hourly cap or a missing key. Under
`watch_mode = always`, earlier classifier skips are ignored, and only
feed-pass failures count toward the retry limit. Watch descriptions and the
agent's impressions go through the same security scan as transcripts; a
rejected description fails the watch. Successful watches also write
`agent_notes` rows (`summary` = description, `take` = impressions) with
`metadata.source = "watch"`. A failed watch is retried at most once.

Independent of the flag, failed body/transcript fetches are counted per item,
and the read pass skips an item (any URL, not just videos) after three
consecutive failures, the same way it skips items already known to be thin,
empty, or paywalled. A successful fetch resets the count.

| Env var | Default | |
|---|---|---|
| `STRANGER_AGENTS_VIDEO_MODEL` | `gemini-3.8-flash` | Video model. |
| `STRANGER_AGENTS_VIDEO_MODEL_FALLBACK` | `gemini-3.6-flash` | Used after repeated 429/5xx ("high demand") from the primary. |
| `STRANGER_AGENTS_VIDEO_AGENTIC_MIN_SECONDS` | `600` | Videos at least this long use `AGENTIC` processing (the model seeks through the video); shorter ones use `STATIC` frame sampling, which is more accurate on short clips. Unknown length starts `STATIC` and retries `AGENTIC` if the video overflows the input token limit. |
| `STRANGER_AGENTS_VIDEO_CHAT_WATCHES_PER_HOUR` | `5` | Chat watch attempts per agent per rolling hour; `0` disables chat watches. |
| `STRANGER_AGENTS_FEEDS_WATCH` | `1` | Per-run watch budget for `scripts/run-feeds.mjs` (`--watch=N`). |

Only public videos can be watched; unlisted and private videos fail and are
not retried endlessly. A watch typically takes 20 seconds to about 2 minutes,
so while the flag is on the `feeds:cycle` job's runtime limit rises from 10 to
20 minutes and its per-agent lock from 15 to 25 minutes.

## Reading models and effort

Each reading depth picks its model from `.env.local`; skim and deep default to the standard model, so only `STRANGER_AGENTS_READING_MODEL` is required.

| Variable | Used for | Default |
|---|---|---|
| `STRANGER_AGENTS_READING_MODEL` | read passes, video-watch takes | `claude-sonnet-4-6` |
| `STRANGER_AGENTS_READING_MODEL_SKIM` | skim passes | the standard model |
| `STRANGER_AGENTS_READING_MODEL_DEEP` | deep passes | the standard model |
| `STRANGER_AGENTS_READING_MODEL_FALLBACK` | standard model on quota/429 | OpenRouter equivalent for native Kimi IDs, else none |
| `STRANGER_AGENTS_READING_MODEL_SKIM_FALLBACK` | skim model on quota/429 | the standard model |
| `STRANGER_AGENTS_READING_MODEL_DEEP_FALLBACK` | deep model on quota/429 | OpenRouter equivalent for native Kimi IDs, else none |
| `STRANGER_AGENTS_READING_EFFORT_SKIM` | skim reasoning effort | the model's default |
| `STRANGER_AGENTS_READING_EFFORT` | read and watch reasoning effort | the model's default |
| `STRANGER_AGENTS_READING_EFFORT_DEEP` | deep reasoning effort | the model's default |

Model values are `id`s from `config/models.json`. Fallbacks chain (skim → standard → its fallback), and each call walks down the chain past exhausted models. A quota/429 marks the model that hit it exhausted for the life of the process. A dedicated skim model that fails for any other reason falls back for that call. An auth or config error (auth command, 401/403/404/426) skips it for 15 minutes at once; other errors, 400 included, do so after 3 in a row. When the 15 minutes end, one failed probe parks it again. Each outage logs one `[reading] skim model … down (…)` line with the error when it is first parked, and one `[reading] skim model … recovered` line on the next success. Each `agent_reads` row records the model that actually served it in `model` (for read/deep, the take pass), so `SELECT read_mode, model, count(*) FROM agent_reads GROUP BY 1, 2` shows where reading went. Efforts take `low`, `medium`, `high`, `xhigh` or `max`; they are sent only when the model's `models.json` entry has a `reasoning` block, using that provider's format (adaptive thinking + effort for Anthropic-format endpoints, `reasoning_effort` for OpenAI-compatible ones). Except on direct Anthropic models, a level the model doesn't list is swapped for its `reasoning.default`, so an effort carried to a fallback model stays valid. Unknown values are ignored.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `/api/feeds/*` returns 404 | Plugin not in `config/plugins.json` | See step 1. The startup warning at step 2 catches this when at least one agent has `feeds: enabled`. |
| Startup log: `Module not found: Can't resolve 'rss-parser'` | `npm install` not run since the feeds plugin landed | `npm install` from repo root, then rebuild. |
| `feeds sub` returns "No RSS/Atom feed found" | The plugin tried autodiscovery on an HTML page and came up empty. Many SaaS / no-code sites do not expose RSS. | Look for the feed URL by hand (`view-source:` + search for `rss`, `feed`, `atom`). |
| `feeds sub` returns "Invalid character in entity name" or "Unquoted attribute value" | Feed XML is malformed | Source-side bug; pick an alternate feed or wait for the publisher to fix. |
| Research run logs `last_status = empty` for a feed | Source has no items yet, or the parser found a valid feed shell with zero entries | Usually transient. Re-check after the next refresh. |

## Related

- [cron.md](./cron.md) — production cron recipe and tuning knobs
- [api-and-cli.md](./api-and-cli.md) — `agents-cli` reference, including all `feeds` subcommands
