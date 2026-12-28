import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSessionAttachmentIntake } from '../src/platforms/slack/session-attachments.js';
import { SessionFileStore } from '../src/session-bridge/session-files.mjs';

function fixture({ file = {}, fetchImpl } = {}) {
  const calls = [];
  const options = {
    workspaceId: 'TTEST', botToken: 'synthetic-token',
    client: { files: { info: async ({ file: id }) => ({ ok: true, file: { id, size: 3, name: 'original.png', mimetype: 'image/png', url_private: 'https://files.slack.com/files-pri/example', ...file } }) } },
    store: {
      async saveBatch(input) { calls.push(input); return { ok: true, files: [{ handle: 'input:example' }] }; },
      async resolveInput() { return { path: '/example/original.png', originalFilename: 'original.png', filename: 'original.png', mime: 'image/png', handle: 'input:example' }; },
    },
    fetchImpl: fetchImpl ?? (async (url, init) => { calls.push({ url, init }); return new Response('abc'); }),
  };
  return { intake: createSessionAttachmentIntake(options), calls };
}
const input = { native: { serverId: 'server', terminalId: 'terminal', nativeSessionId: 'native' }, workspaceId: 'TTEST', files: [{ providerFileId: 'FTEST' }] };

test('authorized callback preserves original bytes and native-owned image path', async () => {
  const { intake, calls } = fixture();
  const files = await intake(input);
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer synthetic-token');
  assert.equal(calls[1].attachments[0].buffer.toString(), 'abc');
  assert.deepEqual(calls[1].session, input.native);
  assert.equal(files[0].type, 'image');
  assert.equal(files[0].path, '/example/original.png');
  assert.doesNotMatch(JSON.stringify(files), /synthetic-token/);
});

test('workspace mismatch and non-Slack download origins never fetch or persist', async () => {
  const wrongWorkspace = fixture();
  await assert.rejects(wrongWorkspace.intake({ ...input, workspaceId: 'TOTHER' }), /workspace/);
  assert.equal(wrongWorkspace.calls.length, 0);
  for (const url of ['http://files.slack.com/file', 'https://files.slack.com.example.org/file', 'https://user:pass@files.slack.com/file', 'https://127.0.0.1/file']) {
    const f = fixture({ file: { url_private: url } });
    await assert.rejects(f.intake(input), /origin/);
    assert.equal(f.calls.length, 0);
  }
});

test('size mismatches, external files and failed downloads never publish a manifest', async () => {
  for (const change of [{ size: 4 }, { is_external: true }, { size: 30 * 1024 * 1024 }]) {
    const f = fixture({ file: change });
    await assert.rejects(f.intake(input));
    assert.ok(f.calls.every((x) => !x.attachments));
  }
  const f = fixture({ fetchImpl: async () => new Response('redirect', { status: 302 }) });
  await assert.rejects(f.intake(input), /download/);
  assert.equal(f.calls.length, 0);
});

function streamingResponse(chunks, { contentLength, close = true } = {}) {
  let cancelled = false;
  let index = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (index >= chunks.length) {
        if (close) controller.close();
        return;
      }
      controller.enqueue(Buffer.from(chunks[index++]));
    },
    cancel() { cancelled = true; },
  });
  const response = new Response(body, {
    headers: contentLength === undefined ? {} : { 'content-length': String(contentLength) },
  });
  return { response, wasCancelled: () => cancelled };
}

test('streaming downloads enforce the limit without Content-Length and accept the exact maximum', async () => {
  const overrun = streamingResponse(['ab', 'cd'], { close: false });
  const tooLarge = createSessionAttachmentIntake({
    workspaceId: 'TTEST',
    botToken: 'synthetic-token',
    client: { files: { info: async ({ file: id }) => ({ ok: true, file: { id, size: 3, name: 'x.bin', mimetype: 'application/octet-stream', url_private: 'https://files.slack.com/x' } }) } },
    store: { async saveBatch() { throw new Error('must not store'); } },
    maxFileBytes: 3,
    maxBatchBytes: 3,
    fetchImpl: async () => overrun.response,
  });
  await assert.rejects(tooLarge(input), /size limit/);
  assert.equal(overrun.wasCancelled(), true);

  const exact = streamingResponse(['a', 'bc'], { contentLength: 3 });
  let saved;
  const valid = createSessionAttachmentIntake({
    workspaceId: 'TTEST',
    botToken: 'synthetic-token',
    client: { files: { info: async ({ file: id }) => ({ ok: true, file: { id, size: 3, name: 'x.bin', mimetype: 'application/octet-stream', url_private: 'https://files.slack.com/x' } }) } },
    store: {
      async saveBatch(value) { saved = value; return { ok: true, files: [{ handle: 'input:x' }] }; },
      async resolveInput() { return { path: '/native/x.bin', originalFilename: 'x.bin', filename: 'x.bin', mime: 'application/octet-stream', handle: 'input:x' }; },
    },
    maxFileBytes: 3,
    maxBatchBytes: 3,
    fetchImpl: async () => exact.response,
  });
  const output = await valid(input);
  assert.equal(saved.attachments[0].buffer.toString(), 'abc');
  assert.equal(output[0].type, 'file');
});

