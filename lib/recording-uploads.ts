/**
 * Chunked uploads for screen recordings. A recording is sent in pieces
 * (RECORDING_CHUNK_BYTES each) so HQ recordings pass proxy and CDN body
 * limits and nothing is held in memory: start → append chunks in order →
 * finish, which checks the container and makes it an attachment.
 *
 * While in flight a recording is <threadDir>/<id>.part with <id>.part.json
 * beside it; the id becomes the attachment's id. Unfinished uploads are
 * removed by the recordings prune job after a day.
 */
import { open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RECORDING_CHUNK_BYTES, maxRecordingBytes, type RecordingQuality } from "@/lib/attachment-rules";

export type RecordingUploadMeta = {
  userId: number;
  threadId: string;
  name: string;
  type: string;
  ext: "webm" | "mp4";
  size: number;
  quality: RecordingQuality;
  createdAt: string;
};

export class RecordingUploadError extends Error {
  readonly status: number;
  readonly extra: Record<string, unknown>;
  constructor(message: string, status: number, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

/** Open uploads one person may have at once. */
const MAX_OPEN_PER_USER = 3;
/** A chunk body that stops arriving for this long is dropped. */
const CHUNK_IDLE_MS = 30_000;
/** Unfinished uploads older than this are removed by the prune job. */
export const STALE_UPLOAD_MS = 24 * 60 * 60 * 1000;
const UPLOAD_ID_RE = /^[\w-]{1,64}$/;

const busy: Set<string> = ((globalThis as { __recordingUploadBusy?: Set<string> }).__recordingUploadBusy ??= new Set());
/** Active uploads by person (upload id → last activity), across every chat. Checked and updated without awaiting, so concurrent starts can't both pass. */
const openByUser: Map<number, Map<string, number>> = ((globalThis as { __recordingUploadsOpen?: Map<number, Map<string, number>> }).__recordingUploadsOpen ??= new Map());
/** An upload with no chunk for this long stops counting against the cap (its file stays until the daily prune, and it can still be resumed). */
export const IDLE_UPLOAD_MS = 10 * 60 * 1000;

function openUploads(userId: number, now = Date.now()): Map<string, number> {
  let m = openByUser.get(userId);
  if (!m) { m = new Map(); openByUser.set(userId, m); }
  for (const [id, at] of m) if (now - at >= IDLE_UPLOAD_MS) m.delete(id);
  return m;
}

function touchUpload(userId: number, id: string) {
  openUploads(userId).set(id, Date.now());
}

function closeUpload(userId: number, id: string) {
  openByUser.get(userId)?.delete(id);
}

export function isUploadId(id: unknown): id is string {
  return typeof id === "string" && UPLOAD_ID_RE.test(id);
}

export function uploadPaths(threadDir: string, id: string) {
  return { part: join(threadDir, `${id}.part`), meta: join(threadDir, `${id}.part.json`) };
}

/** How long a quick recording's video is kept, from RECORDING_RETENTION_DAYS (default 30; 0 keeps it). */
export function recordingRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.RECORDING_RETENTION_DAYS;
  const n = raw === undefined || raw.trim() === "" ? 30 : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 30;
}

export function recordingExpiresAt(quality: RecordingQuality, now = Date.now(), env: NodeJS.ProcessEnv = process.env): string | undefined {
  const days = recordingRetentionDays(env);
  return quality === "quick" && days > 0 ? new Date(now + days * 86_400_000).toISOString() : undefined;
}

/** Validate a start request; returns the meta to store. */
export function parseStartRequest(body: unknown, ctx: { userId: number; threadId: string; now?: Date }): RecordingUploadMeta {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const quality = b.quality === "hq" ? "hq" : b.quality === "quick" ? "quick" : null;
  if (!quality) throw new RecordingUploadError("quality must be quick or hq", 400);
  const type = typeof b.type === "string" ? b.type.split(";")[0].trim().toLowerCase() : "";
  const ext = type === "video/webm" ? "webm" : type === "video/mp4" ? "mp4" : null;
  if (!ext) throw new RecordingUploadError("Recordings must be webm or mp4", 415);
  const size = typeof b.size === "number" ? b.size : NaN;
  if (!Number.isInteger(size) || size <= 0) throw new RecordingUploadError("size must be a positive whole number of bytes", 400);
  if (size > maxRecordingBytes(quality)) throw new RecordingUploadError("That recording is over the size limit", 413);
  const rawName = typeof b.name === "string" ? b.name.replace(/[\u0000-\u001f\u007f/\\]+/g, " ").trim().slice(0, 200) : "";
  const stem = rawName.replace(/\.[A-Za-z0-9]{1,10}$/, "") || "screen-recording";
  return { userId: ctx.userId, threadId: ctx.threadId, name: `${stem}.${ext}`, type, ext, size, quality, createdAt: (ctx.now ?? new Date()).toISOString() };
}

async function readMeta(path: string): Promise<RecordingUploadMeta | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as RecordingUploadMeta;
  } catch {
    return null;
  }
}

