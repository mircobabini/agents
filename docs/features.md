# Feature flags

Beta, experimental, and deprecated features ship to `dev` and `main` behind install-wide
flags. An install that never turns them on doesn't show them in the UI, and
their scheduled jobs and agent tools don't run. Admins manage flags in
**Settings → Features**. Changes apply immediately, with no restart.

Plugins are still the coarse switch (`config/plugins.json`, restart required).
Flags work inside a plugin or in core.

## Stages

| Stage | Default | Use it for |
|---|---|---|
| `stable` | on | Finished features that admins may still want to switch off, and parents of sub-features. |
| `beta` | off | Works, but its behavior or UI is still changing. |
| `experimental` | off | New, rough, or likely to change shape or disappear. |
| `deprecated` | off | Scheduled for removal; kept off by default while installs transition off it. |

## How a flag resolves

First match wins:

1. An admin's choice in Settings → Features (stored in the `feature_flags` table).
2. `STRANGER_AGENTS_FEATURES` in the environment, e.g.
   `STRANGER_AGENTS_FEATURES=feeds.weekly_digest,-chat.verification`. This is
   useful for headless installs and CI.
3. The declared default. A feature that is off by default is still on when the
   install was already using it the first time the flag appeared. This
   grandfathering covers enabled scheduled jobs of a flagged job type, plus a
   feature's own `inUse()` check. Adding a flag never silently switches off
   something an install relies on.

A sub-feature (`parent` set) is only on while its parent is on.

## Declaring a flag

Core features live in `CORE_FEATURES` in `lib/features.ts`. Plugins add theirs
in `register()`:

```ts
addFilter("features:list", (features: FeatureDef[]) => [
  ...features,
  { id: "widgets", label: "Widgets", stage: "stable" },
  {
    id: "widgets.sprockets",
    parent: "widgets",
    label: "Sprockets",
    description: "One sentence an admin can act on.",
    stage: "experimental",
  },
]);
```

Use dotted ids. Settings groups features by the first segment.

## Gating

Unknown ids read as off, so a flag on a plugin that isn't loaded hides
everything tied to it.

| Where | How |
|---|---|
| Sidebar menu items, plugin views, dashboard widgets | Add `feature: "<id>"` to the item. The client filters it out. |
| Scheduler job types | Add `feature: "<id>"` to the job type. Runs are recorded as `skipped_disabled` while the flag is off. |
| Agent tools | In your `tools:register` filter: `if (!isFeatureEnabled("<id>")) return tools;` |
| API routes and server logic | `isFeatureEnabled("<id>")` from `lib/features.ts`. Return 404 from routes that belong to a flagged feature. |
| Other client UI | `const { isEnabled } = useFeatures()` from `lib/features-client.ts`. |

Gate on the server as well as in the UI. Hiding a menu item doesn't stop a job
or a tool from running.
