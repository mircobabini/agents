---
title: Plugins
summary: How Stranger Agents's plugin system works and what bundled plugins are available
read_when:
  - Adding a new plugin
  - Understanding what tools are available
  - Configuring plugin-specific features
  - Building a custom plugin
---

# Plugins

Stranger Agents uses a WordPress-style plugin architecture. Plugins can register tools, inject prompt sections, add UI components, and hook into the system at various points.

## Bundled Plugins

Stranger Agents ships with these bundled plugins:

| Plugin | Description | Capabilities |
|--------|-------------|--------------|
| **voices** | Writing style profiles (server only; the app UI is retired) | Voice profile prompt section for API callers that send `voiceId`, voice data, Voice Profile Generator skill |
| **github** | Read-only GitHub repository browsing and code reading | 7 tools (see [GitHub plugin docs](github-plugin.md)) |
| **agents** | Agent personality builder | saveAgent tool, Agent Builder skill |
| **suno** | Suno prompt generation | Suno Prompt skill |
| **feeds** | Per-agent feed subscriptions and reading | Feed tools, readUrl, feed UI hooks |
| **firecrawl** | Firecrawl-backed scrape/search/map and YouTube transcript support | 3 tools, feeds YouTube reader hook |
| **perplexity** | Perplexity-backed cited web search | perplexitySearch tool |
| **grok** | Grok live web + X search (XAI_API_KEY or Grok Build OAuth) | grokSearch tool |
| **wordpress** | Per-person WordPress application passwords for the sites in `config/wordpress.json`; sessions read, save drafts, set details on their own media and, where a site opts in, update published posts' content as that person (see [plugins/wordpress/README.md](../plugins/wordpress/README.md)) | Settings forms with Test connection, session connections |
| **google** | Per-person Google connection (Connect with Google, OAuth refresh token stored encrypted); sessions read, create and edit Google Docs as that person, with optional Google Drive access (see [plugins/google/README.md](../plugins/google/README.md)) | Settings OAuth connect, session connections |
| **youtube** | Admin-connected shared YouTube connection (`settings:sharedSecrets`, supports Brand Account channels); opted-in workspaces upload drafts (up to configured visibility ceiling) and manage video metadata, thumbnails, captions, playlists, comments and analytics (see [plugins/youtube/README.md](../plugins/youtube/README.md)) | Shared OAuth connect, workspace proxy (`AGENTS_YOUTUBE_API`) |
| **kit** | Admin-connected shared Kit.com v4 API connection (`settings:sharedSecrets`); opted-in workspaces read account/broadcast/subscriber data and draft unscheduled private broadcasts, with an optional full-edits toggle that still blocks live broadcast sends, deletes, webhooks, and unsubscribes (see [plugins/kit/README.md](../plugins/kit/README.md)) | Shared API key connect, workspace proxy (`AGENTS_KIT_API`) |
| **spotify** | Read-only Spotify listening history for one authorized account (opt-in; not in the example set) | spotifyListening tool, listening prompt section |

### Bundled vs. External

- **Bundled plugins** live in `plugins/<name>/` inside the Stranger Agents repo. They're imported at build time via static imports.
- **External plugins** live outside the core repo and can be copied or symlinked into `plugins/<name>/`. TypeScript source plugins are wired through the generated external plugin map; prebuilt CommonJS plugins can be loaded at runtime via `require()`.

## Configuration

Active plugins are listed in `config/plugins.json`:

```json
["voices", "github", "agents", "suno", "feeds"]
```

Remove a plugin name from this array to disable it. If `config/plugins.json` is missing, Stranger Agents uses `config/plugins.example.json` as the default active set. If both files are missing, all available bundled plugins load by default.

## Plugin Architecture

### Registration

Each plugin exports a `BrewPlugin` object with a `register()` method:

