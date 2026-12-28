import { NextRequest } from "next/server";
import { createId, getAttachment, listAttachmentsForThread, insertAttachment } from "@/lib/db";
import { requireThreadAccess } from "@/lib/thread-auth";
import { threadDirIn } from "@/lib/thread-id";
import {
  UPLOADS_DIR,
  MAX_FILE_SIZE,
  MAX_VIDEO_FILE_SIZE,
  maxUploadBytes,
  OVERSIZED_MESSAGE,
  isBlocked,
  isImage,
  getExtension,
} from "@/lib/attachments";
import { mkdir, unlink, writeFile } from "fs/promises";
import { createWriteStream } from "fs";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { sameOriginMutation } from "@/lib/csrf";
import { SESSION_COOKIE } from "@/lib/session-cookie";
import { join } from "path";
import sharp from "sharp";
import { isFeatureEnabled } from "@/lib/features";
import { isAllowedUploadContainer, isVideoAttachment, startRecordingTranscript } from "@/lib/recordings";

// Room for the multipart envelope around the file.
const FORM_OVERHEAD_BYTES = 64 * 1024;

const THUMB_MAX_WIDTH = 800;
const THUMB_QUALITY = 70;

class BodyTooLarge extends Error {}

class BodyStalled extends Error {}

// Bodies over the normal limit (and ones with no declared length) are held in memory while
// parsed: a few at a time, at most two per person.
const MAX_LARGE_UPLOADS = 4;
const MAX_LARGE_UPLOADS_PER_USER = 2;
let largeUploads = 0;
const largeUploadsByUser = new Map<number, number>();
// A body that stops arriving for this long is dropped, so a stalled client can't hold a slot.
const BODY_IDLE_MS = 30_000;

