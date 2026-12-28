# YouTube (`plugins/youtube`)

Admin-connected shared YouTube channel connection (`Connect YouTube` under **Settings → General → Shared connections**), backed by a workspace-scoped proxy (`$AGENTS_YOUTUBE_API`) with server-enforced visibility ceilings and audit logging.

Unlike `plugins/google` (where every person connects their own Docs/Drive account), a YouTube channel — especially a **Brand Account** — is a shared company/creator resource. One administrator connects the channel once, then opts specific workspaces in under **Workspaces → Settings → Shared connections** (or `sessions.proxies: ["youtube"]`). Members see a read-only status line showing the connected channel and never need their own Google YouTube grant.

## Setup

### 1. Environment variables (`.env.local`)

```bash
YOUTUBE_CONNECTION_CLIENT_ID=<web-app-client-id>
YOUTUBE_CONNECTION_CLIENT_SECRET=<web-app-client-secret>
# Default: youtube,youtube-analytics
YOUTUBE_CONNECTION_ACCESS=youtube,youtube-analytics
# Optional: comma-separated UC… channel IDs verified at connect & in the proxy
YOUTUBE_CONNECTION_CHANNELS=UCxxxxxxxxxxxxxxxxxxxxxx
# Max upload/edit visibility allowed through the proxy: private (default), unlisted, or public
YOUTUBE_CONNECTION_MAX_VISIBILITY=private
```

Also ensure `"youtube"` is enabled in `config/plugins.json` and the `sessions.connections` feature flag is on.

### 2. Google Cloud (admin steps)

| Deployment scenario | Recommended OAuth Audience & Status | Notes |
|---|---|---|
| **Company Brand Account** (team workspaces) | **External → In Production** *(unverified OK)* | Brand Accounts fail with `403 org_internal` on Internal Workspace apps. Publish to Production *before* connecting (1 admin connect stays well under the 100-user cap; click through the unverified warning once). |
| **Personal Gmail channel** | **External → In Production** *(unverified OK)* | Same setup; omit `YOUTUBE_CONNECTION_CHANNELS` or set your channel ID. |
| **App login (`GOOGLE_CLIENT_ID`)** | Separate project (`openid email profile` only) | Never add YouTube or Drive scopes to your login OAuth client. |

In the dedicated YouTube Google Cloud project:

1. **APIs & Services → Library:** enable **YouTube Data API v3** (and **YouTube Analytics API** if using `youtube-analytics`).
2. **Google Auth Platform → Audience:** set to **External** and click **Publish app** (**In Production**) *before* connecting. **Never leave it in Testing mode:** Google expires refresh tokens after 7 days in Testing mode, and tokens minted while in Testing continue to expire at 7 days even after publishing later.
3. **Data Access → Scopes:** add `openid`, `userinfo.email`, `https://www.googleapis.com/auth/youtube.force-ssl`, and (if enabled) `https://www.googleapis.com/auth/yt-analytics.readonly`.
4. **Clients → Web application:** create a **Web application** client and add under **Authorized redirect URIs**:
   `https://<your-agents-host>/api/manage/shared-secrets/youtube/callback`
5. **Channel connection:** in Stranger Agents (**Settings → General → Shared connections → Connect YouTube**), sign in as an account with Brand Account Owner/Manager access (or the personal channel owner) and choose the target channel on Google's account picker. Delegated YouTube Studio roles alone often lack API OAuth access.

### 3. Enable on workspaces

In **Workspaces → Settings → Shared connections**, check **YouTube (`youtube`)** on the workspaces that should have access (e.g. a marketing or video workspace).

## Session proxy (`$AGENTS_YOUTUBE_API`)

Opted-in workspace sessions receive `AGENTS_YOUTUBE_API=<loopback-proxy-base>` with three services:

- **`data`** (`https://www.googleapis.com/youtube/v3`):
  - `GET`: read videos, channels, playlists, playlistItems, captions, commentThreads, comments, search, etc.
  - `PUT videos?part=snippet,status,localizations`: edit metadata or update visibility up to `YOUTUBE_CONNECTION_MAX_VISIBILITY` (verified against the connected channel).
  - `POST/PUT playlists` and `POST/PUT playlistItems`: manage playlists (visibility capped at `YOUTUBE_CONNECTION_MAX_VISIBILITY`).
  - `POST commentThreads?part=snippet`: post top-level comments on the connected channel's own videos.
  - `DELETE`: **blocked** (deletes stay in YouTube Studio).
- **`upload`** (`https://www.googleapis.com/upload/youtube/v3`):
  - **Resumable video upload:**
    1. `POST $AGENTS_YOUTUBE_API/upload/videos?part=snippet,status&uploadType=resumable` with JSON metadata containing an explicit `status.privacyStatus` (`private` | `unlisted` | `public`) at or below `YOUTUBE_CONNECTION_MAX_VISIBILITY`. *(Required: as of November 2, 2026, Google no longer forces unverified API uploads to `private` automatically.)*
    2. `PUT $AGENTS_YOUTUBE_API/upload/videos?uploadType=resumable&upload_id=<id>` to send the video bytes.
  - **Thumbnails:** `POST $AGENTS_YOUTUBE_API/upload/thumbnails/set?videoId=<id>&uploadType=media` (`image/jpeg` or `image/png`).
  - **Captions:** `POST/PUT $AGENTS_YOUTUBE_API/upload/captions?part=snippet&uploadType=multipart` (`multipart/related`).
- **`analytics`** (`https://youtubeanalytics.googleapis.com/v2`):
  - Read-only `GET reports?ids=channel==MINE&...`, `GET groups`, and `GET groupItems`.

All non-GET calls write an audit log line (`[youtube-audit]`) recording the Stranger Agents user email, thread ID, workspace ID, connected channel ID, method/path, and status.
