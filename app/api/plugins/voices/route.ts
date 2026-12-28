/**
 * Voices plugin API.
 *
 * GET    /api/plugins/voices — list available voice profiles
 * POST   /api/plugins/voices — create/update a custom voice
 * DELETE /api/plugins/voices?id=<id> — delete a custom voice
 */

import "@/lib/plugins/registry";
import { getVoices, saveVoice, deleteVoice, clearVoiceCache } from "@/plugins/voices/voices";
import { getApiSession } from "@/lib/api-auth";

/** Mutations stay auth-gated even though GET is public. */
async function requireAdmin(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  if (session.role !== "admin") return Response.json({ error: "Admin required" }, { status: 403 });
  return null;
}

/**
 * Voice ids become filenames — one shared rule for POST and DELETE so the
 * traversal guard can't drift from the create path.
 */
function sanitizeVoiceId(rawId: string | null): string | null {
  if (!rawId) return null;
  const cleanId = rawId.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return cleanId === rawId ? cleanId : null;
}

export async function GET(request: Request) {
  if (!(await getApiSession(request))) return Response.json({ error: "Not authenticated" }, { status: 401 });
  clearVoiceCache(); // Always fresh read
  const voices = getVoices().map((v) => ({
    id: v.id,
    name: v.name,
    source: v.source,
  }));
  return Response.json({ voices });
}

export async function POST(request: Request) {
  const denied = await requireAdmin(request);
  if (denied) return denied;

  const body = await request.json();
  const { id, content } = body as { id?: string; content?: string };

  if (!id || !content) {
    return Response.json({ error: "id and content are required" }, { status: 400 });
  }

  const cleanId = sanitizeVoiceId(id);
  if (!cleanId) {
    return Response.json({ error: "Invalid voice id" }, { status: 400 });
  }

  const voice = saveVoice(cleanId, content);
  return Response.json({ voice: { id: voice.id, name: voice.name, source: voice.source } }, { status: 201 });
}

export async function DELETE(request: Request) {
  const denied = await requireAdmin(request);
  if (denied) return denied;

  const url = new URL(request.url);
  const id = url.searchParams.get("id");

  // deleteVoice() joins the id into a filesystem path — same charset rule as
  // POST, so traversal ("..%2F..") can't point the unlink outside the dir.
  const cleanId = sanitizeVoiceId(id);
  if (!cleanId) {
    return Response.json({ error: "Invalid voice id" }, { status: 400 });
  }

  const deleted = deleteVoice(cleanId);
  if (!deleted) {
    return Response.json({ error: "Voice not found or is a bundled default (cannot delete)" }, { status: 404 });
  }

  return Response.json({ ok: true });
}
