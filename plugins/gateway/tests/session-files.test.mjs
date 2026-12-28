import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, stat, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SessionFileError, SessionFileStore } from "../src/session-bridge/session-files.mjs";

const session = { serverId: "srv-example", terminalId: "term-7", nativeSessionId: "native-42" };

async function fixture(t, options = {}) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "session-files-test-"));
  t.after(async () => {
    const { rm } = await import("node:fs/promises");
    await rm(temporary, { recursive: true, force: true });
  });
  return {
    temporary,
    root: path.join(temporary, "store"),
    store: new SessionFileStore({ root: path.join(temporary, "store"), ...options }),
  };
}

function attachment(providerFileId, filename, contents, mime = "text/plain") {
  return { providerFileId, filename, mime, buffer: Buffer.from(contents) };
}

test("stores private files atomically and recovers the manifest after restart", async (t) => {
  const { root, store } = await fixture(t);
  const result = await store.saveBatch({
    session,
    workspaceId: "workspace-a",
    attachments: [attachment("provider-1", "notes.txt", "hello")],
  });
  assert.equal(result.ok, true);
  assert.equal(result.files.length, 1);

  const resolved = await store.resolveInput({ session, handle: result.files[0].handle });
  assert.equal(await readFile(resolved.path, "utf8"), "hello");
  assert.equal((await stat(root)).mode & 0o777, 0o700);
  assert.equal((await stat(resolved.path)).mode & 0o777, 0o600);
  const sessionDir = path.dirname(path.dirname(resolved.path));
  const current = (await readFile(path.join(sessionDir, "CURRENT"), "utf8")).trim();
  const manifestPath = path.join(sessionDir, "generations", current, "manifest.json");
  assert.match(current, /^g-/);
  assert.equal((await stat(manifestPath)).mode & 0o777, 0o600);

  const restarted = new SessionFileStore({ root });
  const recovered = await restarted.readManifest({ session });
  assert.equal(recovered.inputs[0].providerFileId, "provider-1");
  assert.equal((await restarted.resolveInput({ session, handle: result.files[0].handle })).path, resolved.path);
});

test("native session ownership survives thread and workspace moves", async (t) => {
  const { store } = await fixture(t);
  const first = await store.saveBatch({
    session: { ...session, threadId: "thread-before" },
    workspaceId: "workspace-before",
    attachments: [attachment("same-provider-id", "same-name.txt", "one")],
  });
  const second = await store.saveBatch({
    session: { ...session, threadId: "thread-after" },
    workspaceId: "workspace-after",
    attachments: [attachment("same-provider-id", "same-name.txt", "two")],
  });
  assert.notEqual(first.files[0].handle, second.files[0].handle);
  const manifest = await store.readManifest({ session: { ...session, threadId: "unrelated" } });
  assert.equal(manifest.inputs.length, 2);
  const firstResolved = await store.resolveInput({ session, handle: first.files[0].handle });
  assert.equal(firstResolved.workspaceId, "workspace-before");
  assert.equal(await readFile(firstResolved.path, "utf8"), "one");
  await assert.rejects(
    store.resolveInput({ session: { ...session, nativeSessionId: "someone-else" }, handle: first.files[0].handle }),
    (error) => error instanceof SessionFileError && error.code === "UNKNOWN_HANDLE",
  );
});

test("sanitizes traversal filenames and hashes provider-controlled identifiers", async (t) => {
  const { root, store } = await fixture(t);
  const result = await store.saveBatch({
    session,
    workspaceId: "../../workspace",
    attachments: [attachment("../../provider", "../../outside.txt", "safe")],
  });
  const resolved = await store.resolveInput({ session, handle: result.files[0].handle });
  assert.equal(result.files[0].filename, "outside.txt");
  assert.equal(path.relative(root, resolved.path).startsWith(".."), false);
  assert.equal(await readFile(resolved.path, "utf8"), "safe");
});