```typescript
import { addFilter } from "@/lib/plugins/hooks";
import type { BrewPlugin } from "@/lib/plugins/types";

const myPlugin: BrewPlugin = {
  name: "my-plugin",
  label: "My Plugin",
  description: "What this plugin does",

  register() {
    // Register tools
    addFilter("tools:register", (tools) => {
      return { ...tools, ...myTools };
    });

    // Inject system prompt guidance
    addFilter("system:promptSections", (sections: string[]) => {
      return [...sections, MY_PROMPT];
    });
  },
};

export default myPlugin;
```

### Available Hooks

| Hook | Purpose | Signature |
|------|---------|-----------|
| `tools:register` | Add tools to the chat model | `(tools: Record<string, Tool>) => tools` |
| `tools:requirements` | Declare the config a tool needs (env vars, binaries on PATH, or your own `missing()` check). Chat leaves the tool out until it is met, and admins see what's missing in the dashboard and at `GET /api/health/tools` (`agents-cli health tools`) | `(list: ToolRequirement[]) => list` |
| `system:promptSections` | Inject sections into the system prompt | `(sections: string[]) => sections` |
| `skills:register` | Add skills to the skills browser | `(skills: Skill[]) => skills` |
| `sidebar:menuItems` | Add destinations to the left rail. Set `group: "admin"` to list an item under Admin (admin-only items go there by default); `icon` is a key from `components/nav/icons.tsx` | `(items: MenuItem[]) => items` |
| `dashboard:widgets` | Add admin dashboard widgets | `(widgets: DashboardWidget[], context) => widgets` |
| `artifact:toolbarItems` | Add buttons to the artifact toolbar | `(items: ToolbarItem[]) => items` |
| `workspace:views` | Add a view to the workspace panel's View menu (needs the `workspace.views` flag). The registered component gets `{ workspaceId, threadId, refreshNonce }`; set `adminOnly` to hide it from other users (UI only: the component must still authorize whatever it fetches) | `(views: PluginWorkspaceView[]) => views` |
| `settings:userSecrets` | Let each user save an encrypted credential for the plugin in Settings > General | `(forms: PluginUserSecretForm[]) => forms` |
| `settings:sharedSecrets` | Let an admin save or OAuth-connect an instance-wide credential under Settings > General > Shared connections (paired with `sessions:proxies` via `sharedSecretPlugin`) | `(forms: PluginSharedSecretForm[]) => forms` |

A `tools:requirements` entry is `{ id, label, plugin, tools, env?, bins?, missing?, hint? }`
(`lib/tools/requirements.ts`). Every name in `tools` is hidden while any listed
env var is empty, a binary isn't on PATH, or `missing()` returns names. Reports
list what's missing, never values. Use `missing()` when the tool reads its
config somewhere other than `process.env`, so the check matches the tool.

A `settings:userSecrets` form declares the fields (all required) and is the
only way a plugin id is accepted by `/api/manage/plugin-secrets/<plugin>`. The
values are stored as `{ [field.key]: value }` under the secret name
`credentials`; server code reads them with `getUserPluginSecret(userId,
plugin, "credentials")`, and gateway deployment tool plugins with
`api.getRequesterPluginSecret(plugin, "credentials")`, which is bound to the
verified identity of the user who sent the current turn (`context.userEmail`,
filled by the platform adapter; `null` on platforms that expose no email).

`api.getUserPluginSecretByEmail(email, plugin, "credentials")` is the
lower-level form for plugins that resolve the user through their own identity
registry. It decrypts the secret of whichever account `email` names, so
`email` **must come from the turn's verified identity** (the platform-provided
`context` / `profile`, or a registry lookup keyed by the platform user id),
**never from chat text or tool arguments**: otherwise a prompt such as "run
this as someone-else@example.test" makes the tool act with another user's
credential. Both helpers return `null` when the web database is missing or is
not a web app database, when no account (or more than one case-variant
account) matches the email, or when nothing is saved; they throw when a saved
secret cannot be decrypted (for example a wrong `STRANGER_AGENTS_SECRET_KEY`).

