# Job jail

`jail-run.sh` runs one job command in a bubblewrap jail without root:

- **Filesystem:** read-only `/usr`, an allowlist of `/etc` files, node, the claude binary, and the jobs toolchain (`$JOBS_TOOLS_DIR`, default `~/.local/share/agents-jobs`: hyperframes, yt-dlp, deno, a Python venv with librosa). The workspace (its real path; a symlinked workspace path is refused) is mounted read-write at `/work`. Job types can add read-only mounts under `/opt/job/` (`--ro-bind-extra SRC:DST`). The rest of the host home is not visible.
- **State outside the workspace:** `HOME` is `/home/job`, bound from `$JOBS_STATE_DIR/<key>/home` (default `~/.local/state/agents-jobs`; `<key>` = first 16 hex digits of sha256 of the workspace's real path), so claude session transcripts persist per workspace and `--resume` works across runs. The worker passes each run's io dir (`--io`, bound at `/job`: `input.json`, `progress`, `result.json`) and log path (`--egress-log`) from the same tree. Every state dir is created mode 700 and must be a real directory owned by the worker user, outside the workspace; nothing about the jail is kept in the workspace, so a job can't plant a symlink the next run's setup follows.
- **Network:** a private network namespace. A per-job egress proxy (`egress-proxy.mjs`, on a unix socket) allows public unicast only. It resolves each host once, refuses the connection if any resolved address is loopback, `0.0.0.0/8`, RFC 1918, CGNAT/Tailscale (`100.64/10`), link-local (incl. `169.254.169.254`), multicast, broadcast or reserved, and dials the vetted address. IPv6 literals are parsed to bytes: IPv4-mapped (`::ffff:7f00:1`), IPv4-compatible (`::7f00:1`), SIIT, NAT64 (`64:ff9b::/96`) and 6to4 (`2002::/16`) addresses are checked as the IPv4 address they carry; Teredo (`2001::/32`) and anything outside global unicast `2000::/3` (ULA, link-local, multicast, `::`, `::1`) are refused. It also refuses this host's own addresses: every interface address and its on-link subnet (a cloud box's public IP, a home box's global IPv6 and its LAN neighbours' v6), plus `JOBS_EGRESS_DENY` (comma-separated IPs or CIDRs; set it to the public IP of a box behind NAT so a job can't come back in through port forwards). Only ports in `JOBS_EGRESS_PORTS` (default `80,443`) are dialed, so no SMTP, SSH or database ports anywhere. Inside the jail, `bridge.mjs` exposes it as `127.0.0.1:3128` and `HTTPS_PROXY`/`HTTP_PROXY` point at it.
- **Claude login (credential proxy, `--claude` only):** the jail never holds a Claude credential. With `--claude` (the worker passes it for claude-executor jobs only), `anthropic-proxy.mjs` runs host-side per job on a second unix socket, exposed in the jail as `127.0.0.1:3129`; the jail sets `ANTHROPIC_BASE_URL=http://127.0.0.1:3129` and a placeholder `CLAUDE_CODE_OAUTH_TOKEN`, so claude sends subscription-style requests (`Authorization: Bearer <placeholder>`, `anthropic-beta: …oauth-2025-04-20…`) to the proxy. The proxy accepts only `/v1/…` paths, drops the job's `Authorization`/`x-api-key`, adds `Authorization: Bearer <host token>` (and the oauth beta flag if missing), and forwards to `https://api.anthropic.com`. The host token is `CLAUDE_CODE_OAUTH_TOKEN` from the worker's environment when set (a long-lived token from `claude setup-token`), else the `accessToken` in `~/.claude/.credentials.json` (`--creds FILE` / `JOBS_CLAUDE_CREDENTIALS`), re-read on every request. The proxy never refreshes that token: when it is expired (or within a minute of it) the job gets a 401 saying so. The host's own Claude Code refreshes the file whenever it runs; on a box where nothing else runs claude, use `claude setup-token` instead. Without `--claude` (exec jobs) there is no proxy, no socket, and no `ANTHROPIC_BASE_URL` or placeholder token in the jail.
- **Logs:** both proxies append to the egress log (`CONNECT host:port`, `DENY …`, `anthropic POST /v1/messages`), by default `<state>/egress.log`; worker runs use `$JOBS_STATE_DIR/<key>/runs/<run id>/egress.log`, next to `output.log`. The worker logs the path for each jailed run.
- **Resources:** `systemd-run --user --scope` with `CPUQuota`, `MemoryMax` (no swap) and `TasksMax`, plus `nice 10` and `ionice -c3`, so renders can't starve the web app or gateway. `/tmp` in the jail is a tmpfs charged to `MemoryMax`.
- **Disk:** `--disk` (default `JOBS_DISK_MAX`, else `20G`; `0` = off) caps how much the workspace, jail home and io dir may grow during the run. No single file may exceed it (`ulimit -f`; the writer gets `SIGXFSZ`), and a watchdog checks `du` every `JOBS_DISK_CHECK_S` (10 s) and kills the jail (exit 75, `jail-run: disk cap hit` on stderr) once the total grows past it. The same watchdog kills it if the host filesystem's free space drops below `JOBS_DISK_MIN_FREE` (default `5G`), and a job won't start below that floor; the floor also covers what `du` can't see (a directory the job made unreadable).
- **Secrets:** pass what a job type needs with `--env K=V`; nothing from `~/.env` is inherited. The proxy and Claude variables are set after `--env`, so a job's env can't override them.

```bash
worker/jail/jail-run.sh --workspace /path/to/ws --cpu 400% --mem 6G [--gpu] [--env MODAL_TOKEN_ID=…] --claude -- \
  bash -c 'claude -p --model claude-opus-5-5 --dangerously-skip-permissions < prompt.md'
```

Prepare the toolchain once per box (the versions below are the ones this repo was tested with):

```bash
T=~/.local/share/agents-jobs
python3 -m venv $T/venv && $T/venv/bin/pip install librosa==1.0.0 numpy==2.5.4 Pillow==12.3.0 soundfile==0.14.0 yt-dlp==2026.8.19
npm --prefix $T/npm install hyperframes@0.8.166
# The Chrome build hyperframes 0.8.166 asks for (CHROME_VERSION in its dist). jail-run.sh uses the newest
# chrome-headless-shell in the cache, so keep only this one there.
npx @puppeteer/browsers install chrome-headless-shell@152.0.7977.30 --path ~/.cache/puppeteer
mkdir -p $T/bin && ln -s ../npm/node_modules/.bin/hyperframes $T/bin/ && ln -s ../venv/bin/yt-dlp $T/bin/
# plus a deno binary (2.9.7 tested) at $T/bin/deno
```

When you upgrade hyperframes, check the Chrome version it wants: `grep -o 'CHROME_VERSION = "[^"]*"' $T/npm/node_modules/hyperframes/dist/*.js`.

Requirements: bubblewrap with unprivileged user namespaces allowed (Ubuntu 24.04 ships an AppArmor profile for `bwrap`), and a systemd user manager with `cpu`, `memory` and `pids` delegated.

Smoke test after setup:
- From inside the jail, `~/.env` and any `.credentials.json` should be absent, and `curl` to `127.0.0.1`, `[::ffff:7f00:1]`, a LAN address and a Tailscale (100.64/10) address should be refused (403 from the proxy, or no route), while `curl https://example.com` succeeds.
- `claude -p "say ok"` should answer through the credential proxy (the egress log shows `anthropic POST /v1/messages`).
- A short HyperFrames render should finish.

Tests: `test/egress-proxy.test.ts` (address classification, host addresses, ports, CONNECT refusals), `test/jail-escape.test.ts` (real jail: symlink plants, mounts, loopback bypass forms, ports and host addresses, stdin, disk cap; skipped where bwrap or a systemd user manager is unavailable).
