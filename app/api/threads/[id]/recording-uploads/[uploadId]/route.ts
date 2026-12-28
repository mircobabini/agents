import { NextRequest } from "next/server";
import { getAttachment, insertAttachment, updateAttachmentSize } from "@/lib/db";
import { requireThreadAccess } from "@/lib/thread-auth";
import { threadDirIn } from "@/lib/thread-id";
import { UPLOADS_DIR } from "@/lib/attachments";
import { unlink } from "fs/promises";
import { sameOriginMutation } from "@/lib/csrf";
import { SESSION_COOKIE } from "@/lib/session-cookie";
import { isFeatureEnabled } from "@/lib/features";
import { isAllowedUploadContainer, remuxRecording, shrinkRecording, startRecordingTranscript } from "@/lib/recordings";
import {
  RecordingUploadError,
  abortRecordingUpload,
  appendRecordingChunk,
  finishRecordingUpload,
  isUploadId,
  recordingExpiresAt,
} from "@/lib/recording-uploads";

type Ctx = { params: Promise<{ id: string; uploadId: string }> };

/** CSRF, the flag, write access to the chat, and a well-formed upload id. */
async function guard(request: NextRequest, ctx: Ctx) {
  // proxy.ts skips these routes (so chunk bodies aren't buffered there): CSRF is checked here.
  if (!sameOriginMutation(request.method, Boolean(request.cookies.get(SESSION_COOKIE)?.value), request.headers)) {
    return { response: Response.json({ error: "Cross-site request refused" }, { status: 403 }) };
  }
  if (!isFeatureEnabled("chat.screen_record")) return { response: Response.json({ error: "Not found" }, { status: 404 }) };
  const { id: threadId, uploadId } = await ctx.params;
  if (!isUploadId(uploadId)) return { response: Response.json({ error: "Not found" }, { status: 404 }) };
  const auth = await requireThreadAccess(threadId, true, request);
  if (!auth.ok) return { response: auth.response };
  const threadDir = threadDirIn(UPLOADS_DIR, threadId);
  if (!threadDir) return { response: Response.json({ error: "Invalid thread id" }, { status: 400 }) };
  return { threadId, uploadId, threadDir, userId: auth.userId };
}

function errorResponse(err: unknown): Response {
  if (err instanceof RecordingUploadError) return Response.json({ error: err.message, ...err.extra }, { status: err.status });
  throw err;
}

/** Append the next chunk: PUT ?offset=<bytes received so far> with the raw bytes as the body. */
export async function PUT(request: NextRequest, ctx: Ctx) {
  const g = await guard(request, ctx);
  if ("response" in g) return g.response;
  const offset = Number(request.nextUrl.searchParams.get("offset"));
  if (!Number.isInteger(offset) || offset < 0) return Response.json({ error: "offset is required" }, { status: 400 });
  try {
    return Response.json(await appendRecordingChunk(g.threadDir, g.uploadId, g.userId, offset, request.body));
  } catch (err) {
    return errorResponse(err);
  }
}

/** Finish: check the file is a real video and attach it to the chat. */
export async function POST(request: NextRequest, ctx: Ctx) {
  const g = await guard(request, ctx);
  if ("response" in g) return g.response;
  let done: Awaited<ReturnType<typeof finishRecordingUpload>>;
  try {
    done = await finishRecordingUpload(g.threadDir, g.uploadId, g.userId);
  } catch (err) {
    return errorResponse(err);
  }
  const { meta, storagePath, storedName } = done;

  let ok: boolean;
  try {
    ok = await isAllowedUploadContainer(storagePath);
  } catch (err) {
    console.error("[recording-uploads] ffprobe couldn't run:", err);
    await unlink(storagePath).catch(() => {});
    return Response.json({ error: "Video uploads need ffmpeg, which isn't available on this server." }, { status: 503 });
  }
  if (!ok) {
    await unlink(storagePath).catch(() => {});
    return Response.json({ error: "That video format isn't supported. Use webm or mp4." }, { status: 415 });
  }

  let attachment: ReturnType<typeof insertAttachment>;
  try {
    attachment = insertAttachment({
      id: g.uploadId,
      threadId: g.threadId,
      filename: storedName,
      originalName: meta.name,
      mimeType: meta.type,
      size: meta.size,
      storagePath,
      recording: meta.quality,
      expiresAt: recordingExpiresAt(meta.quality),
    });
  } catch (err) {
    // The chat may have been deleted meanwhile: don't leave the file behind.
    await unlink(storagePath).catch(() => {});
    throw err;
  }

  // The transcript reads the original's audio. Meanwhile a quick recording is swapped for a
  // small copy, and an HQ one is rewritten losslessly so players can seek it.
  const stillExists = () => !!getAttachment(attachment.id);
  void startRecordingTranscript(attachment, { stillExists }).catch((err) => console.error("[recordings]", err));
  const processed = meta.quality === "quick" ? shrinkRecording(attachment, { stillExists }) : remuxRecording(attachment, { stillExists });
  void processed.then((size) => {
    if (size !== null && stillExists()) updateAttachmentSize(attachment.id, size);
  });
  return Response.json(attachment, { status: 201 });
}

/** Give up on an upload in progress. */
export async function DELETE(request: NextRequest, ctx: Ctx) {
  const g = await guard(request, ctx);
  if ("response" in g) return g.response;
  await abortRecordingUpload(g.threadDir, g.uploadId, g.userId);
  return Response.json({ ok: true });
}
