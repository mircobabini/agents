# File Inbox

The file inbox is an admin-only file-drop on the dashboard. When configured, admins
can drag files (or click to choose) and they land in a directory on disk for
external processing or manual pickup.

## Enabling

Set the destination directory in the environment. The file inbox widget appears on
the dashboard only when this is set:

```bash
# Relative paths resolve against the app working directory.
# ./file-inbox is gitignored out of the box.
STRANGER_AGENTS_FILE_INBOX_DIR=./file-inbox

# ...or an absolute path anywhere the app user can write:
# STRANGER_AGENTS_FILE_INBOX_DIR=/srv/agents/file-inbox

# Optional: max single-file upload size in MB (default 100).
STRANGER_AGENTS_FILE_INBOX_MAX_MB=100
```

Then rebuild and restart (`next start` serves the built bundle):

```bash
npm run build
sudo systemctl restart agents.service
```

When `STRANGER_AGENTS_FILE_INBOX_DIR` is empty, the feature is off and the widget is hidden.

Legacy `STRANGER_AGENTS_DROPBOX_DIR`, `STRANGER_AGENTS_DROPBOX_MAX_MB`, and
`/api/dropbox` are still accepted for existing installs.

## Behavior

- **Access:** admin only. The widget and both API routes (`GET`/`POST /api/file-inbox`)
  require an admin session.
- **Storage:** files are written to the configured directory with their original
  name preserved. Names are sanitized to a safe basename and de-duplicated on
  collision (`report.pdf`, `report (2).pdf`, …). The widget lists the directory
  newest-first.
- **Safety:** uploads are gated to admins and written as inert files (nothing
  here executes them), so the chat-attachment extension blocklist is not applied.
  Path traversal is blocked: only the sanitized basename is used and the resolved
  write path is asserted to stay inside the file inbox directory.
- **The directory is created on first upload** if it does not exist.

## Files

- `config/app.ts` — `paths.fileInboxDir`, `paths.fileInboxMaxMb`
- `lib/file-inbox.ts` — config, listing, filename sanitization, target resolution
- `app/api/file-inbox/route.ts` — list + upload API (admin-gated)
- `app/api/admin/dashboard/route.ts` — surfaces `fileInbox: { enabled, path, fileCount }`
- `components/admin-dashboard.tsx` — the file inbox dashboard widget
