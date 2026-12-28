/**
 * Plugin registry for Stranger Agents.
 *
 * Loads and registers plugins listed in config/plugins.json.
 * Each plugin's index.ts must default-export a StrangerAgentsPlugin.
 *
 * Import this module to ensure all plugins are registered.
 * Safe to import multiple times — plugins only register once.
 *
 * Adding a bundled plugin:
 * 1. Create plugins/<name>/index.ts exporting a StrangerAgentsPlugin
 * 2. Add a static import mapping in PLUGIN_IMPORTS below
 * 3. Add the plugin name to config/plugins.json
 *
 * Adding an external plugin (lives in its OWN repo, kept out of this one):
 *   Option A — TypeScript source, copied/symlinked into plugins/<name>
 *     (gitignored). scripts/sync-external-plugins.mjs discovers it and writes
 *     the import wiring into generated/ so Turbopack compiles it. Has UI? It
 *     just works (client + server). Add the name to config/plugins.json.
 *   Option B — prebuilt CJS bundle, symlinked into plugins/<name>.
 *     Loaded at runtime via require() (see fallback below).
 *     Server-side only. Add the name to config/plugins.json.
 */

import type { StrangerAgentsPlugin } from "./types";
import { addFilter } from "./hooks";
// Generated (gitignored) map of external plugins copied/symlinked into
// plugins/<name>. Written by scripts/sync-external-plugins.mjs on
// predev/prebuild/postinstall. Empty on installs with no external plugins.
import { EXTERNAL_PLUGIN_IMPORTS } from "@/generated/external-plugins.server";

// ─── Plugin imports ───
// Bundled plugins use static @/ imports (Turbopack resolves these).
// External plugins (symlinked repos) use runtime require() with absolute paths
// since Turbopack can't follow symlinks outside the project tree.
const PLUGIN_IMPORTS: Record<string, () => StrangerAgentsPlugin> = {
  voices: () => require("@/plugins/voices").default,
  github: () => require("@/plugins/github").default,
  agents: () => require("@/plugins/agents").default,
  suno: () => require("@/plugins/suno").default,
  music: () => require("@/plugins/music").default,
  feeds: () => require("@/plugins/feeds").default,
  firecrawl: () => require("@/plugins/firecrawl").default,
  perplexity: () => require("@/plugins/perplexity").default,
  grok: () => require("@/plugins/grok").default,
  spotify: () => require("@/plugins/spotify").default,
  trello: () => require("@/plugins/trello").default,
  video: () => require("@/plugins/video").default,
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- same lazy require as the entries above
  google: () => require("@/plugins/google").default,
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- same lazy require as the entries above
  youtube: () => require("@/plugins/youtube").default,
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- same lazy require as the entries above
  wordpress: () => require("@/plugins/wordpress").default,
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- same lazy require as the entries above
  kit: () => require("@/plugins/kit").default,
};

const registryGlobal = globalThis as typeof globalThis & {
  __agentsPluginRegistry?: { loadedPlugins: StrangerAgentsPlugin[]; initialized: boolean };
};
const registry = registryGlobal.__agentsPluginRegistry ??= { loadedPlugins: [], initialized: false };
const { loadedPlugins } = registry;

/** Load active plugins from config/plugins.json */
export function loadPlugins(): StrangerAgentsPlugin[] {
  if (registry.initialized) return loadedPlugins;

  // Only run on server
  if (typeof window !== "undefined") return loadedPlugins;
  registry.initialized = true;

  // Read active plugin list. config/plugins.json is operator-local (gitignored);
  // fall back to config/plugins.example.json for the default bundled set.
  let activeNames: string[];
  try {
    const { readFileSync, existsSync } = require("node:fs");
    const { join } = require("node:path");
    const localPath = join(process.cwd(), "config", "plugins.json");
    const examplePath = join(process.cwd(), "config", "plugins.example.json");
    const configPath = existsSync(localPath) ? localPath : examplePath;
    activeNames = JSON.parse(readFileSync(configPath, "utf-8"));
  } catch {
    // No config of any kind — load all available bundled plugins
    activeNames = Object.keys(PLUGIN_IMPORTS);
  }

  for (const name of activeNames) {
    // Try a statically-compiled plugin first: bundled (in this repo) or an
    // external plugin copied/symlinked into plugins/<name> and wired by the
    // generated map. Both are compiled into the Next build, so a plain call works.
    const loader = PLUGIN_IMPORTS[name] || EXTERNAL_PLUGIN_IMPORTS[name];
    if (loader) {
      try {
        const plugin = loader();
        if (plugin && typeof plugin.register === "function") {
          plugin.register(addFilter);
          loadedPlugins.push(plugin);
        }
      } catch (err) {
        console.warn(`[plugins] Failed to load plugin "${name}":`, err);
      }
      continue;
    }

    // Fallback — external plugin shipped as a prebuilt CJS bundle and symlinked
    // into plugins/<name>. Loaded at runtime via require(), which is why an
    // out-of-tree symlink is fine here (Turbopack never sees it).
    try {
      const { join } = require("node:path");
      const { existsSync } = require("node:fs");
      const { createRequire } = require("node:module");
      const pluginPath = join(process.cwd(), "plugins", name);
      if (!existsSync(pluginPath)) {
        console.warn(`[plugins] Unknown plugin: "${name}" — bundle it (PLUGIN_IMPORTS), copy/symlink TS source into plugins/${name} (then rerun sync-external-plugins), or symlink a prebuilt CJS bundle there`);
        continue;
      }
      // Create require from host project so peer deps (ai, zod) resolve from host node_modules
      const runtimeRequire = createRequire(join(process.cwd(), "package.json"));
      const mod = runtimeRequire(pluginPath);
      const plugin: StrangerAgentsPlugin = mod.default || mod;
      if (plugin && typeof plugin.register === "function") {
        plugin.register(addFilter);
        loadedPlugins.push(plugin);
      }
    } catch (err) {
      console.warn(`[plugins] Failed to load external plugin "${name}":`, err);
    }
  }

  if (loadedPlugins.length > 0) {
    console.log(`[plugins] Loaded: ${loadedPlugins.map((p) => p.name).join(", ")}`);
  }

  return loadedPlugins;
}

/** Get all loaded plugins */
export function getPlugins(): StrangerAgentsPlugin[] {
  return loadedPlugins;
}

// Auto-initialize on import
loadPlugins();

// Postflight: catch the common "I added `feeds: enabled` to an identity.md
// but forgot to enable the feeds plugin" misconfiguration. Safe to query
// because the agents table is created in lib/db.ts schema init; if it's
// missing or empty, we silently skip.
try {
  if (typeof window === "undefined" && !loadedPlugins.some((p) => p.name === "feeds")) {
    const { getDb } = require("@/lib/db");
    const row = getDb()
      .prepare("SELECT COUNT(*) AS n FROM agents WHERE feeds_enabled = 1 AND active = 1")
      .get() as { n: number } | undefined;
    if (row && row.n > 0) {
      console.warn(
        `[plugins] ${row.n} agent(s) have feeds: enabled but the "feeds" plugin is not loaded — feeds routes and tooling will 404. Add "feeds" to config/plugins.json (or remove the frontmatter line).`,
      );
    }
  }
} catch {
  /* schema not yet initialized or DB unavailable — skip silently */
}
