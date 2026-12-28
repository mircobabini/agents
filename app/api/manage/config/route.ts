/**
 * Configuration Management API (admin only).
 *
 * GET  /api/manage/config — read current configuration
 * PATCH /api/manage/config — update config files (models, branding, plugins)
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { getApiSession } from "@/lib/api-auth";
import { getBranding } from "@/config/branding.server";
import { getAvailableModels } from "@/lib/models";

const CONFIG_DIR = join(process.cwd(), "config");

function readJsonFile(filename: string): unknown {
  const path = join(CONFIG_DIR, filename);
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, "utf-8")); } catch { return null; }
}

function writeJsonFile(filename: string, data: unknown): void {
  writeFileSync(join(CONFIG_DIR, filename), JSON.stringify(data, null, 2) + "\n", "utf-8");
}

export async function GET(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  if (session.role !== "admin") return Response.json({ error: "Admin required" }, { status: 403 });

  return Response.json({
    models: readJsonFile("models.json") || getAvailableModels(),
    branding: getBranding(),
    plugins: readJsonFile("plugins.json"),
    appName: process.env.APP_NAME || "Stranger Agents",
    authMode: process.env.AUTH_MODE || "email-only",
    hasAnthropicKey: !!process.env.ANTHROPIC_API_KEY,
    hasOpenaiKey: !!process.env.OPENAI_API_KEY,
    hasGoogleKey: !!process.env.GOOGLE_AI_API_KEY,
    hasOpenRouterKey: !!process.env.OPENAI_COMPATIBLE_API_KEY,
    hasAutohub: !!process.env.AUTOHUB_BASE_URL,
  });
}

export async function PATCH(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  if (session.role !== "admin") return Response.json({ error: "Admin required" }, { status: 403 });

  const body = (await request.json()) as { models?: unknown; branding?: unknown; plugins?: unknown };
  const updated: string[] = [];

  if (body.models !== undefined) { writeJsonFile("models.json", body.models); updated.push("models"); }
  if (body.branding !== undefined) { writeJsonFile("branding.json", body.branding); updated.push("branding"); }
  if (body.plugins !== undefined) { writeJsonFile("plugins.json", body.plugins); updated.push("plugins"); }

  if (updated.length === 0) return Response.json({ error: "No config fields provided" }, { status: 400 });
  return Response.json({ ok: true, updated, note: "Some changes may require a server restart" });
}
