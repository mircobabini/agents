import { NextRequest } from "next/server";
import { getAttachment, deleteAttachment } from "@/lib/db";
import { requireThreadAccess } from "@/lib/thread-auth";
import { open, unlink, type FileHandle } from "fs/promises";
import { Readable } from "stream";
import { attachmentHeaders } from "@/lib/attachment-headers";
import { MEDIA_REMOVED_MESSAGE, deleteRecordingArtifacts, isMediaRemoved } from "@/lib/recordings";
import { parseRange } from "@/lib/http-range";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const att = getAttachment(id);
  if (!att) {
    return new Response("Not found", { status: 404 });
  }

  // Verify user owns the thread this attachment belongs to
  const auth = await requireThreadAccess(att.thread_id, false, request);
  if (!auth.ok) return auth.response;

  const wantThumb = request.nextUrl.searchParams.get("thumb") === "1";
  const filePath = (wantThumb && att.thumbnail_path) ? att.thumbnail_path : att.storage_path;
  const contentType = (wantThumb && att.thumbnail_path) ? "image/jpeg" : att.mime_type;
  if (filePath === att.storage_path && isMediaRemoved(att)) return new Response(MEDIA_REMOVED_MESSAGE, { status: 410 });

  // Streamed, with byte ranges, so large videos play and seek without being read into memory.
  // One open file for the size and the bytes, so a shrink swapping the file in between can't mismatch them.
  let fh: FileHandle;
  let size: number;
  let mtimeMs: number;
  try {
    fh = await open(filePath, "r");
  } catch {
    return new Response("File not found on disk", { status: 404 });
  }
  try {
    const s = await fh.stat();
    if (!s.isFile()) throw new Error("not a file");
    size = s.size;
    mtimeMs = s.mtimeMs;
  } catch {
    await fh.close().catch(() => {});
    return new Response("File not found on disk", { status: 404 });
  }
  // Videos can be swapped for a smaller copy or removed at the same URL: revalidate them with the ETag.
  const etag = `"${size.toString(36)}-${Math.floor(mtimeMs).toString(36)}"`;
  const headers: Record<string, string> = {
    ...attachmentHeaders(contentType, att.original_name),
    "Cache-Control": att.mime_type.toLowerCase().startsWith("video/") ? "private, no-cache" : "private, max-age=86400",
    "Accept-Ranges": "bytes",
    ETag: etag,
  };
  if (request.headers.get("if-none-match") === etag) {
    await fh.close().catch(() => {});
    return new Response(null, { status: 304, headers });
  }
  // A range for a different version of the file (If-Range no longer matches) gets the whole current file.
  const ifRange = request.headers.get("if-range");
  const rangeHeader = ifRange && ifRange !== etag ? null : request.headers.get("range");
  const range = parseRange(rangeHeader, size);
  // A single range that can't be met is refused; forms this route doesn't support (multiple ranges) get the whole file.
  if (rangeHeader && !range && /^bytes=\d*-\d*$/.test(rangeHeader)) {
    await fh.close().catch(() => {});
    return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
  }
  const { start, end } = range ?? { start: 0, end: size - 1 };
  if (size === 0) await fh.close().catch(() => {});
  const body = size === 0 ? null : (Readable.toWeb(fh.createReadStream({ start, end })) as ReadableStream<Uint8Array>);
  return new Response(body, {
    status: range ? 206 : 200,
    headers: {
      ...headers,
      "Content-Length": String(size === 0 ? 0 : end - start + 1),
      ...(range ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
    },
  });
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const att = getAttachment(id);
  if (!att) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }

  // Only thread owner can delete attachments
  const auth = await requireThreadAccess(att.thread_id, true, request);
  if (!auth.ok) return auth.response;

  deleteAttachment(id);
  try { await unlink(att.storage_path); } catch {}
  if (att.thumbnail_path) {
    try { await unlink(att.thumbnail_path); } catch {}
  }
  await deleteRecordingArtifacts(att);

  return Response.json({ ok: true });
}