/** Begin an upload: an empty .part and its meta. A person may have MAX_OPEN_PER_USER open at once, across all chats. */
export async function startRecordingUpload(threadDir: string, id: string, meta: RecordingUploadMeta): Promise<void> {
  const open = openUploads(meta.userId);
  if (open.size >= MAX_OPEN_PER_USER) {
    throw new RecordingUploadError("Too many recordings are uploading at once. Try again in a moment.", 429);
  }
  open.set(id, Date.now());
  const p = uploadPaths(threadDir, id);
  try {
    await writeFile(p.part, "", { flag: "wx" });
    await writeFile(p.meta, JSON.stringify(meta), { flag: "wx" });
  } catch (err) {
    closeUpload(meta.userId, id);
    await Promise.all([rm(p.part, { force: true }), rm(p.meta, { force: true })]);
    throw err;
  }
}

async function loadOwned(threadDir: string, id: string, userId: number) {
  const p = uploadPaths(threadDir, id);
  const meta = await readMeta(p.meta);
  if (!meta || meta.userId !== userId) throw new RecordingUploadError("No such upload", 404);
  const received = await stat(p.part).then((s) => s.size).catch(() => null);
  if (received === null) throw new RecordingUploadError("No such upload", 404);
  return { p, meta, received };
}

async function withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  // No "received" here: the client waits and retries rather than resyncing.
  if (busy.has(id)) throw new RecordingUploadError("That upload is busy with another request", 409);
  busy.add(id);
  try {
    return await fn();
  } finally {
    busy.delete(id);
  }
}

/**
 * Append one chunk at offset (which must equal the bytes received so far).
 * A chunk that fails part-way is cut back off, so the client can resend it.
 */
export function appendRecordingChunk(threadDir: string, id: string, userId: number, offset: number, body: ReadableStream<Uint8Array> | null): Promise<{ received: number; size: number }> {
  return withLock(id, async () => {
    const { p, meta, received } = await loadOwned(threadDir, id, userId);
    if (offset !== received) throw new RecordingUploadError("Wrong offset", 409, { received });
    const room = Math.min(RECORDING_CHUNK_BYTES, meta.size - received);
    if (room <= 0) throw new RecordingUploadError("The upload already has all its bytes", 409, { received });
    if (!body) throw new RecordingUploadError("No body", 400);
    const fh = await open(p.part, "r+");
    let written = 0;
    try {
      const reader = body.getReader();
      for (;;) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stalled = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new RecordingUploadError("The upload stalled. Try again.", 408)), CHUNK_IDLE_MS); });
        let step: ReadableStreamReadResult<Uint8Array>;
        try {
          step = await Promise.race([reader.read(), stalled]);
        } finally {
          clearTimeout(timer);
        }
        if (step.done) break;
        if (written + step.value.byteLength > room) {
          await reader.cancel().catch(() => {});
          throw new RecordingUploadError("Chunk is larger than allowed", 413);
        }
        // Short writes (disk nearly full) are continued, never skipped over.
        for (let done = 0; done < step.value.byteLength;) {
          const { bytesWritten } = await fh.write(step.value, done, step.value.byteLength - done, received + written + done);
          if (bytesWritten <= 0) throw new RecordingUploadError("The server couldn't save the chunk", 507);
          done += bytesWritten;
        }
        written += step.value.byteLength;
      }
    } catch (err) {
      await fh.truncate(received).catch(() => {});
      throw err instanceof RecordingUploadError ? err : new RecordingUploadError("The chunk didn't arrive", 400);
    } finally {
      await fh.close().catch(() => {});
    }
    touchUpload(userId, id);
    return { received: received + written, size: meta.size };
  });
}

/** Move a complete upload into place; the caller checks it and records the attachment. */
export function finishRecordingUpload(threadDir: string, id: string, userId: number): Promise<{ meta: RecordingUploadMeta; storagePath: string; storedName: string }> {
  return withLock(id, async () => {
    const { p, meta, received } = await loadOwned(threadDir, id, userId);
    if (received !== meta.size) throw new RecordingUploadError("The upload isn't complete", 409, { received });
    const storedName = `${id}.${meta.ext}`;
    const storagePath = join(threadDir, storedName);
    await rename(p.part, storagePath);
    await rm(p.meta, { force: true });
    closeUpload(userId, id);
    return { meta, storagePath, storedName };
  });
}

export async function abortRecordingUpload(threadDir: string, id: string, userId: number): Promise<void> {
  const p = uploadPaths(threadDir, id);
  const meta = await readMeta(p.meta);
  if (!meta || meta.userId !== userId) return;
  closeUpload(userId, id);
  await Promise.all([rm(p.part, { force: true }), rm(p.meta, { force: true })]);
}

/** Remove unfinished uploads older than maxAgeMs under every chat folder; returns how many. */
export async function pruneStaleRecordingUploads(uploadsDir: string, maxAgeMs = STALE_UPLOAD_MS, now = Date.now()): Promise<number> {
  let removed = 0;
  const dirs = await readdir(uploadsDir, { withFileTypes: true }).catch(() => []);
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = join(uploadsDir, d.name);
    for (const f of (await readdir(dir).catch(() => [] as string[])).filter((x) => x.endsWith(".part.json"))) {
      const id = f.slice(0, -".part.json".length);
      if (busy.has(id)) continue;
      const meta = await readMeta(join(dir, f));
      const at = meta ? Date.parse(meta.createdAt) : NaN;
      if (Number.isFinite(at) && now - at < maxAgeMs) continue;
      const p = uploadPaths(dir, id);
      if (meta) closeUpload(meta.userId, id);
      await Promise.all([rm(p.part, { force: true }), rm(p.meta, { force: true })]);
      removed++;
    }
  }
  return removed;
}
