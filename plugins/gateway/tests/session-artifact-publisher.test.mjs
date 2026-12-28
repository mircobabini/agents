import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createSessionArtifactPublisher, SessionArtifactPublisherError } from "../src/session-bridge/artifact-publisher.mjs";
import { SessionFileStore } from "../src/session-bridge/session-files.mjs";

const native = { serverId: "server-a", terminalId: "terminal-a", nativeSessionId: "session-a" };
const destination = { workspaceId: "TACME1", channelId: "DTHREAD1", threadTs: "1700000000.000001" };

function fixture({ maxUploadBytes = 1024, upload = null } = {}) {
  const stateRoot = mkdtempSync(path.join(os.tmpdir(), "session-publisher-"));
  chmodSync(stateRoot, 0o700);
  const fileStore = new SessionFileStore({ root: path.join(stateRoot, "files") });
  const uploads = [];
  const client = { files: { async uploadV2(input) {
    uploads.push(input);
    return upload ? upload(input) : { ok: true, files: [{ id: "FUPLOAD1" }] };
  } } };
  const publisher = createSessionArtifactPublisher({ stateRoot, fileStore, client, maxUploadBytes });
  return { stateRoot, fileStore, uploads, publisher, close: () => rmSync(stateRoot, { recursive: true, force: true }) };
}

test("describe creates a stable private per-native export directory", async () => {
  const state = fixture();
  const first = await state.publisher.describe({ native });
  const second = await state.publisher.describe({ native });
  assert.equal(first.directory, second.directory);
  assert.equal(path.dirname(first.directory), path.join(state.stateRoot, "exports"));
  assert.doesNotMatch(first.directory, /server-a|terminal-a|session-a/);
  const other = await state.publisher.describe({ native: { ...native, nativeSessionId: "session-b" } });
  assert.notEqual(other.directory, first.directory);
  state.close();
});

test("explicit publication registers ownership and uploads bounded original bytes to the pinned thread", async () => {
  const state = fixture();
  const { directory } = await state.publisher.describe({ native });
  writeFileSync(path.join(directory, "report.bin"), Buffer.from([0, 1, 2, 255]), { mode: 0o600 });
  const result = await state.publisher.publish({ native, filename: "report.bin", ...destination });
  assert.equal(result.status, "published");
  assert.match(result.handle, /^output:/);
  assert.deepEqual(result.upload, { ok: true, fileIds: ["FUPLOAD1"] });
  assert.equal(state.uploads.length, 1);
  assert.equal(state.uploads[0].channel_id, destination.channelId);
  assert.equal(state.uploads[0].thread_ts, destination.threadTs);
  assert.equal(state.uploads[0].file_uploads[0].filename, "report.bin");
  assert.deepEqual(state.uploads[0].file_uploads[0].file, Buffer.from([0, 1, 2, 255]));
  const artifact = await state.fileStore.resolvePublishedArtifact({ session: native, handle: result.handle, allowedRoot: directory });
  assert.equal(artifact.path, path.join(directory, "report.bin"));
  state.close();
});

test("rejects traversal, nested paths, public destinations, symlinks, directories, and oversized files", async () => {
  const state = fixture({ maxUploadBytes: 4 });
  const { directory } = await state.publisher.describe({ native });
  writeFileSync(path.join(directory, "real.txt"), "okay", { mode: 0o600 });
  writeFileSync(path.join(directory, "large.txt"), "large", { mode: 0o600 });
  mkdirSync(path.join(directory, "folder"), { mode: 0o700 });
  symlinkSync(path.join(directory, "real.txt"), path.join(directory, "link.txt"));

  for (const filename of ["../real.txt", "folder/real.txt", "/etc/passwd", "..", "folder", "link.txt", "large.txt"]) {
    await assert.rejects(() => state.publisher.publish({ native, filename, ...destination }),
      (error) => error instanceof SessionArtifactPublisherError);
  }
  await assert.rejects(() => state.publisher.publish({ native, filename: "real.txt",
    channelId: "CPUBLIC1", threadTs: destination.threadTs }), /canonical Slack DM thread/);
  assert.equal(state.uploads.length, 0);
  state.close();
});

test("an ambiguous Slack upload is returned as uncertain and is never retried internally", async () => {
  let attempts = 0;
  const state = fixture({ upload: async () => { attempts += 1; throw new Error("socket closed after send"); } });
  const { directory } = await state.publisher.describe({ native });
  writeFileSync(path.join(directory, "answer.txt"), "answer", { mode: 0o600 });
  const result = await state.publisher.publish({ native, filename: "answer.txt", ...destination });
  assert.equal(result.status, "uncertain");
  assert.equal(result.reason, "upload_outcome_unknown");
  assert.match(result.handle, /^output:/);
  assert.equal(attempts, 1);
  state.close();
});

test("rejects a symlinked or non-private configured state root", async () => {
  const parent = mkdtempSync(path.join(os.tmpdir(), "session-publisher-root-"));
  const target = path.join(parent, "target");
  const linked = path.join(parent, "linked");
  mkdirSync(target, { mode: 0o700 });
  symlinkSync(target, linked);
  const fileStore = new SessionFileStore({ root: path.join(target, "files") });
  const client = { files: { async uploadV2() { throw new Error("must not upload"); } } };
  const linkedPublisher = createSessionArtifactPublisher({ stateRoot: linked, fileStore, client });
  await assert.rejects(() => linkedPublisher.describe({ native }), /canonical, private, and non-symlinked/);
  chmodSync(target, 0o755);
  const publicPublisher = createSessionArtifactPublisher({ stateRoot: target, fileStore, client });
  await assert.rejects(() => publicPublisher.describe({ native }), /canonical, private, and non-symlinked/);
  rmSync(parent, { recursive: true, force: true });
});
