/**
 * PUT /api/threads/[id]/private { private: boolean } — mark a chat private (readable only by
 * its owner and admins) or open it to team readers under `chat.team_read`. Either is an explicit
 * choice that sticks, replacing the default (admins' chats start private). The owner or an admin
 * may set it; the next read by anyone else is checked against it (lib/chat-read-access.ts).
 */
import { updateThread } from "@/lib/db";
import { requireThreadAccess } from "@/lib/thread-auth";
import { privateState } from "@/lib/chat-read-access";

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const auth = await requireThreadAccess(id, false, request);
  if (!auth.ok) return auth.response;
  if (!auth.isOwner && !auth.isAdmin) return Response.json({ error: "Only the chat's owner or an admin can change this" }, { status: 403 });
  const body = await request.json().catch(() => null) as { private?: unknown } | null;
  if (typeof body?.private !== "boolean") return Response.json({ error: "private must be true or false" }, { status: 400 });
  const updated = updateThread(id, { isPrivate: body.private });
  if (!updated) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json(privateState(updated));
}
