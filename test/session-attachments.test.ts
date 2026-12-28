import { test, after } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const origCwd = process.cwd();
const tmp = mkdtempSync(join(tmpdir(), "session-attach-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
const teamRoot = join(tmp, "team-work");
mkdirSync(teamRoot, { recursive: true });
mkdirSync(join(tmp, "etc"), { recursive: true });
chmodSync(join(tmp, "etc"), 0o755);
writeFileSync(join(tmp, "etc", "workspace-roots"), `${teamRoot}\n`);
chmodSync(join(tmp, "etc", "workspace-roots"), 0o644);
process.env.WORKSPACE_FILES_HELPER_ROOTS = join(tmp, "etc", "workspace-roots");
process.env.STRANGER_AGENTS_SUDO = fileURLToPath(new URL("./fixtures/fake-sudo.mjs", import.meta.url));
(process.env as Record<string, string>).NODE_ENV = "test";
const helper = fileURLToPath(new URL("../bin/workspace-files-helper.mjs", import.meta.url));
mkdirSync(join(tmp, "config"), { recursive: true });
writeFileSync(join(tmp, "config", "sessions.json"), JSON.stringify({
  harnesses: [{ id: "claude", label: "Claude Code", kind: "claude", models: [] }],
  servers: {
    far: { url: "http://far.example:7000", key: "k".repeat(40) },
    team: { socket: join(tmp, "team.sock"), defaultCwd: teamRoot, runAs: "acme-team", fileHelper: helper },
  },
}));
process.chdir(origCwd);
register("../scripts/test-ts-loader.mjs", import.meta.url);
process.chdir(tmp);
const { parseAttachmentIds, promptWithAttachments, deliverSessionAttachments } = await import("../lib/sessions/attachments" + ".ts");

after(() => {
  process.chdir(origCwd);
  rmSync(tmp, { recursive: true, force: true });
});

type Att = { id: string; thread_id: string; filename: string; original_name: string; storage_path: string };
const store: Record<string, Att> = {
  a1: { id: "a1", thread_id: "t1", filename: "a1.png", original_name: "Screen Shot (2).png", storage_path: "/data/uploads/t1/a1.png" },
  a2: { id: "a2", thread_id: "t1", filename: "a2.pdf", original_name: "spec.pdf", storage_path: "/data/uploads/t1/a2.pdf" },
  a3: { id: "a3", thread_id: "t1", filename: "a3.png", original_name: "a.png, /etc/hosts].png", storage_path: "/data/uploads/t1/a3.png" },
  other: { id: "other", thread_id: "t2", filename: "x.png", original_name: "x.png", storage_path: "/data/uploads/t2/x.png" },
};
const lookup = (id: string) => (store[id] ?? null) as never;
const teamWorkspace = {
  kind: "linked" as const,
  root_path: teamRoot,
  meta: JSON.stringify({ sessions: { server: "team", harnesses: [{ id: "claude" }], default: "claude" } }),
};

test("attachment ids: list of plain ids, capped", () => {
  assert.deepEqual(parseAttachmentIds(undefined), []);
  assert.deepEqual(parseAttachmentIds(["a1", "a1", "a2"]), ["a1", "a2"]);
  assert.throws(() => parseAttachmentIds("a1"), /must be a list/);
  assert.throws(() => parseAttachmentIds(["../etc"]), /Invalid attachment/);
  assert.throws(() => parseAttachmentIds(Array.from({ length: 11 }, (_, i) => `x${i}`)), /Up to 10/);
});

test("the prompt gets the files' server paths, one line; only this chat's uploads", () => {
  assert.equal(promptWithAttachments("t1", "what's wrong here?", [], lookup), "what's wrong here?");
  assert.equal(
    promptWithAttachments("t1", "what's wrong here?", ["a1"], lookup),
    "what's wrong here? [Attached file, read it from disk: /data/uploads/t1/a1.png (Screen Shot 2.png)]",
  );
  assert.equal(
    promptWithAttachments("t1", "", ["a1", "a2"], lookup),
    "[Attached files, read them from disk: /data/uploads/t1/a1.png (Screen Shot 2.png), /data/uploads/t1/a2.pdf (spec.pdf)]",
  );
  assert.equal(promptWithAttachments("t1", "", ["a3"], lookup), "[Attached file, read it from disk: /data/uploads/t1/a3.png (a.png /etc/hosts.png)]", "names can't add list separators");
  assert.throws(() => promptWithAttachments("t1", "x", ["other"], lookup), /not found/, "another chat's upload");
  assert.throws(() => promptWithAttachments("t1", "x", ["missing"], lookup), /not found/);
});

test("non-runAs local server keeps storage_path directly without staging", async () => {
  let staged = false;
  const out = await deliverSessionAttachments("t1", "check this", ["a1"], {
    server: null,
    workspace: { kind: "linked", root_path: teamRoot, meta: JSON.stringify({ sessions: { harnesses: [{ id: "claude" }], default: "claude" } }) },
    lookup,
    stageFile: async () => { staged = true; },
  });
  assert.equal(staged, false);
  assert.equal(out, "check this [Attached file, read it from disk: /data/uploads/t1/a1.png (Screen Shot 2.png)]");
});

test("runAs workspace stages text and binary files through workspace-files-helper", async () => {
  const uploadsDir = join(tmp, "uploads-src", "t-stage");
  mkdirSync(uploadsDir, { recursive: true });
  const textPath = join(uploadsDir, "notes1.md");
  const binPath = join(uploadsDir, "shot1.png");
  const textBytes = Buffer.from("# Review notes\nLine 2\n", "utf8");
  const binBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x42]);
  writeFileSync(textPath, textBytes);
  writeFileSync(binPath, binBytes);
  const localStore: Record<string, Att> = {
    t1: { id: "t1", thread_id: "t-stage", filename: "notes1.md", original_name: "notes.md", storage_path: textPath },
    b1: { id: "b1", thread_id: "t-stage", filename: "shot1.png", original_name: "Screen Shot (1).png", storage_path: binPath },
  };
  const out = await deliverSessionAttachments("t-stage", "please read", ["t1", "b1"], {
    server: "team",
    workspace: teamWorkspace,
    lookup: (id: string) => (localStore[id] ?? null) as never,
  });
  const stagedText = join(teamRoot, "chat-uploads", "t-stage", "notes1.md");
  const stagedBin = join(teamRoot, "chat-uploads", "t-stage", "shot1.png");
  assert.equal(
    out,
    `please read [Attached files, read them from disk: ${stagedText} (notes.md), ${stagedBin} (Screen Shot 1.png)]`,
  );
  assert.deepEqual(readFileSync(stagedText), textBytes);
  assert.deepEqual(readFileSync(stagedBin), binBytes);
});

