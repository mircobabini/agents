<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

## Shared markdown editing + file trees

The Rich/Code editing UX is ONE implementation: `components/markdown-editor.tsx`
(`useStoredEditVariant` + `EditVariantToggle` + `MarkdownEditorBody`). It backs the
artifact pane, the context-file editor, and the workspace file/manifest editors.
Persistence keys stay per-surface (`agents-context-edit-mode`,
`agents-artifact-edit-variant`, `agents-workspace-edit-variant`) so defaults can differ.
Change editing UX there — do not fork a per-pane copy.

Likewise all file browsing goes through `components/file-tree.tsx` (`FileTree`,
`FilePathBreadcrumbs`) — the artifact pane and workspace pane are adapters over it.

## New features ship behind a flag

Anything beta or experimental (new views, scheduled jobs, agent tools, chat
behavior) gets a feature flag and defaults off, so it can merge to `dev`/`main`
without changing installs that don't opt in. Declare it, gate it on the server
*and* in the UI, and give sub-features a `parent`. How: `docs/features.md`.

## Custom server + native modules (workspaces/terminal)

The app no longer runs under plain `next start`. `server.mjs` wraps Next's
request handler and adds only the `/api/pty` WebSocket terminal (node-pty).
Workspace pruning runs through the in-app scheduler in `lib/scheduler/`.
Production systemd units should use
`/usr/bin/node server.mjs` (with `PORT` set for the install).

**Native modules (`better-sqlite3`, `node-pty`) must match system Node v22.**
The service runs on `/usr/bin/node`; interactive shells default to nvm Node 24.
Always install/rebuild with the system toolchain:

```bash
/usr/bin/npm install        # never bare `npm install` from an nvm shell
/usr/bin/npm run build
```

If the service logs `Module did not self-register` or a NODE_MODULE_VERSION
mismatch, someone ran nvm npm in this repo — rerun `/usr/bin/npm rebuild
better-sqlite3 node-pty` and restart the service.

## This repo is open source — no deployment-specific code or config

Stranger Agents is used by other orgs. Nothing about any one deployment (model
rosters, org names, workspace/channel names, real conversation content, host
paths) belongs in tracked files. The split:

- **Tracked here:** generic code, `config/*.example.json` templates, synthetic
  test data (use neutral names like `acme` / `botley` / `example.com` — never a
  real org, product, person, or Slack channel).
- **Untracked per-install config:** the real `config/models.json`,
  `config/branding.json`, `config/plugins.json`, `.env*`, and gateway
  `deployment.local.yaml` — all gitignored on purpose. Model/tier/classifier
  choices are per-deployment config, not repo defaults.
- **External plugin/config repos:** org-specific tools, prompts, deployment
  dirs, and operational scripts (benchmark/replay harnesses run against real
  traffic, their fixtures, analysis output) live in the operator's own repo
  (e.g. an external plugin symlinked into `plugins/`, or a config dir pointed
  at via `STRANGER_AGENTS_GATEWAY_CONFIG_DIR`).

When changing model-selection behavior specifically: new capabilities go in
code with generic defaults; which models a deployment actually uses goes in
that deployment's untracked `config/models.json` (see `models.example.json`).
Never commit a real fixture of Slack/Discord/support traffic — synthetic
fixtures only.