test("rejects a whole invalid batch without publishing partial manifest entries", async (t) => {
  const { store } = await fixture(t, { maxFileBytes: 4, maxBatchBytes: 6 });
  const baseline = await store.saveBatch({
    session,
    workspaceId: "workspace-a",
    attachments: [attachment("baseline", "base.txt", "ok")],
  });
  assert.equal(baseline.ok, true);
  const before = await store.readManifest({ session });

  const rejected = await store.saveBatch({
    session,
    workspaceId: "workspace-a",
    attachments: [
      attachment("would-be-valid", "valid.txt", "yes"),
      attachment("too-large", "large.txt", "12345"),
      attachment("would-be-valid", "duplicate.txt", "x"),
    ],
  });
  assert.equal(rejected.ok, false);
  assert.deepEqual(new Set(rejected.failures.map((failure) => failure.code)), new Set(["FILE_TOO_LARGE", "PROVIDER_FILE_CONFLICT", "BATCH_TOO_LARGE"]));
  assert.deepEqual(await store.readManifest({ session }), before);
});

test("keeps immutable original paths stable without copying blobs into generations", async (t) => {
  const { temporary, store } = await fixture(t);
  const first = await store.saveBatch({
    session,
    workspaceId: "workspace-a",
    attachments: [attachment("provider-1", "first.txt", "one")],
  });
  const original = await store.resolveInput({ session, handle: first.files[0].handle });
  const sessionDir = path.dirname(path.dirname(original.path));
  assert.equal(path.dirname(original.path), path.join(sessionDir, "files"));

  await store.saveBatch({
    session,
    workspaceId: "workspace-a",
    attachments: [attachment("provider-2", "second.txt", "two")],
  });
  const allowedRoot = path.join(temporary, "agent-workspace-stable");
  await mkdir(allowedRoot);
  const artifact = path.join(allowedRoot, "artifact.txt");
  await writeFile(artifact, "artifact");
  await store.publishArtifact({ session, allowedRoot, filePath: artifact });

  const after = await store.resolveInput({ session, handle: first.files[0].handle });
  assert.equal(after.path, original.path);
  assert.equal(await readFile(after.path, "utf8"), "one");
  assert.equal((await readdir(path.join(sessionDir, "files"))).length, 2);
  for (const generation of await readdir(path.join(sessionDir, "generations"))) {
    if (generation.startsWith("g-")) assert.deepEqual(await readdir(path.join(sessionDir, "generations", generation)), ["manifest.json"]);
  }
});

