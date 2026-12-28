# Deployment

Stranger Agents is a Next.js app with a custom Node server. Production installs
should run `server.mjs`, not `next start`, because the custom server owns the
workspace terminal WebSocket and workspace cleanup sweep.

## Build

Use one Node major consistently for install, build, and runtime. Native modules
such as `better-sqlite3` and `node-pty` are ABI-sensitive.

```bash
npm ci
npm run build
```

## Systemd

Example unit:

```ini
[Unit]
Description=Stranger Agents
After=network.target

[Service]
Type=simple
WorkingDirectory=/srv/stranger-agents
ExecStart=/usr/bin/node server.mjs
Environment=NODE_ENV=production
Environment=PORT=3017
Environment=DATA_DIR=/var/lib/stranger-agents
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

After changing the unit:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now stranger-agents
```

## Reverse Proxy

Terminate TLS at your reverse proxy and forward HTTP plus WebSocket traffic to
the app port. The workspace terminal uses `/api/pty`, so WebSocket upgrade
headers must be forwarded.

## Data Directory

Set `DATA_DIR` to a persistent path writable by the service user. It stores the
SQLite database, uploads, generated workspaces, and related runtime state.

The agent's `addIdea` tool appends to `<DATA_DIR>/IDEAS.md` by default (created
on first use). Set `STRANGER_AGENTS_IDEAS_PATH` to point it at a different
ideas file — useful when the agent keeps a single idea log outside the data
directory. The gateway plugin's equivalent is
`STRANGER_AGENTS_GATEWAY_IDEAS_PATH` (default: `<workspace dir>/IDEAS.md`).

The `searchMessages` and `getRecentMessages` tools are off until
`STRANGER_AGENTS_MESSAGE_SEARCH_DB` points at a message-history SQLite file.
Every chat user with the `messages` tool group can read it, so don't point it
at the gateway's full history DB. Build a filtered copy on a cron instead;
DMs and group DMs are never copied, non-Slack workspaces (e.g. Discord, which
does not store channel visibility) are rejected, private/group Slack channels are
excluded by default (opt in with `--include-private-channel`), and public Slack
channels are copied only when they are in an allowed workspace and not excluded:

```bash
node plugins/gateway/scripts/export-shared-messages.mjs \
  --src <gateway messages.db> --dest <DATA_DIR>/shared-messages.db \
  --workspace slack:<workspace> --exclude-channel <name-or-id>
```

The export is rebuilt in full on each run and replaced atomically (mode 644).

For stricter systemd hardening, make the app checkout read-only and grant write
access only to `DATA_DIR` and any configured workspace or file-inbox paths.

## Updating

```bash
git pull --ff-only
npm ci
npm run build
sudo systemctl restart stranger-agents
```

Never bake access tokens into git remotes on shared hosts. Use your deployment
platform's secret store, deploy keys, or one-shot authenticated fetches.

## Verify

```bash
systemctl is-active stranger-agents
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3017/
journalctl -u stranger-agents -n 80 --no-pager
```

Expected startup logs include the custom server URL and plugin load summary. In
the browser, check login, a basic chat turn, artifact rendering, and, for admins,
workspace terminal startup.
