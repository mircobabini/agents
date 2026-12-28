# Kit Plugin

Admin-managed shared [Kit.com](https://kit.com) (v4 API) connection for opted-in session workspaces.

## How it works

1. Enable `"kit"` in `config/plugins.json` and ensure the `sessions.connections` feature flag is on.
2. Under **Settings → General → Shared connections → Kit**, an admin saves the Kit v4 API key (`KIT_API_KEY`). The key is stored encrypted with AES-256-GCM in `shared_plugin_secrets` and never enters session panes.
3. Under **Workspaces → Settings → Shared connections**, enable **Kit (`kit`)** on any isolated `runAs` workspace.
4. Interactive sessions in that workspace receive `$AGENTS_KIT_API`, pointing at the app's loopback connection proxy. The proxy injects `X-Kit-Api-Key` server-side after checking the request.

## Safety modes (Settings toggle)

- **Default (`allowFullEdits = false`):** Read-only endpoints (`GET` / `HEAD`) plus creating or updating **unscheduled, non-public** broadcast drafts (`POST /broadcasts`, `PUT /broadcasts/<id>` on drafts only; `send_at` is forced to `null` and `public` to `false`).
- **Allow full edits (`allowFullEdits = true`):** Also allows managing subscribers, subscriber tags (add and untag), tags (create/rename), sequence/form enrollments, and custom fields (create/update). *(Note: sequence/form enrollment or tagging can trigger automated Kit sequence/automation emails.)*
- **Always blocked:** Scheduling or sending live broadcasts (`send_at`), publishing broadcasts to the public creator feed (`public: true`), deleting broadcasts, deleting tags or custom fields, webhooks, bulk operations, and subscriber unsubscribes are always refused by the proxy regardless of the toggle. Query parameters on write requests are also blocked.
