# Trello Plugin

Adds per-user Trello tools to Stranger Agents. Users store their own Trello API key and token in Settings, and all tool calls run against that user's credentials. There is no shared credential fallback.

With `sessions.connections` on, the same saved credentials also reach the person's own harness sessions through the connection proxy as `AGENTS_TRELLO_API`, limited to reading boards, lists and cards, adding to cards, ticking or unticking checklist items, and setting custom field values on cards (no deletes). See `docs/sessions.md`.

## Setup

Enable the plugin with `trello` in `config/plugins.json` or use the default `config/plugins.example.json`. Users can create a Trello key/token at <https://trello.com/power-ups/admin>, then add it in Settings -> General -> Trello credentials.

Set `STRANGER_AGENTS_SECRET_KEY` on the server so credentials can be encrypted at rest. It may be a base64-encoded 32-byte key; otherwise the raw string is SHA-256-derived. Optionally set `TRELLO_DEFAULT_BOARD_ID` so tools can omit `boardId`.

## Tools

- `getTrelloBoard`
- `findTrelloCard`
- `getTrelloCard`
- `createTrelloCard`
- `addTrelloComment`
- `moveTrelloCard`
- `attachToTrelloCard`
