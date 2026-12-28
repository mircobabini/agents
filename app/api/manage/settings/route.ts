/**
 * User Settings API.
 *
 * GET  /api/manage/settings — get current user's settings
 * PATCH /api/manage/settings — update settings
 */

import { getApiSession } from "@/lib/api-auth";
import { getDb } from "@/lib/db";

type UserSettings = {
  email: string;
  name: string;
  role: string;
  toolProfile: string;
  defaultModel: string | null;
  voiceProfile: string | null;
  verificationPass: boolean;
  messageFormat: string;
};

function getUserSettings(email: string): UserSettings | null {
  const row = getDb()
    .prepare("SELECT email, name, role, tool_profile, default_model, voice_profile, verification_pass, message_format FROM users WHERE email = ?")
    .get(email) as { email: string; name: string; role: string; tool_profile: string; default_model: string | null; voice_profile: string | null; verification_pass: number | null; message_format: string | null } | undefined;
  if (!row) return null;
  return {
    email: row.email, name: row.name, role: row.role, toolProfile: row.tool_profile,
    defaultModel: row.default_model, voiceProfile: row.voice_profile,
    verificationPass: !!row.verification_pass, messageFormat: row.message_format || "markdown",
  };
}

export async function GET(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });

  const url = new URL(request.url);
  const targetEmail = url.searchParams.get("email");
  if (targetEmail && targetEmail !== session.email && session.role !== "admin") {
    return Response.json({ error: "Admin required to view other users" }, { status: 403 });
  }

  const settings = getUserSettings(targetEmail || session.email);
  if (!settings) return Response.json({ error: "User not found" }, { status: 404 });
  return Response.json(settings);
}

export async function PATCH(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });

  const url = new URL(request.url);
  const targetEmail = url.searchParams.get("email");
  if (targetEmail && targetEmail !== session.email && session.role !== "admin") {
    return Response.json({ error: "Admin required" }, { status: 403 });
  }

  const email = targetEmail || session.email;
  const body = (await request.json()) as {
    name?: string; defaultModel?: string; voiceProfile?: string | null;
    toolProfile?: string; role?: string;
    verificationPass?: boolean; messageFormat?: string;
  };

  const sets: string[] = [];
  const vals: unknown[] = [];

  if (body.name !== undefined) { sets.push("name = ?"); vals.push(body.name); }
  if (body.defaultModel !== undefined) { sets.push("default_model = ?"); vals.push(body.defaultModel); }
  if (body.voiceProfile !== undefined) { sets.push("voice_profile = ?"); vals.push(body.voiceProfile); }
  if (body.verificationPass !== undefined) { sets.push("verification_pass = ?"); vals.push(body.verificationPass ? 1 : 0); }
  if (body.messageFormat !== undefined) {
    if (!["markdown", "html", "auto"].includes(body.messageFormat)) {
      return Response.json({ error: "Invalid messageFormat" }, { status: 400 });
    }
    sets.push("message_format = ?"); vals.push(body.messageFormat);
  }
  if (session.role === "admin") {
    if (body.toolProfile !== undefined) { sets.push("tool_profile = ?"); vals.push(body.toolProfile); }
    if (body.role !== undefined) { sets.push("role = ?"); vals.push(body.role); }
  }

  if (sets.length === 0) return Response.json({ error: "No fields provided" }, { status: 400 });

  vals.push(email);
  getDb().prepare(`UPDATE users SET ${sets.join(", ")} WHERE email = ?`).run(...vals);
  return Response.json(getUserSettings(email));
}
