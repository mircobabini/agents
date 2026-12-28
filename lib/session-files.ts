"use client";

/**
 * Files waiting to go with the next prompt in a harness session chat, kept
 * per chat outside the session view: switching chats and coming back finds
 * them where they were, and uploads (and transcript polls) carry on while the
 * chat isn't on screen. Each file uploads as soon as it's added, so Send only
 * waits on ones still in flight. Unsent uploads are deleted when the page goes
 * away, or when the chip is removed.
 */
import { useCallback, useSyncExternalStore } from "react";
import { getExtension, isBlocked } from "@/lib/attachment-rules";
import { pollRecordingTranscript } from "@/lib/recording-status";
import { uploadAttachmentFile, uploadLimitFor } from "@/lib/upload-attachment";

export const MAX_SESSION_FILES = 10;

export type SessionFile = { key: string; name: string; previewUrl: string | null; status: "uploading" | "ready" | "error"; id?: string; error?: string; note?: string };

type Entry = {
  files: SessionFile[];
  /** Uploads in flight, cancelled if their chip is removed. */
  uploads: Map<string, AbortController>;
  /** Transcript polls for video chips. */
  polls: Map<string, AbortController>;
};

const store = new Map<string, Entry>();
const listeners = new Set<() => void>();
const EMPTY: SessionFile[] = [];

function entry(threadId: string): Entry {
  let e = store.get(threadId);
  if (!e) { e = { files: [], uploads: new Map(), polls: new Map() }; store.set(threadId, e); }
  return e;
}

function setFiles(threadId: string, update: (prev: SessionFile[]) => SessionFile[]) {
  const e = entry(threadId);
  e.files = update(e.files);
  for (const l of listeners) l();
}

function patch(threadId: string, key: string, next: Partial<SessionFile>) {
  setFiles(threadId, (prev) => prev.map((f) => (f.key === key ? { ...f, ...next } : f)));
}

function stopPoll(e: Entry, key: string) {
  e.polls.get(key)?.abort();
  e.polls.delete(key);
}

export function sessionFiles(threadId: string): SessionFile[] {
  return store.get(threadId)?.files ?? EMPTY;
}

/** Add files to a chat's next prompt; returns a message when some were refused. */
export function addSessionFiles(threadId: string, list: FileList | File[], videosAllowed: boolean): string | null {
  const e = entry(threadId);
  const incoming = Array.from(list);
  const room = MAX_SESSION_FILES - e.files.length;
  if (room <= 0) return `Up to ${MAX_SESSION_FILES} files per message.`;
  for (const file of incoming.slice(0, room)) {
    const key = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const name = file.name || (file.type.startsWith("image/") ? `pasted-image.${file.type.split("/")[1] || "png"}` : "file");
    const previewUrl = file.type.startsWith("image/") ? URL.createObjectURL(file) : null;
    const limit = uploadLimitFor(file, videosAllowed);
    const problem = isBlocked(name) ? `.${getExtension(name)} files can't be attached` : file.size > limit ? `Over ${limit / (1024 * 1024)} MB` : null;
    if (problem) {
      setFiles(threadId, (prev) => [...prev, { key, name, previewUrl, status: "error", error: problem }]);
      continue;
    }
    setFiles(threadId, (prev) => [...prev, { key, name, previewUrl, status: "uploading" }]);
    const ctl = new AbortController();
    e.uploads.set(key, ctl);
    uploadAttachmentFile(threadId, file, {
      name,
      signal: ctl.signal,
      onProgress: (f) => { if (!ctl.signal.aborted && f < 1) patch(threadId, key, { note: `Uploading… ${Math.round(f * 100)}%` }); },
    })
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok || !body?.id) throw new Error(body?.error || `Upload failed (${res.status})`);
        if (ctl.signal.aborted) { fetch(`/api/attachments/${body.id}`, { method: "DELETE" }).catch(() => {}); return; }
        patch(threadId, key, { status: "ready", id: body.id, note: undefined });
        if (file.type.startsWith("video/")) {
          patch(threadId, key, { note: "Transcribing…" });
          const poll = new AbortController();
          e.polls.set(key, poll);
          void pollRecordingTranscript(body.id, poll.signal)
            .then((note) => { if (note && !poll.signal.aborted) patch(threadId, key, { note }); })
            .finally(() => { if (e.polls.get(key) === poll) e.polls.delete(key); });
        }
      })
      .catch((err) => { if (!ctl.signal.aborted) patch(threadId, key, { status: "error", error: (err as Error).message, note: undefined }); })
      .finally(() => e.uploads.delete(key));
  }
  return incoming.length > room ? `Up to ${MAX_SESSION_FILES} files per message; ${incoming.length - room} left out.` : null;
}

/** Drop a chip: cancel its upload, or delete the upload that already landed. */
export function removeSessionFile(threadId: string, key: string) {
  const e = store.get(threadId);
  const f = e?.files.find((x) => x.key === key);
  if (!e || !f) return;
  if (f.previewUrl) URL.revokeObjectURL(f.previewUrl);
  if (f.status === "uploading") e.uploads.get(key)?.abort();
  stopPoll(e, key);
  if (f.id) fetch(`/api/attachments/${f.id}`, { method: "DELETE" }).catch(() => {});
  setFiles(threadId, (prev) => prev.filter((x) => x.key !== key));
}

/** Sent: those uploads now belong to the prompt, so only their previews are let go. Files added mid-send stay. */
export function clearSentSessionFiles(threadId: string, sentIds: string[]) {
  const e = store.get(threadId);
  if (!e) return;
  const sent = new Set(sentIds);
  for (const f of e.files) {
    if (f.id && sent.has(f.id) && f.previewUrl) URL.revokeObjectURL(f.previewUrl);
    if (f.id && sent.has(f.id)) stopPoll(e, f.key);
  }
  setFiles(threadId, (prev) => prev.filter((f) => !f.id || !sent.has(f.id)));
}

/** Forget a chat's files (deleted chat, or the page going away), deleting unsent uploads. */
export function discardSessionFiles(threadId?: string) {
  for (const [id, e] of [...store.entries()]) {
    if (threadId !== undefined && id !== threadId) continue;
    for (const ctl of e.uploads.values()) ctl.abort();
    for (const poll of e.polls.values()) poll.abort();
    for (const f of e.files) {
      if (f.previewUrl) URL.revokeObjectURL(f.previewUrl);
      if (f.id) fetch(`/api/attachments/${f.id}`, { method: "DELETE", keepalive: true }).catch(() => {});
    }
    store.delete(id);
  }
  for (const l of listeners) l();
}

if (typeof window !== "undefined") {
  // A page restored from the back/forward cache keeps its files.
  window.addEventListener("pagehide", (ev) => { if (!ev.persisted) discardSessionFiles(); });
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

export function useSessionFiles(threadId: string, videosAllowed: boolean) {
  const files = useSyncExternalStore(subscribe, () => sessionFiles(threadId), () => EMPTY);
  const add = useCallback((list: FileList | File[]) => addSessionFiles(threadId, list, videosAllowed), [threadId, videosAllowed]);
  const remove = useCallback((key: string) => removeSessionFile(threadId, key), [threadId]);
  const clear = useCallback((sentIds: string[]) => clearSentSessionFiles(threadId, sentIds), [threadId]);
  const ready = files.filter((f) => f.status === "ready" && f.id);
  return { files, add, remove, clear, ready, uploading: files.some((f) => f.status === "uploading"), failed: files.some((f) => f.status === "error") };
}
