---
title: Inbox API
summary: Read and mark a user's chat inbox from an external client (a phone app's server, a companion service) with a scoped API key
read_when:
  - Building a non-web client for the inbox
  - Opening a live harness session from outside the web app
  - Creating an API key limited to the inbox
---

# Inbox API

The web inbox runs on three routes that an external client can use too: a list, a live stream, and marks (seen, unread, archive). Each call acts as the user who owns the API key and only ever sees that user's own chats.

## Keys and scopes

Create a key while signed in as the user (any member can mint these scopes):

```js
fetch('/api/auth/api-keys', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ name: 'Phone', scopes: ['inbox:read', 'inbox:write'] }),
}).then((r) => r.json()).then((d) => console.log(d.key));
```

| Scope | Allows |
|---|---|
| `inbox:read` | `GET /api/inbox`, `GET /api/inbox/stream` |
| `inbox:write` | `POST /api/inbox/marks` |

A key with these scopes works on those routes and nothing else (see [api-and-cli.md](./api-and-cli.md)). Give a client that only shows the inbox `inbox:read` alone. Unscoped keys and browser sessions keep working on all three routes, as before.

Send the key as `Authorization: Bearer fg_…`. A missing, unknown, or out-of-scope key gets `401`.

## List: `GET /api/inbox`

Returns `{ "items": [InboxRow, …] }`, newest activity first, including archived chats (filter on `archived`).

## Stream: `GET /api/inbox/stream`

Server-sent events. On connect: `event: snapshot` with `{ items }` (every row). After that: `event: rows` with `{ items }` holding only rows that changed (turn started or finished, new reply, a mark from any device, session status). A `: ping` comment goes out every 25 seconds. Revoking (deleting) the API key closes its open streams at the next update or heartbeat. Reconnect on drop; the next snapshot replaces your state, so there is no cursor. Clients that can't set headers on an EventSource should connect from their own server, or use a fetch-based SSE reader.

## Marks: `POST /api/inbox/marks`

Body: `{ "threadId": "…", "action": "seen" | "unread" | "archive" | "unarchive" }`. Returns `{ "ok": true }`. Only the chat's owner has marks (`403` otherwise, `404` for an unknown chat, `400` for a bad body). A mark is pushed to every open stream for that user.

Archive hides a chat until the agent replies again; unread is forced until the next `seen`.

## Row shape

```jsonc
{
  "id": "thread id",
  "title": "Chat title",           // may be null for a brand-new chat
  "preview": "one-line preview",    // the live status line while working ("Waiting on 1 shell" when only shells run), the question while blocked
  "lastRole": "assistant",          // "user" | "assistant" | null
  "lastReplyAt": "2026-01-01 10:00:00.000", // SQLite UTC stamp of the agent's last reply
  "updatedAt": "2026-01-01 10:00:00",       // last change to the chat
  "activityAt": 1767261600000,      // ms, last mid-turn output, else null
  "unread": true,                   // false while working (a manual unread mark too); shows again once the chat stops
  "archived": false,
  "working": false,                 // a turn or harness is running, or the session's background shells are; false while blocked
  "running": false,                 // a turn or the harness itself is running (working minus shells-only)
  "shells": 0,                      // background shells still running in the session's pane (0 for regular chats)
  "blocked": false,                 // a harness is waiting on the user
  "workingSince": null,             // ms, when the running web turn started
  "model": "model id",              // null for Auto with no reply yet
  "harness": "claude",              // null for regular chats
  "sessionModel": "Model label",
  "sessionOpen": true,              // the harness session is still running
  "continuedIn": null,              // chat this session moved to after /clear or /new
  "workspaceId": "ws id",           // null outside a workspace
  "workspaceName": "Workspace",
  "session": {                      // null for regular chats
    "status": "working",            // starting | working | blocked | idle | unknown | ended
    "nativeSessionId": "…",         // the harness's own session id, when known
    "herdrServer": "default",       // herdr server the pane runs on
    "paneId": "w1:p3",              // null once ended or while starting
    "terminalId": "…"               // herdr terminal id, stable across pane moves
  }
}
```

Timestamps without a zone are UTC. A Claude Code session whose turn finished with background shells still running (tests, deploys) reads `working: true`, `running: false`, and `shells` above 0 while `session.status` stays `idle`; show it as working in a list, but don't offer to interrupt it. `blocked` wins over `working`: a blocked chat reports `working: false` even with shells running. `session.status` is the session watcher's latest reading, else the last status it saved; `unknown` means it hasn't seen the pane yet. A pane that disappeared keeps its last status until the watcher closes the session (after about two missed polls), then reads `ended` with `paneId: null`. `session.herdrServer`, `terminalId` (stable, since pane ids are reused), and `paneId` identify the pane.

This API only lists and marks chats; it grants no access to the pane. Attaching to a session goes through whatever already talks to herdr for that user (with its own auth), not through these routes. To send prompts or keys through the app instead, use the session routes in [sessions.md](./sessions.md).
