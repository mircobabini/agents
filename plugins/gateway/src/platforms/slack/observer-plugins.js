import { readdir } from "fs/promises";
import { existsSync } from "fs";
import path from "path";
import { pathToFileURL } from "url";

// Per-deployment Slack observers.
//
// deployment.yaml:
//   platforms:
//     slack:
//       observer_dirs:
//         - observers        # relative to the deployment config dir
//         - /abs/path/extra  # or absolute
//
// Each .js/.mjs file in an observer dir must default-export a factory:
//
//   export default function buildObserver({ deployment, workspace, logger, gateway }) {
//     return {
//       name: 'my-observer',
//       onMessage: async ({ event, client, channelName }) => boolean,
//       onReaction: async ({ event, client, channelName }) => boolean,
//     };
//   }
//
// Observers run against every non-DM message BEFORE the mention gate, and
// against every reaction before the skills reaction handler — a truthy
// return marks the event handled and stops further processing. Factories
// run once per workspace client at start(); returning an empty object
// opts the observer out of that workspace. The `gateway` api exposes the
// runtime hooks deployment code may need (profile resolution, skill
// runner), so observer files import nothing from the gateway and can live
// outside the repo — same contract philosophy as tool-plugins.js.
//
// Module loading happens once at boot (loadSlackObserverPlugins, async);
// a bad observer fails the boot loudly instead of silently dropping
// event handling.

export async function loadSlackObserverPlugins(deployment) {
  const dirs = (deployment.platforms?.slack?.observer_dirs || []).filter(Boolean);
  if (!dirs.length) return [];

  const configDir = deployment.__meta?.configPath
    ? path.dirname(deployment.__meta.configPath)
    : process.cwd();

  const factories = [];
  for (const dirEntry of dirs) {
    const dir = path.isAbsolute(dirEntry) ? dirEntry : path.resolve(configDir, dirEntry);
    if (!existsSync(dir)) {
      throw new Error(`Slack observer dir not found: ${dir}`);
    }
    const files = (await readdir(dir)).filter((file) => /\.(mjs|js)$/.test(file)).sort();
    for (const file of files) {
      const filePath = path.join(dir, file);
      const mod = await import(pathToFileURL(filePath).href);
      if (typeof mod.default !== "function") {
        throw new Error(`Slack observer ${filePath} must default-export a factory function`);
      }
      factories.push({
        name: file.replace(/\.(mjs|js)$/, ""),
        path: filePath,
        factory: mod.default,
      });
    }
  }
  return factories;
}

export function buildSlackObservers({ factories, api }) {
  const observers = [];
  for (const plugin of factories || []) {
    let built;
    try {
      built = plugin.factory(api) || {};
    } catch (error) {
      // One broken observer shouldn't kill the workspace client — messages
      // and the other observers still work. Boot-time errors (bad export,
      // missing dir) DO throw in loadSlackObserverPlugins.
      console.error(`[slack-observers] ${plugin.name} factory failed: ${error.message}`);
      continue;
    }
    if (typeof built.onMessage !== "function" && typeof built.onReaction !== "function") continue;
    observers.push({ name: built.name || plugin.name, ...built });
  }
  return observers;
}