test('metadata identity mismatch, duplicates, and metadata timeouts fail before download or store', async () => {
  const wrongId = fixture({ file: { id: 'FOTHER' } });
  await assert.rejects(wrongId.intake(input), /unavailable/);
  assert.equal(wrongId.calls.length, 0);

  let infoCalls = 0;
  let fetchCalls = 0;
  const duplicateIntake = createSessionAttachmentIntake({
    workspaceId: 'TTEST', botToken: 'synthetic-token',
    client: { files: { info: async () => { infoCalls += 1; } } },
    store: { async saveBatch() { throw new Error('must not store'); } },
    fetchImpl: async () => { fetchCalls += 1; },
  });
  await assert.rejects(duplicateIntake({
    ...input,
    files: [{ providerFileId: 'FDUP' }, { providerFileId: 'FDUP' }],
  }), /Duplicate/);
  assert.equal(infoCalls, 0);
  assert.equal(fetchCalls, 0);

  const timeoutIntake = createSessionAttachmentIntake({
    workspaceId: 'TTEST', botToken: 'synthetic-token', timeoutMs: 5,
    client: { files: { info: async () => new Promise(() => {}) } },
    store: { async saveBatch() { throw new Error('must not store'); } },
    fetchImpl: async () => { throw new Error('must not fetch'); },
  });
  await assert.rejects(timeoutIntake(input), /timed out/);
});

async function allFileContents(root) {
  const output = [];
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(target);
      else if (entry.isFile()) output.push(await readFile(target));
    }
  }
  await visit(root);
  return Buffer.concat(output).toString('utf8');
}

test('real native store is idempotent, contained, atomic across a failed batch, and credential-free', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-attachment-intake-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new SessionFileStore({ root, maxFileBytes: 16, maxBatchBytes: 32 });
  const metadata = new Map([
    ['FONE', { size: 3, name: '../../original.txt', mimetype: 'text/plain', url_private: 'https://files.slack.com/private-one' }],
    ['FTWO', { size: 3, name: 'second.bin', mimetype: 'application/octet-stream', url_private: 'https://files.slack.com/private-two' }],
    ['FBAD', { size: 3, name: 'bad.bin', mimetype: 'application/octet-stream', url_private: 'https://outside.invalid/private' }],
  ]);
  const client = { files: { info: async ({ file }) => ({ ok: true, file: { id: file, ...metadata.get(file) } }) } };
  const intake = createSessionAttachmentIntake({
    client,
    botToken: 'never-persist-this-token',
    workspaceId: 'TTEST',
    store,
    maxFileBytes: 16,
    maxBatchBytes: 32,
    fetchImpl: async (url) => new Response(url.includes('private-two') ? 'two' : 'one'),
  });
  const firstInput = { ...input, files: [{ providerFileId: 'FONE' }] };
  const first = await intake(firstInput);
  const replay = await intake(firstInput);
  assert.equal(replay[0].handle, first[0].handle);
  assert.equal(replay[0].path, first[0].path);
  assert.equal(first[0].mime, 'text/plain');
  assert.equal(first[0].type, 'file');
  assert.equal(path.relative(root, first[0].path).startsWith('..'), false);
  assert.match(path.basename(first[0].path), /^[a-f0-9]{64}-original\.txt$/);
  assert.equal(first[0].name, 'original.txt');

  await assert.rejects(intake({
    ...input,
    files: [{ providerFileId: 'FTWO' }, { providerFileId: 'FBAD' }],
  }), /origin/);
  const manifest = await store.readManifest({ session: input.native });
  assert.equal(manifest.inputs.length, 1);
  assert.equal(manifest.inputs[0].providerFileId, 'FONE');
  assert.equal((await readFile(first[0].path)).toString(), 'one');

  const persisted = await allFileContents(root);
  assert.doesNotMatch(persisted, /never-persist-this-token|files\.slack\.com|outside\.invalid|private-one|private-two/);
});

test('invalid MIME metadata fails before download or manifest publication', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-attachment-mime-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new SessionFileStore({ root });
  const intake = createSessionAttachmentIntake({
    workspaceId: 'TTEST', botToken: 'synthetic-token', store,
    client: { files: { info: async ({ file: id }) => ({ ok: true, file: { id, size: 3, name: 'x.txt', mimetype: 'text/plain\nmalicious', url_private: 'https://files.slack.com/x' } }) } },
    fetchImpl: async () => { throw new Error('must not download invalid metadata'); },
  });
  await assert.rejects(intake(input), /MIME/);
  assert.equal((await store.readManifest({ session: input.native })).inputs.length, 0);
});
