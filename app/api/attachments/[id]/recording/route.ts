/**
 * GET /api/attachments/:id/recording?wait=<seconds> — transcript status for a
 * video attachment (`chat.screen_record`), for the composer chip. `wait`
 * holds the request up to 25s while the transcript is still being made.
 * Read-only viewers never start a transcript.
 */
import { NextRequest } from "next/server";
import { getAttachment } from "@/lib/db";
import { isFeatureEnabled } from "@/lib/features";
import { getRecordingTranscript, isVideoAttachment } from "@/lib/recordings";
import { requireThreadAccess } from "@/lib/thread-auth";

const MAX_WAIT_SECONDS = 25;

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!isFeatureEnabled("chat.screen_record")) return Response.json({ error: "Not found" }, { status: 404 });
  const { id } = await params;
  const att = getAttachment(id);
  if (!att || !isVideoAttachment(att)) return Response.json({ error: "Not found" }, { status: 404 });
  const auth = await requireThreadAccess(att.thread_id, false, request);
  if (!auth.ok) return auth.response;
  // Only someone who can write to the chat may start a (paid) transcript, and only from this site's own pages.
  const sameSite = request.headers.get("sec-fetch-site") === "same-origin";
  const canStart = sameSite && (await requireThreadAccess(att.thread_id, true, request)).ok;

  const wait = Math.min(MAX_WAIT_SECONDS, Math.max(0, Number(request.nextUrl.searchParams.get("wait")) || 0));
  const t = await getRecordingTranscript(att, { waitMs: wait * 1000, start: canStart });
  return Response.json({ status: t.status, durationSec: t.durationSec ?? null, error: t.error ?? null });
}
