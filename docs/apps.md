# Apps Hub (`config/apps.json`)

The **Apps** rail item lets operators register standalone local or remote web apps so they open from the Stranger Agents sidebar — either inline in an iframe or in a new tab — without coupling them into the Next.js build.

## Origin isolation (why same-origin `/apps/*` is rejected)

Stranger Agents keeps its session cookie (`fg-session`) host-only on the main origin, and its CSRF and WebSocket (`/api/pty`) checks trust same-origin requests. If a registered app were reverse-proxied under the main origin (e.g. `https://agents.example.com/apps/slate`), any XSS bug in that app would have full access to `/api/*` and the admin terminal.

Every entry in `config/apps.json` **must** use its own origin:

- **Tailscale HTTPS origin (private / fast setup):** run the app on loopback and expose it via `tailscale serve --bg --https=<port> http://127.0.0.1:<port>`. Set `url` to `https://<host>.<tailnet>.ts.net:<port>`.
- **Per-app public subdomain (best for public / multi-user instances):** give each app its own hostname (e.g. `https://slate.example.com`, `https://haystack.example.com`) behind Cloudflare Tunnel + Access so neither Stranger Agents nor sibling apps share an origin.

Entries whose `url` shares an origin with `appConfig.url` or the current request host are rejected at load time.

## Setup

Copy `config/apps.example.json` to `config/apps.json` (gitignored). Edits apply live on the next request without restarting Stranger Agents.

| Field | Required | Notes |
| --- | --- | --- |
| `id` | yes | Lowercase slug (`/^[a-z0-9][a-z0-9_-]{0,31}$/`), unique. Deep-links as `#apps/<id>`. |
| `name` | yes | Display name on cards, iframe header, and pinned rail shortcut. |
| `url` | yes | `http://` or `https://` URL on a separate origin from Stranger Agents. |
| `description` | no | Short summary shown on the directory card. |
| `healthUrl` | no | Server-side probe URL for online/offline dots. Restricted to loopback or the app's own origin; never sent to the browser. |
| `icon` | no | Icon key from `components/nav/icons.tsx` (e.g. `film`, `eye`, `server`, `apps`). |
| `category` | no | Filter chip label in the directory (defaults to `App`). |
| `allowedRoles` | no | Defaults to `["admin"]`. Admins always see every valid app. |
| `embed` | no | Defaults to `true` (inline iframe + pop-out link). Set `false` for apps that disallow framing. |
| `pinnedToRail` | no | Defaults to `false`. Set `true` to add a direct shortcut in the left rail below **Apps**. |

If `config/apps.json` is absent or empty (or has no entries allowed for the signed-in user), the **Apps** rail item stays hidden.

## Allowing inline embedding

Embedded apps that send `X-Frame-Options: DENY` or `frame-ancestors 'none'` won't render inside the center pane. Opt in specifically to your Stranger Agents origin(s):

- **Slate:** set `SLATE_FRAME_ANCESTORS="https://agents.example.com"` in `slate.service` (omits `X-Frame-Options` and replaces `frame-ancestors 'none'` with the validated origin list).
