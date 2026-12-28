# Google Plugin

Lets each person connect their own Google account with **Connect with Google** (OAuth, offline access), and lets the sessions they start work with Google Docs and (when enabled) Google Drive as them. The refresh token is stored encrypted and never reaches the session or the browser.

One connection per person covers every Google service the deployment turns on. By default only **Docs** is requested; setting `GOOGLE_CONNECTION_ACCESS=docs,drive` (or `docs,drive-readonly`) enables Google Drive as well. YouTube can be added to the same connection later (see below).

## Setup

1. In Google Cloud (see "Google Cloud" below), use a **dedicated Web application** OAuth client, ideally in its own project with an **Internal** consent screen. Add `https://<your host>/api/manage/plugin-secrets/google/callback` as an authorized redirect URI. Enable the **Google Docs API** (and **Google Drive API** if enabling Drive) and add the matching scopes to the consent screen (`…/auth/documents`, plus `…/auth/drive` or `…/auth/drive.readonly` if enabling Drive).
2. Give the app the client's credentials:
   - `GOOGLE_CONNECTION_CLIENT_ID` / `GOOGLE_CONNECTION_CLIENT_SECRET` (use these on any shared server);
   - if those are unset, the sign-in client `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` is used. **That fallback is for development only.** Verification status, the unverified-app warning and Google's 100-user cap apply to the whole project, so adding sensitive or restricted scopes to the sign-in client's project can hold sign-in hostage to this feature.

   The redirect URI is built from `STRANGER_AGENTS_URL`, so it must be the public https URL people use.
