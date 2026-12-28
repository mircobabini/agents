/**
 * Files attached to a harness session prompt. Uploads land in the chat's
 * attachment folder on this server; on default servers the harness reads them
 * there, and on `runAs` servers they are copied into the workspace root as
 * that unix user via the workspace file helper.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getExtension } from "@/lib/attachment-rules";
import { getAttachment, type DbAttachment } from "@/lib/db";
import { isValidThreadId } from "@/lib/thread-id";
import { runFileHelper, workspaceRunAs, type RunAs } from "@/lib/workspace-files-runas";
import type { DbWorkspace } from "@/lib/workspaces";
import { SessionError } from "./error";
import * as herdr from "./herdr.js";

export const MAX_SESSION_ATTACHMENTS = 10;

export type AttachmentStageTarget = { runAs: RunAs; root: string };

/** Attachment ids from a request body: strings only, deduped, capped. */
export function parseAttachmentIds(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new SessionError("attachmentIds must be a list", 400, "invalid_attachments");
  const valid = raw.filter((v): v is string => typeof v === "string" && /^[\w-]{1,64}$/.test(v));
  if (valid.length !== raw.length) throw new SessionError("Invalid attachment id", 400, "invalid_attachments");
  const ids = [...new Set(valid)];
  if (ids.length > MAX_SESSION_ATTACHMENTS) throw new SessionError(`Up to ${MAX_SESSION_ATTACHMENTS} files per message`, 400, "too_many_attachments");
  return ids;
}

type PromptEntry = { path: string; filename: string; originalName: string; video?: boolean };

const VIDEO_HINT = "[Videos: read the transcript file for what was said; for frames run ffmpeg -ss <seconds> -i <video> -frames:v 1 still.jpg]";

/** Videos larger than this aren't copied into run-as workspaces (the copy goes through memory). */
const MAX_STAGED_VIDEO_BYTES = 512 * 1024 * 1024;

function formatAttachmentsPrompt(text: string, entries: PromptEntry[], pending: string[] = [], notes: string[] = []): string {
  if (!entries.length && !notes.length) return text;
  if (!entries.length) return [text.trim(), ...notes].filter(Boolean).join(" ");
  const files = entries.map((e) => {
    // The list is one line of "path (name), …": names can't add separators or brackets.
    const name = e.originalName.replace(/[\r\n\t]+/g, " ").replace(/[()[\],]/g, "").trim().slice(0, 80);
    return name && name !== e.filename ? `${e.path} (${name})` : e.path;
  });
  let list = `[Attached file${files.length === 1 ? "" : "s"}, read ${files.length === 1 ? "it" : "them"} from disk: ${files.join(", ")}]`;
  if (entries.some((e) => e.video)) list += ` ${VIDEO_HINT}`;
  if (pending.length) list += ` [Transcript still being made; it will be written to ${pending.join(", ")}]`;
  if (notes.length) list += ` ${notes.join(" ")}`;
  return text.trim() ? `${text.trim()} ${list}` : list;
}

function safeStagedFilename(att: Pick<DbAttachment, "id" | "filename" | "original_name">): string {
  if (/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9]{1,10})?$/.test(att.filename)) return att.filename;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(att.id)) throw new SessionError("Invalid attachment id", 400, "invalid_attachments");
  const rawExt = getExtension(att.original_name);
  const ext = /^[a-z0-9]{1,10}$/.test(rawExt) ? rawExt : "";
  return ext ? `${att.id}.${ext}` : att.id;
}

/**
 * The prompt with the attached files' paths added. Each id must be an upload
 * on this chat. One line, since session prompts are typed as a single line.
 */
export function promptWithAttachments(threadId: string, text: string, ids: string[], lookup = getAttachment): string {
  if (!ids.length) return text;
  const entries = ids.map((id) => {
    const a = lookup(id);
    if (!a || a.thread_id !== threadId) throw new SessionError("Attachment not found", 404, "attachment_not_found");
    return { path: a.storage_path, filename: a.filename, originalName: a.original_name };
  });
  return formatAttachmentsPrompt(text, entries);
}

/**
 * Resolve attached files for a session prompt: on default local servers, keep
 * the chat's upload paths; on `runAs` servers, copy each file as that unix
 * user into `chat-uploads/<threadId>/` inside the workspace root.
 */
