/**
 * Plugins management API.
 *
 * GET  /api/plugins — list all available plugins with enabled state
 * PATCH /api/plugins — toggle a plugin's enabled state
 */

import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import "@/lib/plugins/registry";
import { getPlugins } from "@/lib/plugins/registry";
import { getSessionFromCookie } from "@/lib/auth";
import { getApiSession } from "@/lib/api-auth";
import { requireAdminResponse } from "@/lib/admin";

const PLUGINS_DIR = join(process.cwd(), "plugins");
const CONFIG_PATH = join(process.cwd(), "config", "plugins.json");

function getActiveList(): string[] {
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
  } catch {
    return [];
  }
}

function saveActiveList(names: string[]): void {
  writeFileSync(CONFIG_PATH, JSON.stringify(names, null, 2) + "\n", "utf-8");
}

/** Discover all plugin directories (whether active or not) */
function getAllPluginDirs(): string[] {
  try {
    return readdirSync(PLUGINS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() || d.isSymbolicLink())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

/** Read a plugin's metadata from its index.ts (name, label, description) */
function getPluginMeta(dirName: string): { name: string; label: string; description?: string } {
  // Check loaded plugins first
  const loaded = getPlugins().find((p) => p.name === dirName);
  if (loaded) {
    return { name: loaded.name, label: loaded.label, description: loaded.description };
  }

  // For unloaded plugins, try to read the file for metadata
  const indexPath = join(PLUGINS_DIR, dirName, "index.ts");
  if (!existsSync(indexPath)) {
    return { name: dirName, label: dirName.charAt(0).toUpperCase() + dirName.slice(1) };
  }

  try {
    const content = readFileSync(indexPath, "utf-8");
    const labelMatch = content.match(/label:\s*["']([^"']+)["']/);
    const descMatch = content.match(/description:\s*["']([^"']+)["']/);
    return {
      name: dirName,
      label: labelMatch?.[1] || dirName.charAt(0).toUpperCase() + dirName.slice(1),
      description: descMatch?.[1],
    };
  } catch {
    return { name: dirName, label: dirName.charAt(0).toUpperCase() + dirName.slice(1) };
  }
}

export async function GET(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const activeList = getActiveList();
  const allDirs = getAllPluginDirs();

  const plugins = allDirs.map((dir) => {
    const meta = getPluginMeta(dir);
    return {
      ...meta,
      enabled: activeList.includes(dir),
    };
  });

  return Response.json({ plugins });
}

export async function PATCH(request: Request) {
  // Only admins can toggle plugins
  const session = await getSessionFromCookie();
  const denied = requireAdminResponse(session);
  if (denied) return denied;

  const body = await request.json();
  const { name, enabled } = body as { name: string; enabled: boolean };

  if (!name) {
    return Response.json({ error: "Plugin name required" }, { status: 400 });
  }

  // Verify the plugin directory exists
  const allDirs = getAllPluginDirs();
  if (!allDirs.includes(name)) {
    return Response.json({ error: "Plugin not found" }, { status: 404 });
  }

  const activeList = getActiveList();

  if (enabled && !activeList.includes(name)) {
    activeList.push(name);
  } else if (!enabled) {
    const idx = activeList.indexOf(name);
    if (idx >= 0) activeList.splice(idx, 1);
  }

  saveActiveList(activeList);

  return Response.json({ ok: true, plugins: activeList, note: "Reload required for changes to take effect." });
}