3. Add `google` to `config/plugins.json` (it is in `config/plugins.example.json`). Without a client, or with `sessions.connections` off, nobody can connect; people who connected earlier still see the card with only **Remove**, which revokes at Google (Google's revoke needs no client).
4. Set `STRANGER_AGENTS_SECRET_KEY`. Turn on the `sessions.connections` flag; the card only shows while it is on (see "Personal connections" in `docs/sessions.md`).
5. Optional:
   - `GOOGLE_CONNECTION_ACCESS=docs,drive` enables Google Docs + Drive read/upload/edit/Trash (or `docs,drive-readonly` for read-only Drive). Unset defaults to `docs`. Existing users simply click **Reconnect** under Settings → General → Google to grant newly added Drive scopes incrementally.
   - `GOOGLE_CONNECTION_ALLOWED_DOMAINS=example.com,…` limits which Google accounts may connect. It defaults to `GOOGLE_ALLOWED_DOMAINS`, and an empty value allows any account.

Each person then opens Settings → General → *Google* and clicks **Connect with Google**.
- Google asks them to consent, and the app saves `{ refreshToken, scopes, email }` encrypted.
- **Test connection** refreshes an access token and shows `email · Docs`.
- **Remove** revokes the grant at Google and deletes the row. If Google can't be reached, the row is still deleted and the card says so.

### How the connection is checked

- The flow uses a single-use `state` bound to the person and the plugin, valid for 10 minutes, plus PKCE (S256).
- It asks for `access_type=offline` and `prompt=consent`, so Google always returns a refresh token.
- A grant without the Docs scope (someone unticked it), a grant with no refresh token, an account Google can't name or whose email Google hasn't verified (`email_verified`), or an account outside the allowed domains is refused, and what Google just issued is revoked.
- Reconnecting the same account keeps working. Revoking would end the new grant too, so the old token is simply replaced.
- Connecting a different account revokes the old account's token.

## Scopes and why

By default (`GOOGLE_CONNECTION_ACCESS` unset), the plugin asks for `openid email https://www.googleapis.com/auth/documents`:

- **`documents`** allows `documents.get`, `documents.create` and `documents.batchUpdate` on any Doc the person can open. It grants **no Drive access** (`drive` and `drive-upload` remain closed).
- **`drive.readonly`** (`GOOGLE_CONNECTION_ACCESS=docs,drive-readonly`) allows browsing, searching, exporting Docs/Sheets/Slides, and downloading media (`GET drive/files`, `GET drive/drives`), including Shared Drives (`supportsAllDrives=true&includeItemsFromAllDrives=true`).
- **`drive`** (`GOOGLE_CONNECTION_ACCESS=docs,drive`) adds folder/Doc creation (`POST drive/files`), copy (`POST drive/files/<id>/copy`), rename/move/Trash/restore (`PATCH drive/files/<id>`), and resumable upload initialization (`POST/PATCH drive-upload/files?uploadType=resumable`). Permanent `DELETE`, `/permissions`, `/revisions`, `/comments`, sharing-policy flags (`writersCanShare`, `copyRequiresWriterPermission`), `fields` queries mentioning `permissions`/`permissionIds`/`*`, `acknowledgeAbuse`, and non-resumable proxy uploads remain blocked at the proxy. Note: moving or copying a file into a shared folder inherits that folder's sharing.

`documents` is a **sensitive** scope; `drive` and `drive.readonly` are **restricted** scopes on External apps (requiring CASA verification), which is why Drive is opt-in and why using an **Internal** Google Workspace consent screen is strongly recommended for teams (Internal apps need no Google verification or CASA assessment).

## What sessions may do

### Google Docs (`$AGENTS_GOOGLE_API/docs`)
- **Read:** `GET documents/<id>` (`fields`, `suggestionsViewMode`, `includeTabsContent`, `prettyPrint`).
- **Create:** `POST documents` with JSON body.
- **Edit:** `POST documents/<id>:batchUpdate` with JSON body.

### Google Drive (`$AGENTS_GOOGLE_API/drive` and `$AGENTS_GOOGLE_API/drive-upload`, when enabled)
- **List / search files & Shared Drives:** `GET drive/files`, `GET drive/drives`, `GET drive/drives/<id>`.
- **Read metadata / download media:** `GET drive/files/<id>` (supports `?alt=media` streaming with `Range` / `Content-Length` / `ETag` headers) and `GET drive/files/<id>/export?mimeType=...`.
- **Create / copy / edit / move / Trash (when `drive` is enabled):** `POST drive/files`, `POST drive/files/<id>/copy`, `PATCH drive/files/<id>` (including `{"trashed": true}` / `{"trashed": false}`).
- **Direct large uploads (zero payload buffering through Next.js):** `POST drive-upload/files?uploadType=resumable` and `PATCH drive-upload/files/<id>?uploadType=resumable`. The proxy authenticates the metadata init request and returns Google's `Location` upload URI so the CLI streams the file bytes directly to Google.
- **Refused:** all `DELETE` calls (no permanent delete or `emptyTrash`), `/permissions`, `/revisions`, `/comments`, `useDomainAdminAccess`, `acknowledgeAbuse`, `fields` masks requesting `permissions`/`permissionIds`/`*`, non-resumable uploads on `drive-upload`, and sharing-policy fields on `PATCH`. (Moving or copying a file into a shared folder still inherits that folder's sharing.)

Example from a session:

```bash
# Docs
curl -s -X POST "$AGENTS_GOOGLE_API/docs/documents" -H 'Content-Type: application/json' -d '{"title":"Draft"}'
curl -s "$AGENTS_GOOGLE_API/docs/documents/$DOC_ID?fields=title,body"

# Drive via agents-cli (uses AGENTS_GOOGLE_API automatically, caches downloads by md5Checksum)
agents-cli drive drives
agents-cli drive ls <folderId>
agents-cli drive search "background music" --mime audio/
agents-cli drive pull <fileId> ./music.mp3
agents-cli drive push ./render.mp4 --folder <folderId>
agents-cli drive trash <fileId>
```

The `pull` binary cache lives in `~/.cache/stranger-drive` (override with `STRANGER_DRIVE_CACHE_DIR`) and prunes oldest-used files past 10 GB (`STRANGER_DRIVE_CACHE_MAX_BYTES`, set `0` to disable pruning).

## Adding YouTube or another Google API

- **YouTube** lives in its own [`plugins/youtube`](../youtube/README.md) plugin (`Connect YouTube` under **Shared connections**, `$AGENTS_YOUTUBE_API`) because YouTube Brand Accounts require an **External** OAuth client and shared workspace access, whereas Docs/Drive are per-user and stay on an **Internal** Workspace project.
- To add another Workspace API to `plugins/google` itself:
  1. Add an entry to `ACCESS` in `index.ts`.
  2. Add its base URL to `GOOGLE` / `endpointsFor`, so `session.upstream` gets it.
  3. Add its rules to `checkGoogleRequest`, gated on that access being enabled and granted.

The connect URL then asks for the new scopes too, with `include_granted_scopes`. People who connected earlier keep Docs, and **Test connection** lists only the services their grant covers, until they click **Reconnect** and consent again. The proxy refuses a service whose scopes the saved grant lacks.

## Google Cloud (admin steps, done by hand)

Nothing in this plugin creates or changes Google Cloud settings. Pick the right GCP topology for your deployment:

| Setup | Recommended GCP Project(s) & Audience | Why |
|---|---|---|
| **Login (`GOOGLE_CLIENT_ID`)** | Dedicated project, **External → In Production**, `openid email profile` only | Never add Docs/Drive/YouTube scopes to the login client, or every login shows an unverified-app warning. |
| **Team Drive/Docs (single Workspace org)** | Dedicated project, **Internal** | Zero Google verification, no CASA security assessment, no 100-user cap, no 7-day token expiry. |
| **Mixed Workspace orgs or personal Gmail (self-hosters)** | Dedicated project, **External → In Production** *(unverified or verified)* | Wait: never leave an External app in **Testing** (refresh tokens expire every 7 days). Full `drive` on a verified External app requires an annual CASA Tier 2 audit; unverified Production caps at 100 users and shows a consent warning (Workspace admins can mark it Trusted). |

1. **OAuth client.** Create a dedicated **Web application** client (`DESKTOP` clients cannot use https callbacks). Under *Authorized redirect URIs*, add `https://<host>/api/manage/plugin-secrets/google/callback` for each instance.
2. **APIs.** *APIs & Services → Library*: enable **Google Docs API** (and **Google Drive API** if `drive` or `drive-readonly` is enabled).
3. **Consent screen → Data access.** Add `openid`, `userinfo.email`, `https://www.googleapis.com/auth/documents`, and (if Drive is enabled) `https://www.googleapis.com/auth/drive` (or `drive.readonly`).
4. **Refresh tokens.** Tokens minted while an External app is in **Testing** still expire after 7 days even if you publish later — switch to **In Production** first, then connect.

## Testing without Google

`GOOGLE_CONNECTION_FAKE_BASE=http://127.0.0.1:<port>` points the authorize, token, revoke, userinfo and Docs endpoints at a local fake Google. It is honored only for a loopback http URL. `test/google-connection.test.ts` runs the whole flow against a fake fetch.

## Known limits

- **One Google account per person.** Connecting another account replaces (and revokes) the first.
- **Pane keys and `/proc`.** These work the same as WordPress: the pane key (never the token) is briefly on herdr's command line. Mount `/proc` with `hidepid=2` on multi-user servers.
- **Comments and suggestions** on Docs aren't reachable. Those use the Drive API, which this connection doesn't grant.
- **Inherited folder sharing:** Sessions cannot call `/permissions` or set sharing-policy fields, but moving (`mv`) or copying a file into a shared folder inherits that folder's sharing permissions.