test("caps long storage basenames while preserving bounded original filename metadata", async (t) => {
  const { store } = await fixture(t);
  const originalFilename = `${"a".repeat(995)}.txt`;
  const saved = await store.saveBatch({
    session,
    workspaceId: "workspace-a",
    attachments: [attachment("provider-long", originalFilename, "long")],
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.files[0].originalFilename, originalFilename);
  const resolved = await store.resolveInput({ session, handle: saved.files[0].handle });
  assert.ok(Buffer.byteLength(path.basename(resolved.path)) <= 245);

  const rejected = await store.saveBatch({
    session,
    workspaceId: "workspace-a",
    attachments: [attachment("provider-too-long", "b".repeat(1025), "no")],
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.failures[0].code, "INVALID_FILENAME");
});

test("same provider ID is idempotent for equal bytes and conflicts for changed bytes", async (t) => {
  const { store } = await fixture(t);
  const first = await store.saveBatch({
    session,
    workspaceId: "workspace-a",
    attachments: [attachment("stable-provider", "original.txt", "same")],
  });
  const original = await store.resolveInput({ session, handle: first.files[0].handle });
  const idempotent = await store.saveBatch({
    session,
    workspaceId: "workspace-a",
    attachments: [attachment("stable-provider", "renamed.txt", "same")],
  });
  assert.equal(idempotent.ok, true);
  assert.equal((await store.resolveInput({ session, handle: idempotent.files[0].handle })).path, original.path);
  assert.equal(idempotent.files[0].originalFilename, "original.txt");

  const before = await store.readManifest({ session });
  const conflict = await store.saveBatch({
    session,
    workspaceId: "workspace-a",
    attachments: [attachment("stable-provider", "original.txt", "changed")],
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.failures[0].code, "PROVIDER_FILE_CONFLICT");
  assert.deepEqual(await store.readManifest({ session }), before);
});

test("rejects symlink substitution for stored inputs", async (t) => {
  const { temporary, store } = await fixture(t);
  const saved = await store.saveBatch({
    session,
    workspaceId: "workspace-a",
    attachments: [attachment("provider-1", "notes.txt", "inside")],
  });
  const resolved = await store.resolveInput({ session, handle: saved.files[0].handle });
  const outside = path.join(temporary, "outside.txt");
  await writeFile(outside, "outside");
  await unlink(resolved.path);
  await symlink(outside, resolved.path);
  await assert.rejects(
    store.resolveInput({ session, handle: saved.files[0].handle }),
    (error) => error instanceof SessionFileError && error.code === "UNSAFE_PATH",
  );
});

test("detects same-UID in-place mutation before returning an input path", async (t) => {
  const { store } = await fixture(t);
  const saved = await store.saveBatch({
    session,
    workspaceId: "workspace-a",
    attachments: [attachment("provider-1", "notes.txt", "hello")],
  });
  const resolved = await store.resolveInput({ session, handle: saved.files[0].handle });
  await writeFile(resolved.path, "jello");
  await assert.rejects(
    store.resolveInput({ session, handle: saved.files[0].handle }),
    (error) => error instanceof SessionFileError && error.code === "CONTENT_CHANGED",
  );
});

test("rejects symlink substitution for the stored files directory", async (t) => {
  const { temporary, store } = await fixture(t);
  const saved = await store.saveBatch({
    session,
    workspaceId: "workspace-a",
    attachments: [attachment("provider-1", "notes.txt", "inside")],
  });
  const resolved = await store.resolveInput({ session, handle: saved.files[0].handle });
  const filesDir = path.dirname(resolved.path);
  const movedFiles = `${filesDir}-original`;
  const outsideDir = path.join(temporary, "outside-files");
  const { rename } = await import("node:fs/promises");
  await rename(filesDir, movedFiles);
  await mkdir(outsideDir);
  await symlink(outsideDir, filesDir);
  await assert.rejects(
    store.resolveInput({ session, handle: saved.files[0].handle }),
    (error) => error instanceof SessionFileError && error.code === "UNSAFE_PATH",
  );
});

test("rejects a symlinked configured store root", async (t) => {
  const { temporary } = await fixture(t);
  const target = path.join(temporary, "target");
  const linkedRoot = path.join(temporary, "linked-store");
  await mkdir(target);
  await symlink(target, linkedRoot);
  const store = new SessionFileStore({ root: linkedRoot });
  await assert.rejects(
    store.readManifest({ session }),
    (error) => error instanceof SessionFileError && error.code === "UNSAFE_PATH",
  );
});

test("rejects a symlink in a configured root ancestor before creating descendants", async (t) => {
  const { temporary } = await fixture(t);
  const target = path.join(temporary, "real-parent");
  const linkedParent = path.join(temporary, "linked-parent");
  const nestedRoot = path.join(linkedParent, "nested-store");
  await mkdir(target);
  await symlink(target, linkedParent);
  const store = new SessionFileStore({ root: nestedRoot });
  await assert.rejects(
    store.readManifest({ session }),
    (error) => error instanceof SessionFileError && error.code === "UNSAFE_PATH",
  );
  await assert.rejects(stat(path.join(target, "nested-store")), { code: "ENOENT" });
});

test("published output requires explicit publication and remains inside its allowed root", async (t) => {
  const { temporary, store } = await fixture(t);
  const allowedRoot = path.join(temporary, "agent-workspace");
  const outside = path.join(temporary, "outside.txt");
  await mkdir(allowedRoot);
  const artifact = path.join(allowedRoot, "report.txt");
  await writeFile(artifact, "report");
  await writeFile(outside, "secret");

  await assert.rejects(
    store.resolvePublishedArtifact({ session, handle: "output:not-published", allowedRoot }),
    (error) => error instanceof SessionFileError && error.code === "UNKNOWN_HANDLE",
  );
  await assert.rejects(
    store.publishArtifact({ session, allowedRoot, filePath: outside }),
    (error) => error instanceof SessionFileError && error.code === "UNSAFE_PATH",
  );

  const published = await store.publishArtifact({ session, allowedRoot, filePath: artifact });
  assert.match(published.handle, /^output:/);
  const resolved = await store.resolvePublishedArtifact({ session, handle: published.handle, allowedRoot });
  assert.equal(resolved.path, artifact);
  assert.equal(await readFile(resolved.path, "utf8"), "report");
  await assert.rejects(
    store.resolvePublishedArtifact({ session, handle: published.handle, allowedRoot: temporary }),
    (error) => error instanceof SessionFileError && error.code === "ROOT_MISMATCH",
  );
});
