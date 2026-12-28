/**
 * Browser-side attachment upload. Files the screen recorder made go up in
 * chunks through /recording-uploads (so large HQ recordings pass proxy and
 * CDN body limits); everything else is one multipart POST as before. Both
 * resolve to the server's final Response: the attachment JSON on success.
 */
import { RECORDING_CHUNK_BYTES, maxRecordingBytes, maxUploadBytes } from "@/lib/attachment-rules";
import { recordingQualityOf } from "@/lib/use-screen-recorder";

const CHUNK_TRIES = 4;

/** The size limit for this file: a recording's own, else the usual one. */
export function uploadLimitFor(file: File, videosAllowed: boolean): number {
  const q = videosAllowed ? recordingQualityOf(file) : null;
  return q ? maxRecordingBytes(q) : maxUploadBytes(file.type || "", videosAllowed);
}

function errorResponse(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export async function uploadAttachmentFile(
  threadId: string,
  file: File,
  opts: { signal?: AbortSignal; name?: string; onProgress?: (fraction: number) => void } = {},
): Promise<Response> {
  const quality = recordingQualityOf(file);
  if (!quality) {
    const form = new FormData();
    if (opts.name) form.append("file", file, opts.name);
    else form.append("file", file);
    return fetch(`/api/threads/${threadId}/attachments`, { method: "POST", body: form, signal: opts.signal });
  }

  const base = `/api/threads/${threadId}/recording-uploads`;
  const start = await fetch(base, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: opts.name ?? file.name, type: file.type, size: file.size, quality }),
    signal: opts.signal,
  });
  if (!start.ok) return start;
  const { uploadId } = (await start.json()) as { uploadId: string };
  const url = `${base}/${encodeURIComponent(uploadId)}`;
  const giveUp = () => { fetch(url, { method: "DELETE", keepalive: true }).catch(() => {}); };
  opts.signal?.addEventListener("abort", giveUp, { once: true });
  // Closing the tab mid-upload gives the upload back too.
  const onHide = (e: PageTransitionEvent) => { if (!e.persisted) giveUp(); };
  window.addEventListener("pagehide", onHide);

  try {
    let offset = 0;
    while (offset < file.size) {
      const end = Math.min(offset + RECORDING_CHUNK_BYTES, file.size);
      let res: Response | null = null;
      for (let attempt = 0; attempt < CHUNK_TRIES; attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1)));
        try {
          res = await fetch(`${url}?offset=${offset}`, { method: "PUT", body: file.slice(offset, end), signal: opts.signal });
        } catch (err) {
          if (opts.signal?.aborted) throw err;
          res = null;
          continue;
        }
        if (res.ok) break;
        // The server has a different count (a retried chunk that did land): carry on from there.
        // A 409 without one means the server is still busy with the earlier try: wait and retry.
        if (res.status === 409) {
          const body = (await res.clone().json().catch(() => ({}))) as { received?: number };
          if (typeof body.received === "number") break;
          continue;
        }
        if (res.status < 500 && res.status !== 408 && res.status !== 429) break;
      }
      if (!res) {
        giveUp();
        return errorResponse(503, "The upload lost its connection. Try again.");
      }
      if (res.status === 409) {
        const body = (await res.json().catch(() => ({}))) as { received?: number };
        if (typeof body.received === "number" && body.received >= 0 && body.received <= file.size) { offset = body.received; continue; }
      }
      if (!res.ok) {
        giveUp();
        return res;
      }
      offset = ((await res.json()) as { received: number }).received;
      opts.onProgress?.(offset / file.size);
    }
    let done: Response;
    try {
      done = await fetch(url, { method: "POST", signal: opts.signal });
    } catch (err) {
      // The server may have made the attachment (its id is the upload id) before the reply was lost.
      if (opts.signal?.aborted) {
        fetch(`/api/attachments/${encodeURIComponent(uploadId)}`, { method: "DELETE", keepalive: true }).catch(() => {});
        throw err;
      }
      const list = await fetch(`/api/threads/${threadId}/attachments`).then((r) => (r.ok ? r.json() : [])).catch(() => []) as Array<{ id: string }>;
      const made = Array.isArray(list) ? list.find((a) => a.id === uploadId) : undefined;
      return made ? Response.json(made, { status: 201 }) : errorResponse(503, "The upload lost its connection. Try again.");
    }
    if (!done.ok) giveUp();
    return done;
  } finally {
    opts.signal?.removeEventListener("abort", giveUp);
    window.removeEventListener("pagehide", onHide);
  }
}
