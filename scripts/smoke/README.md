# Stranger Agents smoke-test harness

A green smoke test that boots the app against a **throwaway** DB/data dir on a
**safe port** and asserts each subsystem still responds. It's a characterization
test of *current* behavior — the safety net for a refactor: run it before, run it
after, prove nothing broke. It does not change app code.

## Run it

```bash
cd /path/to/agents
node scripts/smoke/run-smoke.mjs
```

Exit 0 + `[smoke] GREEN` = pass. Exit 1 = a subsystem regressed (failed
assertions are listed).

Modes:

```bash
node scripts/smoke/run-smoke.mjs                 # next dev (fast, default)
SMOKE_MODE=prod node scripts/smoke/run-smoke.mjs # next build && next start
```

## What it asserts (12 checks)

| Subsystem | Check |
|-----------|-------|
| health | `GET /api/health` with bearer → 200 `{ok:true}`; without auth → 401 (middleware-gated) |
| chat | `POST /api/chat` WITHOUT auth → 401 (auth gate wired); WITH auth + empty body → 400 (route wired, **no** 500, no real model call) |
| published-artifacts | `GET` list (admin bearer) → 200 array; without auth → 401; `POST` tiny public bundle → 201 + `shortCode` |
| artifacts (public viewer) | `GET /artifacts/<code>` → 200 HTML |
| feeds | `GET /api/feeds/stats` (admin bearer) → 200; without auth → 401 |
| dashboard | `GET /api/admin/dashboard` (admin bearer) → 200 + expected keys; without auth → 401 |

No real LLM call is ever made — chat is exercised only at its auth gate and its
empty-body validation path.

## Safety

- Port **3099** by default. Refuses to start on the common staging ports 3017/3018.
- Throwaway `DATA_DIR` via `mktemp` (`/tmp/agents-smoke-*`). DB + published-artifact
  bundles all live there. The real data dir / real `agents.db` are never touched.
- No systemd service is touched, no deploy script run, no git write.
- Server is killed (whole process group) and the temp dir removed on exit —
  success **or** failure.

## How it boots

1. `mktemp` a temp `DATA_DIR`.
2. Spawn `next dev --port 3099 --hostname 127.0.0.1` with a minimal env (below).
3. Poll the public, DB-free `GET /api/auth/config` for readiness.
4. Force DB creation+migration by hitting `GET /api/published-artifacts` with a
   self-signed admin JWT (we hold the JWT secret). That route runs the app's
   `getDb()` → `initSchema()` and, unlike `/api/admin/dashboard`, imports no
   plugins — so DB init never depends on optional plugin modules.
5. Insert an admin user directly into the temp DB and mint an `fg_` API key
   (mirrors `scripts/mint-api-key.mjs`).
6. Run the HTTP assertions with the admin bearer.
7. Tear down.

## Env vars / DB-path knobs (the refactor will need these)

Set by the harness when booting the app:

| Var | Value used | Purpose |
|-----|-----------|---------|
| `DATA_DIR` | temp dir | Root for DB + uploads + published bundles. `getDb()` opens `$DATA_DIR/agents.db`; bundles write to `$DATA_DIR/published-artifacts/`. |
| `STRANGER_AGENTS_DB_PATH` | `$DATA_DIR/agents.db` | Read by `scripts/mint-api-key.mjs` (the app's `getDb()` ignores it and derives the path from `DATA_DIR`). |
| `AUTH_MODE` | `email-only` | Permits a local path; bearer API-key auth works regardless. |
| `STRANGER_AGENTS_URL` | `http://127.0.0.1:3099` | App self-URL. |
| `STRANGER_AGENTS_JWT_SECRET` | `smoke-test-jwt-secret` | Signs sessions; harness reuses it to self-sign the bootstrap admin JWT. |
| `STRANGER_AGENTS_ADMIN_EMAILS` | `smoke-admin@example.test` | Would auto-grant admin on UI login (harness sets the role directly instead). |
| `AUTOMEM_ENDPOINT` | `http://127.0.0.1:1` | Deliberately unreachable; recall fails gracefully (no network needed). |
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GOOGLE_AI_API_KEY` / `AUTOHUB_BASE_URL` | empty | No real model call is triggered. |

Harness-only knobs: `SMOKE_PORT` (default 3099), `SMOKE_MODE` (`dev`|`prod`),
`SMOKE_BOOT_MS` (default 90000).

## Dependency note

`jsdom`, `@mozilla/readability`, and `rss-parser` are in `package.json` but were
missing from `node_modules` in this checkout. The feeds plugin imports them, so
`/api/feeds/stats` and `/api/admin/dashboard` (which load the plugins registry)
500 in dev until they're installed. Fix once with the repo's pinned wrapper
(Node v22, no native rebuild):

```bash
npm run install:native   # == /usr/bin/npm install
```