export async function deliverSessionAttachments(
  threadId: string,
  text: string,
  ids: string[],
  opts: {
    server?: string | null;
    workspace?: Pick<DbWorkspace, "kind" | "root_path" | "meta"> | null;
    lookup?: typeof getAttachment;
    readUpload?: (path: string) => Promise<Buffer>;
    stageFile?: (target: AttachmentStageTarget, relPath: string, data: Buffer) => Promise<void>;
    isRunAsServer?: (server: string) => boolean;
    isRemoteServer?: (server: string | null) => boolean;
    /** A video attachment's transcript file and whether it's written yet (after a short wait), or null for none. */
    transcriptFor?: (att: DbAttachment) => Promise<{ path: string; ready: boolean } | null>;
    /** Resolves to the transcript file once it's written (null if it never is); runAs workspaces copy it in then. */
    transcriptWhenReady?: (att: DbAttachment) => Promise<string | null>;
  } = {},
): Promise<string> {
  if (!ids.length) return text;
  const lookup = opts.lookup ?? getAttachment;
  const attachments = ids.map((id) => {
    const a = lookup(id);
    if (!a || a.thread_id !== threadId) throw new SessionError("Attachment not found", 404, "attachment_not_found");
    return a;
  });

  const server = opts.server ?? null;
  const workspace = opts.workspace ?? null;
  if ((opts.isRemoteServer ?? herdr.isRemoteServer)(server)) {
    throw new SessionError("Attached files aren't supported on remote herdr sessions yet.", 409, "remote_attachments_unsupported");
  }

  const runAs = workspaceRunAs(workspace);
  const owner: AttachmentStageTarget | null = runAs && workspace?.root_path ? { runAs, root: workspace.root_path } : null;
  if (!owner && server && (opts.isRunAsServer ?? ((s) => herdr.runAsServerKeys().includes(s)))(server)) {
    throw new SessionError(
      "Attached files can't be delivered because this session's workspace has no folder to copy them into. Reopen the session from its workspace.",
      409,
      "no_workspace_folder",
    );
  }

  const transcriptFor = opts.transcriptFor ?? defaultTranscriptFor;
  const transcripts = await Promise.all(attachments.map((a) =>
    (a.mime_type || "").toLowerCase().startsWith("video/") ? transcriptFor(a).catch(() => null) : Promise.resolve(null)));
  const sources: Array<{ att: Pick<DbAttachment, "id" | "filename" | "original_name">; path: string; video?: boolean }> = [];
  const pendingTranscripts: string[] = [];
  const pendingVideos: DbAttachment[] = [];
  const notes: string[] = [];
  attachments.forEach((a, i) => {
    const video = (a.mime_type || "").toLowerCase().startsWith("video/");
    const label = a.original_name.replace(/[\r\n\t\[\]]+/g, " ").trim().slice(0, 80);
    if (video && a.media_removed_at) notes.push(`[${label}: the video was removed after it expired; only its transcript, if there is one, is attached]`);
    else if (video && owner && a.size > MAX_STAGED_VIDEO_BYTES) notes.push(`[${label}: the video is too large to copy into this workspace; its transcript, if there is one, is attached]`);
    else sources.push({ att: a, path: a.storage_path, video });
    const t = transcripts[i];
    if (t?.ready) {
      const name = t.path.slice(t.path.lastIndexOf("/") + 1);
      sources.push({ att: { id: `${a.id}-transcript`, filename: name, original_name: `Transcript of ${a.original_name}.md` }, path: t.path });
    } else if (t) {
      pendingTranscripts.push(t.path);
      pendingVideos.push(a);
    }
  });

  if (!owner) {
    return formatAttachmentsPrompt(
      text,
      sources.map((s) => ({ path: s.path, filename: s.att.filename, originalName: s.att.original_name, video: s.video })),
      pendingTranscripts,
      notes,
    );
  }

  if (!isValidThreadId(threadId)) throw new SessionError("Invalid thread id", 400, "invalid_thread");
  const readUpload = opts.readUpload ?? ((p: string) => readFile(p));
  const stageFile = opts.stageFile ?? ((t: AttachmentStageTarget, relPath: string, data: Buffer) =>
    runFileHelper(t.runAs, ["write", t.root, relPath], { input: data, maxBytes: 4096 }).then(() => {}));

  const staged: PromptEntry[] = [];
  for (const { att: a, path, video } of sources) {
    let bytes: Buffer;
    try {
      bytes = await readUpload(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new SessionError("Attachment file is missing from disk", 404, "attachment_not_found");
      }
      throw new SessionError("Couldn't read attached file", 500, "attachment_read_failed");
    }
    const rel = `chat-uploads/${threadId}/${safeStagedFilename(a)}`;
    try {
      await stageFile(owner, rel, bytes);
    } catch (err) {
      throw new SessionError(
        `Couldn't copy attached file into the workspace: ${err instanceof Error ? err.message : String(err)}`,
        502,
        "attachment_stage_failed",
      );
    }
    staged.push({ path: join(owner.root, rel), filename: a.filename, originalName: a.original_name, video });
  }

  // Transcripts still being made are copied into the workspace when they finish.
  const whenReady = opts.transcriptWhenReady ?? defaultTranscriptWhenReady;
  const later: string[] = [];
  for (const a of pendingVideos) {
    const rel = `chat-uploads/${threadId}/${safeStagedFilename({ id: `${a.id}-transcript`, filename: `${a.id}-transcript.md`, original_name: "transcript.md" })}`;
    later.push(join(owner.root, rel));
    void whenReady(a)
      .then(async (path) => { if (path) await stageFile(owner, rel, await readUpload(path)); })
      .catch((err) => console.error(`[sessions] couldn't copy the transcript for ${a.id} into the workspace:`, err));
  }
  return formatAttachmentsPrompt(text, staged, later, notes);
}

const TRANSCRIPT_WAIT_MS = 15_000;
const TRANSCRIPT_LATE_MS = 30 * 60 * 1000;

async function defaultTranscriptWhenReady(att: DbAttachment): Promise<string | null> {
  const { getRecordingTranscript } = await import("@/lib/recordings");
  const t = await getRecordingTranscript(att, { waitMs: TRANSCRIPT_LATE_MS });
  return t.status === "ready" && t.path ? t.path : null;
}

// Loaded lazily so this module stays light for tests and the CLI.
async function defaultTranscriptFor(att: DbAttachment): Promise<{ path: string; ready: boolean } | null> {
  const [{ isFeatureEnabled }, { getRecordingTranscript, recordingPaths }] = await Promise.all([import("@/lib/features"), import("@/lib/recordings")]);
  if (!isFeatureEnabled("chat.screen_record")) return null;
  const t = await getRecordingTranscript(att, { waitMs: TRANSCRIPT_WAIT_MS });
  if (t.status === "ready" && t.path) return { path: t.path, ready: true };
  return t.status === "processing" ? { path: recordingPaths(att).transcript, ready: false } : null;
}