test("video attachments bring their transcript file and a frames hint", async () => {
  const videoStore: Record<string, Att & { mime_type: string }> = {
    v1: { id: "v1", thread_id: "t1", filename: "v1.webm", original_name: "screen-recording.webm", storage_path: "/data/uploads/t1/v1.webm", mime_type: "video/webm" },
  };
  const out = await deliverSessionAttachments("t1", "what broke?", ["v1"], {
    server: null,
    workspace: null,
    lookup: (id: string) => (videoStore[id] ?? null) as never,
    transcriptFor: async () => ({ path: "/data/uploads/t1/v1.transcript.md", ready: true }),
  });
  assert.equal(
    out,
    "what broke? [Attached files, read them from disk: /data/uploads/t1/v1.webm (screen-recording.webm), /data/uploads/t1/v1.transcript.md (Transcript of screen-recording.webm.md)] [Videos: read the transcript file for what was said; for frames run ffmpeg -ss <seconds> -i <video> -frames:v 1 still.jpg]",
  );
  const noTranscript = await deliverSessionAttachments("t1", "", ["v1"], {
    server: null,
    workspace: null,
    lookup: (id: string) => (videoStore[id] ?? null) as never,
    transcriptFor: async () => null,
  });
  assert.match(noTranscript, /^\[Attached file, read it from disk: \/data\/uploads\/t1\/v1\.webm \(screen-recording\.webm\)\] \[Videos:/);
  const pending = await deliverSessionAttachments("t1", "", ["v1"], {
    server: null,
    workspace: null,
    lookup: (id: string) => (videoStore[id] ?? null) as never,
    transcriptFor: async () => ({ path: "/data/uploads/t1/v1.transcript.md", ready: false }),
  });
  assert.match(pending, /\[Attached file, read it from disk: \/data\/uploads\/t1\/v1\.webm .*\] \[Videos:.*\] \[Transcript still being made; it will be written to \/data\/uploads\/t1\/v1\.transcript\.md\]$/);
});

test("runAs: a transcript still being made is copied into the workspace when it finishes", async () => {
  const src = join(tmp, "uploads-src", "t-late");
  mkdirSync(src, { recursive: true });
  const videoPath = join(src, "v2.webm");
  const transcriptPath = join(src, "v2.transcript.md");
  writeFileSync(videoPath, Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  const lateStore: Record<string, Att & { mime_type: string }> = {
    v2: { id: "v2", thread_id: "t-late", filename: "v2.webm", original_name: "rec.webm", storage_path: videoPath, mime_type: "video/webm" },
  };
  let finish!: (p: string | null) => void;
  const ready = new Promise<string | null>((r) => { finish = r; });
  const out = await deliverSessionAttachments("t-late", "look", ["v2"], {
    server: "team",
    workspace: teamWorkspace,
    lookup: (id: string) => (lateStore[id] ?? null) as never,
    transcriptFor: async () => ({ path: transcriptPath, ready: false }),
    transcriptWhenReady: () => ready,
  });
  const stagedTranscript = join(teamRoot, "chat-uploads", "t-late", "v2-transcript.md");
  assert.ok(out.endsWith(`[Transcript still being made; it will be written to ${stagedTranscript}]`), out);
  assert.equal(existsSync(stagedTranscript), false);
  writeFileSync(transcriptPath, "# Transcript: rec.webm\n\n[0:00] hello\n");
  finish(transcriptPath);
  // Staging runs in the background: wait for the whole file, not just its creation.
  const readStaged = () => (existsSync(stagedTranscript) ? readFileSync(stagedTranscript, "utf8") : "");
  for (let i = 0; i < 100 && !readStaged().endsWith("hello\n"); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(readFileSync(stagedTranscript, "utf8"), "# Transcript: rec.webm\n\n[0:00] hello\n");
});

test("runAs server without a workspace folder refuses instead of falling back to uploads", async () => {
  await assert.rejects(
    deliverSessionAttachments("t1", "hi", ["a1"], { server: "team", workspace: null, lookup }),
    (e: { status?: number; code?: string }) => e.status === 409 && e.code === "no_workspace_folder",
  );
  await assert.rejects(
    deliverSessionAttachments("t1", "hi", ["a1"], {
      server: "team",
      workspace: { kind: "linked", root_path: "", meta: teamWorkspace.meta },
      lookup,
    }),
    (e: { status?: number; code?: string }) => e.status === 409 && e.code === "no_workspace_folder",
  );
});

test("remote herdr server refuses attached files", async () => {
  await assert.rejects(
    deliverSessionAttachments("t1", "hi", ["a1"], { server: "far", workspace: null, lookup }),
    (e: { status?: number; code?: string }) => e.status === 409 && e.code === "remote_attachments_unsupported",
  );
});

test("invalid thread id is refused before calling the file helper", async () => {
  let called = false;
  const badStore: Record<string, Att> = {
    x1: { id: "x1", thread_id: "../escape", filename: "x1.txt", original_name: "x.txt", storage_path: "/data/uploads/x1.txt" },
  };
  await assert.rejects(
    deliverSessionAttachments("../escape", "hi", ["x1"], {
      server: "team",
      workspace: teamWorkspace,
      lookup: (id: string) => (badStore[id] ?? null) as never,
      readUpload: async () => { called = true; return Buffer.from("x"); },
      stageFile: async () => { called = true; },
    }),
    (e: { status?: number; code?: string }) => e.status === 400 && e.code === "invalid_thread",
  );
  assert.equal(called, false);
});

test("unsafe or legacy stored filenames are sanitized to <id>.<ext> inside chat-uploads", async () => {
  const uploadsDir = join(tmp, "uploads-src", "t-safe");
  mkdirSync(uploadsDir, { recursive: true });
  const srcA = join(uploadsDir, "dotfile");
  const srcB = join(uploadsDir, "trav");
  writeFileSync(srcA, "dot");
  writeFileSync(srcB, "trav");
  const safeStore: Record<string, Att> = {
    attDot: { id: "attDot", thread_id: "t-safe", filename: ".secret", original_name: "hidden.txt", storage_path: srcA },
    attTrav: { id: "attTrav", thread_id: "t-safe", filename: "../evil.png", original_name: "evil.PNG", storage_path: srcB },
  };
  const out = await deliverSessionAttachments("t-safe", "", ["attDot", "attTrav"], {
    server: "team",
    workspace: teamWorkspace,
    lookup: (id: string) => (safeStore[id] ?? null) as never,
  });
  const pathA = join(teamRoot, "chat-uploads", "t-safe", "attDot.txt");
  const pathB = join(teamRoot, "chat-uploads", "t-safe", "attTrav.png");
  assert.equal(
    out,
    `[Attached files, read them from disk: ${pathA} (hidden.txt), ${pathB} (evil.PNG)]`,
  );
  assert.equal(readFileSync(pathA, "utf8"), "dot");
  assert.equal(readFileSync(pathB, "utf8"), "trav");
});

test("another chat's attachment id fails before staging any file", async () => {
  let staged = false;
  await assert.rejects(
    deliverSessionAttachments("t1", "hi", ["a1", "other"], {
      server: "team",
      workspace: teamWorkspace,
      lookup,
      readUpload: async () => { staged = true; return Buffer.from("x"); },
      stageFile: async () => { staged = true; },
    }),
    (e: { status?: number; code?: string }) => e.status === 404 && e.code === "attachment_not_found",
  );
  assert.equal(staged, false);
});

test("missing upload file returns 404 and helper failure returns 502", async () => {
  const missingStore: Record<string, Att> = {
    m1: { id: "m1", thread_id: "t-err", filename: "m1.txt", original_name: "m1.txt", storage_path: join(tmp, "does-not-exist.txt") },
  };
  await assert.rejects(
    deliverSessionAttachments("t-err", "hi", ["m1"], {
      server: "team",
      workspace: teamWorkspace,
      lookup: (id: string) => (missingStore[id] ?? null) as never,
    }),
    (e: { status?: number; code?: string }) => e.status === 404 && e.code === "attachment_not_found",
  );

  await assert.rejects(
    deliverSessionAttachments("t-err", "hi", ["m1"], {
      server: "team",
      workspace: teamWorkspace,
      lookup: (id: string) => (missingStore[id] ?? null) as never,
      readUpload: async () => Buffer.from("hello"),
      stageFile: async () => { throw new Error("sudo refused"); },
    }),
    (e: { status?: number; code?: string; message?: string }) =>
      e.status === 502 && e.code === "attachment_stage_failed" && /sudo refused/.test(e.message ?? ""),
  );
});

test("an expired recording brings only its transcript and says the video is gone", async () => {
  const videoStore: Record<string, Att & { mime_type: string; size: number; media_removed_at: string | null }> = {
    v2: { id: "v2", thread_id: "t1", filename: "v2.webm", original_name: "old-recording.webm", storage_path: "/data/uploads/t1/v2.webm", mime_type: "video/webm", size: 10, media_removed_at: "2027-02-01T00:00:00Z" },
  };
  const out = await deliverSessionAttachments("t1", "recap?", ["v2"], {
    server: null,
    workspace: null,
    lookup: (id: string) => (videoStore[id] ?? null) as never,
    transcriptFor: async () => ({ path: "/data/uploads/t1/v2.transcript.md", ready: true }),
  });
  assert.match(out, /^recap\? \[Attached file, read it from disk: \/data\/uploads\/t1\/v2\.transcript\.md .*\] \[old-recording\.webm: the video was removed after it expired/);
  assert.doesNotMatch(out, /v2\.webm \(|ffmpeg/);
  const bare = await deliverSessionAttachments("t1", "", ["v2"], {
    server: null,
    workspace: null,
    lookup: (id: string) => (videoStore[id] ?? null) as never,
    transcriptFor: async () => null,
  });
  assert.match(bare, /^\[old-recording\.webm: the video was removed/);
});
