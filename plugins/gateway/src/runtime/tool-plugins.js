import { readdir } from "fs/promises";
import { existsSync } from "fs";
import path from "path";
import { pathToFileURL } from "url";

// Per-deployment plugin tools.
//
// deployment.yaml:
//   tools:
//     plugin_dirs:
//       - tools            # relative to the deployment config dir
//       - /abs/path/extra  # or absolute
//
// Each .js/.mjs file in a plugin dir must default-export a factory:
//
//   export default function buildPluginTools(api) {
//     const { tool, z, execFileAsync } = api;
//     return { my_tool: tool({ description, inputSchema, execute }) };
//   }
//
// Factories receive everything they need via `api` (the AI SDK `tool` helper,
// `zod`, the better-sqlite3 Database class, execFileAsync, plus per-turn
// context/profile/deployment/acl), so plugin files import nothing from the
// gateway and can live outside the repo. `getRequesterPluginSecret(plugin,
// name)` reads a secret the turn's verified user saved in the web app's
// Settings > General (see user-plugin-secrets.js), for tools that must act with
// the user's own credential. `getUserPluginSecretByEmail(email, plugin, name)`
// is the lower-level form: `email` must come from verified identity, never
// from chat text or tool arguments.
//
// Module loading happens once at boot (loadToolPlugins, async); factories run
// per turn (buildPluginTools, sync) so tools can close over turn context.
// Plugin tools still go through the ACL allow/deny filter like built-ins —
// shipping a plugin does nothing until a permission level allow-lists it.

export async function loadToolPlugins(deployment) {
  const dirs = (deployment.tools?.plugin_dirs || []).filter(Boolean);
  if (!dirs.length) return [];

  const configDir = deployment.__meta?.configPath
    ? path.dirname(deployment.__meta.configPath)
    : process.cwd();

  const factories = [];
  for (const dirEntry of dirs) {
    const dir = path.isAbsolute(dirEntry) ? dirEntry : path.resolve(configDir, dirEntry);
    if (!existsSync(dir)) {
      throw new Error(`Tool plugin dir not found: ${dir}`);
    }
    const files = (await readdir(dir)).filter((file) => /\.(mjs|js)$/.test(file)).sort();
    for (const file of files) {
      const filePath = path.join(dir, file);
      const mod = await import(pathToFileURL(filePath).href);
      if (typeof mod.default !== "function") {
        throw new Error(`Tool plugin ${filePath} must default-export a factory function`);
      }
      factories.push({
        name: file.replace(/\.(mjs|js)$/, ""),
        path: filePath,
        factory: mod.default,
        messengers: typeof mod.messengers === "function" ? mod.messengers : null,
      });
    }
  }
  return factories;
}

/**
 * Optional plugin export `messengers({ deployment })` → `{ "slack:<workspace>":
 * client }`: Slack-shaped clients (chat.postMessage, optionally
 * users.lookupByEmail / conversations.open / conversations.list) for
 * workspaces this process doesn't serve, so scheduled messages can reach them.
 * Registered as fallbacks; a live platform client for the same key wins.
 */
export async function registerPluginMessengers(deployment, register) {
  const registered = [];
  for (const plugin of deployment.__toolPlugins || []) {
    if (!plugin.messengers) continue;
    let built;
    try {
      built = (await plugin.messengers({ deployment })) || {};
    } catch (error) {
      console.error(`[tool-plugins] ${plugin.name} messengers failed: ${error.message}`);
      continue;
    }
    for (const [key, client] of Object.entries(built)) {
      const [platform, workspace] = key.split(":");
      if (!platform || !workspace || typeof client?.chat?.postMessage !== "function") continue;
      register(platform, workspace, client);
      registered.push(key);
    }
  }
  return registered;
}

export function buildPluginTools({ factories, api }) {
  const tools = {};
  for (const plugin of factories || []) {
    let built;
    try {
      built = plugin.factory(api) || {};
    } catch (error) {
      // One broken plugin shouldn't kill the turn — built-ins and the other
      // plugins still work. Boot-time errors (bad export, missing dir) DO
      // throw in loadToolPlugins so they're caught by check-config/startup.
      console.error(`[tool-plugins] ${plugin.name} factory failed: ${error.message}`);
      continue;
    }
    for (const [name, definition] of Object.entries(built)) {
      if (tools[name]) {
        console.error(`[tool-plugins] duplicate tool "${name}" from ${plugin.name} — keeping the first definition`);
        continue;
      }
      tools[name] = definition;
    }
  }
  return tools;
}

export function mergePluginTools(coreTools, pluginTools, { allowOverrides = false } = {}) {
  const merged = { ...coreTools };
  for (const [name, definition] of Object.entries(pluginTools || {})) {
    if (allowOverrides || !merged[name]) merged[name] = definition;
  }
  return merged;
}
