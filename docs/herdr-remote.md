# Sessions on another machine (remote herdr servers)

A workspace's sessions can run on a herdr server on a different machine, reached over a private network. That machine runs a small **host agent** (`bin/herdr-host-agent.mjs`) as the session user; the app talks to it over HTTP with a bearer key. Everything else about [sessions](./sessions.md) works the same: the inbox, prompts, keys, dialogs, the session terminal, transcripts, resume, idle close.

```
app box                                  remote box (session user)
───────                                  ──────────────────────────
web app ──HTTP + key──▶ herdr-host-agent ──▶ herdr CLI ──▶ herdr socket
                                         └─▶ session logs (read-only)
```

## What the host agent does

It is one file, Node 22, no dependencies. It exposes only:

| Endpoint | Body | Answer |
|---|---|---|
| `POST /v1/ping` | `{}` | `{ ok, version }`: answers at once (the app's liveness check) |
| `POST /v1/health` | `{}` | `{ ok, version, herdr: { ok, panes } }` |
| `POST /v1/herdr` | `{ args, timeout? }` | `{ exitCode, stdout, stderr, errno? }`: one herdr CLI call against the local socket |
| `POST /v1/fs/stat` | `{ path }` | `{ size, mtimeMs, ino, isFile, isDirectory }` |
| `POST /v1/fs/realpath` | `{ path }` | `{ path }` |
| `POST /v1/fs/readdir` | `{ path }` | `{ entries: [{ name, isFile, isDirectory }] }` |
| `POST /v1/fs/read` | `{ path, offset, length }` | the bytes (`application/octet-stream`, at most 4MB per call) |

- **Auth.** Every request, including unknown paths, needs `Authorization: Bearer <key>`, compared in constant time; a wrong or missing key gets `401`. The key is trimmed wherever it comes from, and the agent refuses to start with one shorter than 24 characters.
- **herdr calls** run with `execFile` (no shell) and only for the subcommands the app uses: `api snapshot`; `pane process-info|read|send-keys|send-text|run|move|zoom|close|rename`; `agent prompt|start` (exactly one `--kind`, which must be `claude`, `codex`, or `pi`); `tab create|rename|close`; `workspace create|rename`. Anything else is `403`. Timeouts are capped at 90s; at most 16 run at once, and file calls at most 8 at once.
- **Files** are read-only and confined to the harness session-log folders: every path is resolved to its real path (symlinks followed) and must be one of those folders or inside one. Nothing outside them can be listed, read, or even stat'ed.
- Request bodies must be JSON objects (`400 invalid_json` otherwise). `/v1/fs/read` refuses anything but a regular file before opening it, so a FIFO can't block it.
- Errors are JSON `{ "error": { "code", "message" } }` with a 4xx status.

**What the key is worth.** herdr panes run commands (that is what a Shell session is), so the key is as good as a shell as the session user on that machine. Keep it secret, run the agent as a user with nothing more than the sessions need, and listen only on a private network (WireGuard, Tailscale, a VPC). The agent speaks plain HTTP; for anything but an encrypted private link, put it behind a TLS proxy and use an `https://` URL.

## Run it on the remote machine

As the session user (who runs herdr and the harnesses), with this repo or just the one file:

```bash
# a long random key, readable only by this user
umask 077; openssl rand -hex 32 > ~/.config/herdr-host-agent.key
HERDR_HOST_AGENT_HOST=10.0.0.12 HERDR_HOST_AGENT_KEY_FILE=~/.config/herdr-host-agent.key \
  node bin/herdr-host-agent.mjs
```

Settings come from `--config <file.json>` and/or env (JSON key first, env in parentheses):

| Key | Default |
|---|---|
| `host` (`HERDR_HOST_AGENT_HOST`) | `127.0.0.1`: set the private-network address |
| `port` (`HERDR_HOST_AGENT_PORT`) | `7717` |
| `key` (`HERDR_HOST_AGENT_KEY`) or `keyFile` (`HERDR_HOST_AGENT_KEY_FILE`) | required |
| `herdrBin` (`HERDR_BIN`) | `~/.local/bin/herdr` |
| `socket` (`HERDR_SOCKET`) | `~/.config/herdr/herdr.sock` |
| `claudeProjectsDir` (`CLAUDE_PROJECTS_DIR`) | `~/.claude/projects` |
| `codexSessionsDir` (`CODEX_SESSIONS_DIR`) | `~/.codex/sessions` |
| `piSessionsDir` (`PI_SESSIONS_DIR`) | `~/.pi/agent/sessions` |

Set a `*Dir` to `""` to keep that harness's logs unreadable. A systemd user unit (`~/.config/systemd/user/herdr-host-agent.service`, then `systemctl --user enable --now herdr-host-agent` and `loginctl enable-linger <user>` so it survives logout):

```ini
[Unit]
Description=herdr host agent for Stranger Agents
After=network-online.target

[Service]
ExecStart=/usr/bin/node %h/stranger-agents/bin/herdr-host-agent.mjs
Environment=HERDR_HOST_AGENT_HOST=10.0.0.12
Environment=HERDR_HOST_AGENT_KEY_FILE=%h/.config/herdr-host-agent.key
Restart=on-failure
NoNewPrivileges=yes
PrivateTmp=yes

[Install]
WantedBy=default.target
```

herdr itself must be running for that user (as its own user service, or in a terminal). Check from the app box: `curl -s -X POST -H "Authorization: Bearer $KEY" http://10.0.0.12:7717/v1/health`.

## Point the app at it

In the app's `config/sessions.json` (untracked; restart after editing), add a server with `url` and the key instead of `socket`:

```json
"servers": {
  "build-box": {
    "url": "http://10.0.0.12:7717",
    "keyEnv": "HERDR_BUILD_BOX_KEY",
    "claudeProjectsDir": "/home/acme/.claude/projects",
    "codexSessionsDir": "/home/acme/.codex/sessions",
    "piSessionsDir": "/home/acme/.pi/agent/sessions",
    "defaultCwd": "/home/acme"
  }
}
```

- `url`: `http://` or `https://`, with no credentials, query, or fragment; a plain `http://` URL logs a warning at startup. `key` holds the key inline, or `keyEnv` names an env var (e.g. in the app's `.env`) that holds it. An entry with both `socket` and `url`, a key under 24 characters, or a bad URL is ignored with a warning. The `default` server can't be remote.
- The `*Dir` keys are paths **on the remote machine**, the same folders the host agent allows. The app checks a log path against them by name; the agent re-checks every read by real path.
- `runAs` / `fileHelper` don't apply to a remote server.

Then create a linked workspace whose folder is on that machine. The settings form can't do that yet (it checks the folder on the app box), so use the API with a `sessions` config naming the server (checked like the settings form: known harnesses, an `agentId` when a harness needs one). Its folder is then taken as given, and the workspace is marked (`meta.remote`) as having its folder on that machine for good: its harnesses can only move to another remote server, and its folder is never used on the app box, even if config changes:

```bash
curl -X POST https://agents.example.com/api/workspaces -H "Authorization: Bearer $AGENTS_API_KEY" -H 'content-type: application/json' \
  -d '{"kind":"linked","name":"Build box","rootPath":"/home/acme/projects/app","agentId":"botley","sessions":{"harnesses":[{"id":"claude"},{"id":"shell"}],"server":"build-box"}}'
```

## What works, what doesn't (v1)

- **Works:** starting, adopting, prompting, keys and dialogs, the session's terminal view, transcripts (read from the end in chunks over the network), the inbox status and "working" activity (the watcher polls; nothing can watch another machine's disk), saved-session listing and resume, closing, the idle-close job, and the workspace **Terminal** view (a herdr shell pane on that machine).
- **Admin-only in v1.** Listing people on a workspace needs a server with `runAs`, which a remote server doesn't have, so only admins use remote workspaces.
- **Off, and refused rather than pointed at the app box:** the workspace **Files** view (`409 remote_server`; the panel says why), chat tools in the workspace (`readFile`, `listDirectory`, `writeFile`, `patchFile`, `runCommand` and disk artifact writes answer with an error; the chat's workspace prompt says the folder is elsewhere), the thread's workspace changes (`409`), and jobs in the workspace (the run fails). The same rule applies to any workspace whose `sessions.server` names a server missing from config or ignored as invalid (`unknown_server`): a path that happens to exist on the app box is never used.
- **Also off:** the close check for running background shells (it reads `/proc`, so it reports "unknown" and the close dialog asks) and the configured-default-model hint (argv and screen still show the model).
- **When the machine is down:** calls fail within seconds with `host_unreachable` (502) when the connection fails, and the app then skips that host for 5 seconds instead of waiting on every call. A call that runs past its timeout triggers a 1.5s `/v1/ping`: if the host doesn't answer that either (it hangs, or the link drops packets), it is treated as unreachable and skipped the same way; if it answers, only that call fails, with `host_timeout` (504). The inbox watcher and the idle-close job ask each server at once, so a dead host costs one timeout per run, not one per server. Its sessions keep their last state and are never marked ended for it; other servers and the rest of the inbox carry on (each server is polled separately). A wrong key shows as `host_auth_failed`.
- Pane ids and session-log paths are per server, as with any other server.