/** request.formData(), reading at most cap bytes of body. */
async function readCappedForm(request: NextRequest, cap: number): Promise<FormData> {
  if (!request.body) throw new Error("No body");
  let seen = 0;
  let stalled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let arm = () => {};
  const capped = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    start(controller) {
      arm = () => { timer = setTimeout(() => { stalled = true; controller.error(new BodyStalled()); }, BODY_IDLE_MS); };
      arm();
    },
    transform(chunk, controller) {
      clearTimeout(timer);
      seen += chunk.byteLength;
      if (seen > cap) controller.error(new BodyTooLarge());
      else { controller.enqueue(chunk); arm(); }
    },
    flush() { clearTimeout(timer); },
  }));
  try {
    return await new Response(capped, { headers: { "content-type": request.headers.get("content-type") || "" } }).formData();
  } catch (err) {
    if (seen > cap) throw new BodyTooLarge();
    if (stalled) throw new BodyStalled();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: threadId } = await params;
  const auth = await requireThreadAccess(threadId, false, request);
  if (!auth.ok) return auth.response;

  const attachments = listAttachmentsForThread(threadId);
  return Response.json(attachments);
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  // proxy.ts skips this path (so large bodies aren't buffered there): CSRF is checked here.
  if (!sameOriginMutation(request.method, Boolean(request.cookies.get(SESSION_COOKIE)?.value), request.headers)) {
    return Response.json({ error: "Cross-site request refused" }, { status: 403 });
  }
  const { id: threadId } = await params;
  const auth = await requireThreadAccess(threadId, true, request);
  if (!auth.ok) return auth.response;

  // The body is read through a byte cap; a declared length over it is refused before reading.
  const videosAllowed = isFeatureEnabled("chat.screen_record");
  const cap = (videosAllowed ? MAX_VIDEO_FILE_SIZE : MAX_FILE_SIZE) + FORM_OVERHEAD_BYTES;
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > cap) {
    return Response.json({ error: OVERSIZED_MESSAGE }, { status: 413 });
  }

  const large = !declared || declared > MAX_FILE_SIZE + FORM_OVERHEAD_BYTES;
  const userUploads = largeUploadsByUser.get(auth.userId) ?? 0;
  if (large && (largeUploads >= MAX_LARGE_UPLOADS || userUploads >= MAX_LARGE_UPLOADS_PER_USER)) {
    return Response.json({ error: "Another large upload is in progress. Try again in a moment." }, { status: 429, headers: { "Retry-After": "5" } });
  }
  if (large) { largeUploads++; largeUploadsByUser.set(auth.userId, userUploads + 1); }
  // The slot is held until the file is on disk and checked, so large bodies in memory stay bounded.
  try {
    let formData: FormData;
    try {
      formData = await readCappedForm(request, cap);
    } catch (err) {
      if (err instanceof BodyTooLarge) return Response.json({ error: OVERSIZED_MESSAGE }, { status: 413 });
      if (err instanceof BodyStalled) return Response.json({ error: "The upload stalled. Try again." }, { status: 408 });
      return Response.json({ error: "Expected a multipart form with a file" }, { status: 400 });
    }
    const file = formData.get("file") as File | null;
    if (!file) {
      return Response.json({ error: "No file provided" }, { status: 400 });
    }

    if (isBlocked(file.name)) {
      return Response.json(
        { error: `File type .${getExtension(file.name)} is not allowed.` },
        { status: 400 }
      );
    }

    if (file.size > maxUploadBytes(file.type || "", videosAllowed)) {
      return Response.json({ error: OVERSIZED_MESSAGE }, { status: 413 });
    }

    const id = createId();
    // The stored name ends up in harness prompts and paths: keep the extension plain.
    const rawExt = getExtension(file.name);
    const ext = /^[a-z0-9]{1,10}$/.test(rawExt) ? rawExt : "";
    const storedName = ext ? `${id}.${ext}` : id;
    const threadDir = threadDirIn(UPLOADS_DIR, threadId);
    if (!threadDir) return Response.json({ error: "Invalid thread id" }, { status: 400 });
    await mkdir(threadDir, { recursive: true });
    const storagePath = join(threadDir, storedName);

    const mimeType = file.type || "application/octet-stream";
    const wantsThumb = isImage(mimeType) && mimeType !== "image/svg+xml";
    // Images keep a copy of the bytes for the thumbnail; other files are written from the parsed form.
    const buffer = wantsThumb ? Buffer.from(await file.arrayBuffer()) : null;
    if (buffer) await writeFile(storagePath, buffer);
    else await pipeline(Readable.fromWeb(file.stream() as import("node:stream/web").ReadableStream), createWriteStream(storagePath));

    // Videos get read by ffmpeg and sent to Gemini: only real webm/mp4 containers are kept.
    const mimeLooksVideo = (file.type || "").toLowerCase().startsWith("video/");
    if (mimeLooksVideo && videosAllowed) {
      let ok: boolean;
      try {
        ok = await isAllowedUploadContainer(storagePath);
      } catch (err) {
        console.error("[attachments] ffprobe couldn't run:", err);
        await unlink(storagePath).catch(() => {});
        return Response.json({ error: "Video uploads need ffmpeg, which isn't available on this server." }, { status: 503 });
      }
      if (!ok) {
        await unlink(storagePath).catch(() => {});
        return Response.json({ error: "That video format isn't supported. Use webm or mp4." }, { status: 415 });
      }
    }

    let thumbnailPath: string | undefined;
    if (buffer) {
      try {
        const thumbName = `${id}_thumb.jpg`;
        thumbnailPath = join(threadDir, thumbName);
        await sharp(buffer)
          .resize({ width: THUMB_MAX_WIDTH, withoutEnlargement: true })
          .jpeg({ quality: THUMB_QUALITY })
          .toFile(thumbnailPath);
      } catch {
        thumbnailPath = undefined;
      }
    }

    const attachment = insertAttachment({
      id,
      threadId,
      filename: storedName,
      originalName: file.name,
      mimeType,
      size: file.size,
      storagePath,
      thumbnailPath,
    });

    // Videos get a transcript in the background; the agent reads it with the message.
    if (isVideoAttachment(attachment) && videosAllowed) {
      void startRecordingTranscript(attachment, { stillExists: () => !!getAttachment(attachment.id) }).catch((err) => console.error("[recordings]", err));
    }

    return Response.json(attachment, { status: 201 });
  } finally {
    if (large) {
      largeUploads--;
      const left = (largeUploadsByUser.get(auth.userId) ?? 1) - 1;
      if (left > 0) largeUploadsByUser.set(auth.userId, left);
      else largeUploadsByUser.delete(auth.userId);
    }
  }
}