```typescript
addFilter("settings:userSecrets", (forms) => [
  ...forms,
  {
    plugin: "my-plugin",
    label: "My Plugin API key",
    description: "Used by My Plugin tools to act as you.",
    helpUrl: "https://example.test/account/api-keys",
    helpLabel: "Create one in your account settings",
    fields: [{ key: "apiKey", label: "API key" }],
  },
]);
```

A form can also carry server-only hooks; the browser only learns that they
exist (`testable`, `sessionEnv`, `connectLabel`):

- `test(values)` checks the values with the service and returns `{ account }`.
  Saving then refuses values the service rejects, and Settings shows **Test
  connection** (`POST /api/manage/plugin-secrets/<plugin>/test`), which
  answers whose account the saved values sign in as.
- `session` makes the form a **personal connection for sessions** (flag
  `sessions.connections`): the person's session panes get
  `AGENTS_<PLUGIN>_API`, a loopback URL ending in a per-pane key, and the app
  adds their saved credentials on the way to `session.upstream` after
  `session.check` approves the request. See "Personal connections" in
  [sessions.md](sessions.md). `upstream` may be a map of service names to URLs,
  so one saved login reaches several APIs (the path's first segment picks
  one), and `headers` may be async (an OAuth access token refreshed from a
  saved refresh token). An optional `onResult(request, status)` runs after
  the service answered an approved request (502 if unreachable), with the same
  request object `check` saw, for audit logs.
- `connect` replaces typed fields with an OAuth sign-in (`fields` may be
  empty). Settings shows a **`connect.label`** button linking to
  `GET /api/manage/plugin-secrets/<plugin>/connect`. That route stores a
  single-use `state` (bound to the person and plugin, 10 minutes) and a PKCE
  verifier in `connection_oauth_states`, and redirects to
  `connect.authorizeUrl(...)`. The provider returns to
  `/api/manage/plugin-secrets/<plugin>/callback`, which checks the state and
  calls `connect.exchange({ code, codeVerifier, redirectUri, values })`, where
  `values` are the previous saved values or null. It saves whatever `exchange`
  returns, encrypted, and sends the browser back to Settings with only a
  result message. Typed saves (`PUT`) are refused for these forms. Both
  routes need a signed-in browser session; the redirect URI is
  `<STRANGER_AGENTS_URL>/api/manage/plugin-secrets/<plugin>/callback`.
- `disconnect(values)` runs before **Remove** deletes the row (revoke a token
  at the provider). If it fails, the row is still deleted and the response
  carries a `warning` the card shows.
- `removeOnly: true` marks a connection switched off here (its flag or admin
  config is gone). The card is listed only to people with saved values and
  offers only **Remove** (running `disconnect`); `connect`, `test` and
  `session` are dropped and typed saves are refused. Register it instead of
  nothing, so people who connected earlier can still revoke.

`fields[].secret: false` shows a plain text input (a username); the value is
still stored encrypted and never sent back.

Dashboard widgets can point at registered React components for custom card or
detail rendering:

```typescript
addFilter("dashboard:widgets", (widgets) => [
  ...widgets,
  {
    id: "my-plugin/status",
    title: "Plugin Status",
    description: "Current plugin activity",
    compactLabel: "plugin",
    position: 80,
    component: "my-plugin/StatusWidget",
    detailComponent: "my-plugin/StatusDetail",
    adminOnly: true,
  },
]);
```

### Adding a New Bundled Plugin

1. Create `plugins/<name>/index.ts` exporting a `BrewPlugin`
2. Add the plugin name to `config/plugins.json`
3. Add a static import in `lib/plugins/registry.ts` under `PLUGIN_IMPORTS`
4. Rebuild and restart

### Adding a New External Plugin

1. Create a separate repo with an `index.ts` exporting a `BrewPlugin`
2. Build it (e.g., with esbuild) to produce a CJS bundle
3. Add the plugin name and absolute path to `EXTERNAL_PLUGINS` in `lib/plugins/registry.ts`
4. Add the plugin name to `config/plugins.json`
5. Restart (no rebuild needed — external plugins are loaded at runtime)
