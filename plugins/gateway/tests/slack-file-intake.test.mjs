import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { processSlackFiles } = await import('../src/platforms/slack/file-download.js');
const { formatFilesBlock } = await import('../src/runtime/file-intake.js');
const { fetchThreadHistory } = await import('../src/platforms/slack/helpers.js');
const { checkPdftotext } = await import('../src/runtime/document-extract.js');
const { minimalPdf } = await import('./fixtures/minimal-pdf.mjs');
const { buildDocx } = await import('./fixtures/docx.mjs');
const { sampleLegacyDoc, SAMPLE_DOC_TEXT } = await import('./fixtures/legacy-doc.mjs');

// Slack Connect delivers this shape in the real-time event: id and timestamps
// only, no name, no mimetype, no url_private.
const REDACTED_STUB = { id: 'F0REDACTED1', created: 1788166902, timestamp: 1788166902 };

function stubFetch(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return () => { globalThis.fetch = original; };
}

function filesInfoResponse(body, status = 200) {
  return { ok: status === 200, status, statusText: 'OK', json: async () => body };
}

test('a metadata-stripped file is hydrated via files.info and then downloaded', async () => {
  const saveRoot = await mkdtemp(join(tmpdir(), 'slack-file-intake-'));
  const calls = [];
  const restore = stubFetch(async (url) => {
    calls.push(String(url));
    if (String(url).includes('files.info')) {
      return filesInfoResponse({
        ok: true,
        file: {
          id: 'F0REDACTED1',
          name: 'weekly.txt',
          mimetype: 'text/plain',
          size: 11,
          file_access: 'visible',
          url_private_download: 'https://files.slack.com/files-pri/T1-F0REDACTED1/download/weekly.txt',
        },
      });
    }
    return { ok: true, status: 200, statusText: 'OK', arrayBuffer: async () => new TextEncoder().encode('hello world').buffer };
  });

  try {
    const result = await processSlackFiles({
      files: [REDACTED_STUB],
      botToken: 'xoxb-test',
      workspace: 'ws',
      threadTs: 't1',
      saveAllowed: true,
      saveRoot,
    });

    assert.deepEqual(result.notes, []);
    assert.match(result.inlineText, /hello world/);
    assert.equal(result.savedFiles.length, 1);
    assert.equal(result.savedFiles[0].name, 'weekly.txt');
    assert.ok(calls.some((u) => u.includes('files.info?file=F0REDACTED1')));
  } finally {
    restore();
  }
});

test('a hydrated file that still has no URL reports the reason, not "unnamed"', async () => {
  const restore = stubFetch(async () => filesInfoResponse({
    ok: true,
    file: { id: 'F0REDACTED1', name: 'locked.pdf', mimetype: 'application/pdf', file_access: 'check_file_info' },
  }));

  try {
    const result = await processSlackFiles({ files: [REDACTED_STUB], botToken: 'xoxb-test' });

    assert.equal(result.savedFiles.length, 0);
    assert.equal(result.notes.length, 1);
    assert.match(result.notes[0], /locked\.pdf/);
    assert.match(result.notes[0], /F0REDACTED1/);
    assert.match(result.notes[0], /file_access=check_file_info/);
    // The note must not promise a retrieval path the gateway does not have.
    assert.doesNotMatch(result.notes[0], /fetch it by file id/);
  } finally {
    restore();
  }
});

test('a failed files.info names the file id instead of dropping the file silently', async () => {
  const restore = stubFetch(async () => filesInfoResponse({ ok: false, error: 'file_not_found' }));

  try {
    const result = await processSlackFiles({ files: [REDACTED_STUB], botToken: 'xoxb-test' });

    assert.equal(result.notes.length, 1);
    assert.match(result.notes[0], /F0REDACTED1/);
    assert.match(result.notes[0], /file_not_found/);
  } finally {
    restore();
  }
});

test('a non-JSON files.info body does not report a bare "HTTP 200"', async () => {
  const restore = stubFetch(async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => { throw new SyntaxError('Unexpected token <'); },
  }));

  try {
    const result = await processSlackFiles({ files: [REDACTED_STUB], botToken: 'xoxb-test' });

    assert.equal(result.notes.length, 1);
    assert.match(result.notes[0], /unparseable response/);
  } finally {
    restore();
  }
});

test('hydration is skipped when a URL is already present', async () => {
  let filesInfoCalls = 0;
  const restore = stubFetch(async (url) => {
    if (String(url).includes('files.info')) filesInfoCalls += 1;
    return { ok: true, status: 200, statusText: 'OK', arrayBuffer: async () => new TextEncoder().encode('abc').buffer };
  });

  try {
    const result = await processSlackFiles({
      files: [{ id: 'F1', name: 'a.txt', mimetype: 'text/plain', size: 3, url_private: 'https://files.slack.com/a.txt' }],
      botToken: 'xoxb-test',
    });

    assert.equal(filesInfoCalls, 0);
    assert.match(result.inlineText, /abc/);
  } finally {
    restore();
  }
});

test('thread history names non-image attachments on earlier messages', async () => {
  const withPdf = {
    ts: '100.000',
    user: 'U_ALEX',
    text: 'newsletter is drafted here',
    files: [{ id: 'F_PDF', name: 'Newsletter.pdf', mimetype: 'application/pdf', url_private: 'https://files.slack.com/n.pdf' }],
  };
  const trigger = { ts: '101.000', user: 'U_ALEX', text: 'what subject line?' };
  const client = { conversations: { replies: async () => ({ messages: [withPdf, trigger] }) } };

  const history = await fetchThreadHistory(client, { channel: 'C1', thread_ts: '100.000', ts: '101.000' }, 'U_BOT');

  assert.equal(history.length, 1);
  assert.match(history[0].content, /newsletter is drafted here/);
  assert.match(history[0].content, /Newsletter\.pdf/);
  assert.match(history[0].content, /application\/pdf/);
  assert.match(history[0].content, /F_PDF/);
});

test('thread history names an image whose URL Slack stripped rather than dropping it', async () => {
  const stripped = {
    ts: '100.000',
    user: 'U_ALEX',
    text: '',
    files: [{ id: 'F_IMG', name: 'shot.png', mimetype: 'image/png' }],
  };
  const trigger = { ts: '101.000', user: 'U_ALEX', text: 'see above' };
  const client = { conversations: { replies: async () => ({ messages: [stripped, trigger] }) } };

  const history = await fetchThreadHistory(client, { channel: 'C1', thread_ts: '100.000', ts: '101.000' }, 'U_BOT');

  assert.equal(history.length, 1);
  assert.equal(history[0].imageFiles.length, 0);
  assert.match(history[0].content, /shot\.png/);
});

test('an image that is passed to the model is not also named as an attachment', async () => {
  const withImage = {
    ts: '100.000',
    user: 'U_ALEX',
    text: 'look',
    files: [{ id: 'F_IMG', name: 'shot.png', mimetype: 'image/png', url_private: 'https://files.slack.com/s.png' }],
  };
  const trigger = { ts: '101.000', user: 'U_ALEX', text: 'see above' };
  const client = { conversations: { replies: async () => ({ messages: [withImage, trigger] }) } };

  const history = await fetchThreadHistory(client, { channel: 'C1', thread_ts: '100.000', ts: '101.000' }, 'U_BOT');

  assert.equal(history[0].imageFiles.length, 1);
  assert.equal(history[0].content, 'look');
  assert.doesNotMatch(history[0].content, /Files attached/);
});

test('a PDF is text-inlined for a user who may not save files, and is not written to disk', { skip: !(await checkPdftotext()) && 'pdftotext not installed' }, async () => {
  const saveRoot = await mkdtemp(join(tmpdir(), 'slack-file-intake-'));
  const pdf = minimalPdf('Quarterly plan alpha');
  const restore = stubFetch(async () => ({ ok: true, status: 200, statusText: 'OK', arrayBuffer: async () => pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.length) }));

  try {
    const result = await processSlackFiles({
      files: [{ id: 'F1', name: 'plan.pdf', mimetype: 'application/pdf', size: pdf.length, url_private_download: 'https://files.example.test/plan.pdf' }],
      botToken: 'xoxb-test',
      saveAllowed: false,
      saveRoot,
    });

    assert.match(result.inlineText, /--- Attached PDF: plan\.pdf ---\nQuarterly plan alpha/);
    assert.deepEqual(result.savedFiles, []);
    assert.deepEqual(result.notes, []);
  } finally {
    restore();
  }
});

function bufferResponse(buf) {
  return { ok: true, status: 200, statusText: 'OK', arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) };
}

async function ingestOne({ name, mimetype, body, saveAllowed }) {
  const saveRoot = await mkdtemp(join(tmpdir(), 'slack-file-intake-'));
  const restore = stubFetch(async () => bufferResponse(body));
  try {
    return await processSlackFiles({
      files: [{ id: 'F1', name, mimetype, size: body.length, url_private_download: `https://files.example.test/${name}` }],
      botToken: 'xoxb-test',
      saveAllowed,
      saveRoot,
    });
  } finally {
    restore();
  }
}

for (const saveAllowed of [false, true]) {
  test(`a .pdf without PDF magic bytes is not inlined as text (saveAllowed=${saveAllowed})`, async () => {
    const result = await ingestOne({ name: 'report.pdf', mimetype: 'application/pdf', body: Buffer.from('not really a pdf \u0000\u0001 binary'), saveAllowed });
    assert.equal(result.inlineText, null);
    assert.equal(result.notes.length, 1);
    assert.match(result.notes[0], /report\.pdf .*not a readable PDF/);
    if (saveAllowed) {
      assert.match(result.notes[0], /read it from the saved path below with your file tools/);
      assert.doesNotMatch(result.notes[0], /not available to you/);
      assert.equal(result.savedFiles.length, 1);
    } else {
      assert.match(result.notes[0], /its content is not available to you/);
      assert.doesNotMatch(result.notes[0], /saved path/);
      assert.deepEqual(result.savedFiles, []);
    }
  });
}

test('a PDF over the extraction cap gets a note without running the extractor', async () => {
  const big = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(21 * 1024 * 1024)]);
  const result = await ingestOne({ name: 'huge.pdf', mimetype: 'application/pdf', body: big, saveAllowed: false });
  assert.equal(result.inlineText, null);
  assert.match(result.notes[0], /huge\.pdf .*over the 20\.0 MB text-extraction cap, text not inlined; its content is not available to you/);
});

test('over-budget text and unreadable binaries point save-allowed users at the saved copy', async () => {
  const big = Buffer.from('x'.repeat(150 * 1024));
  const files = ['a.txt', 'b.txt', 'c.txt', 'd.txt'].map((name) => ({ id: name, name, mimetype: 'text/plain', size: big.length, url_private_download: `https://files.example.test/${name}` }));
  files.push({ id: 'z', name: 'archive.zip', mimetype: 'application/zip', size: 3, url_private_download: 'https://files.example.test/archive.zip' });
  for (const saveAllowed of [true, false]) {
    const saveRoot = await mkdtemp(join(tmpdir(), 'slack-file-intake-'));
    const restore = stubFetch(async (url) => bufferResponse(String(url).endsWith('.zip') ? Buffer.from('zip') : big));
    try {
      const result = await processSlackFiles({ files, botToken: 'xoxb-test', saveAllowed, saveRoot });
      const overBudget = result.notes.find((n) => n.includes('d.txt'));
      const archive = result.notes.find((n) => n.includes('archive.zip'));
      assert.match(overBudget, /over inline budget, not inlined/);
      if (saveAllowed) {
        for (const note of [overBudget, archive]) {
          assert.match(note, /read it from the saved path below with your file tools/);
          assert.doesNotMatch(note, /not available to you/);
        }
      } else {
        for (const note of [overBudget, archive]) {
          assert.match(note, /its content is not available to you/);
          assert.doesNotMatch(note, /saved path/);
        }
      }
    } finally {
      restore();
    }
  }
});

test('formatFilesBlock renders saved paths and notes together', () => {
  const block = formatFilesBlock({
    inlineText: null,
    savedFiles: [{ name: 'a.zip', mimetype: 'application/zip', sizeBytes: 2048, path: '/tmp/a.zip' }],
    notes: ['[Attached file: a.zip (application/zip, 2.0 KB) — saved to disk]'],
  });

  assert.match(block, /a\.zip/);
  assert.match(block, /\/tmp\/a\.zip/);
  assert.match(block, /saved to disk/);
});

test('an image with a URL but no id is not both inlined and named', async () => {
  const noId = {
    ts: '100.000',
    user: 'U_A',
    text: 'look',
    files: [{ name: 'shot.png', mimetype: 'image/png', url_private: 'https://files.slack.com/s.png' }],
  };
  const trigger = { ts: '101.000', user: 'U_A', text: 'see above' };
  const client = { conversations: { replies: async () => ({ messages: [noId, trigger] }) } };

  const history = await fetchThreadHistory(client, { channel: 'C1', thread_ts: '100.000', ts: '101.000' }, 'U_BOT');

  assert.equal(history[0].imageFiles.length, 1);
  assert.doesNotMatch(history[0].content, /Files attached/);
});

test('downloads send the bot token and image detection uses the mimetype only', async () => {
  const seen = [];
  const restore = stubFetch(async (url, opts) => {
    seen.push(opts?.headers?.Authorization);
    return { ok: true, status: 200, statusText: 'OK', arrayBuffer: async () => new TextEncoder().encode('bytes').buffer };
  });
  try {
    const result = await processSlackFiles({
      files: [{ id: 'F1', name: 'pic.png', mimetype: 'application/octet-stream', size: 5, url_private: 'https://files.example.com/pic.png' }],
      botToken: 'xoxb-test',
    });
    assert.deepEqual(seen, ['Bearer xoxb-test']);
    assert.deepEqual(result.images, []);
    assert.deepEqual(result.notes, ['[Attached file: pic.png (application/octet-stream, 5 B) — this format cannot be inlined, so its content is not available to you: say so plainly and do not describe or guess it; sending it again will not help]']);
  } finally {
    restore();
  }
});

// The Slack platform modules are wired by hand, so a moved constant can leave a
// live reference with no import. Nothing else in the suite executes those lines.
test('slack platform modules have no undefined identifiers', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);

  const config = `export default [{
    files: ["**/*.js"],
    languageOptions: { ecmaVersion: 2023, sourceType: "module", globals: ${JSON.stringify(
      Object.fromEntries(['console','process','Buffer','fetch','URL','URLSearchParams','setTimeout','clearTimeout',
        'setInterval','clearInterval','setImmediate','AbortSignal','AbortController','TextEncoder','TextDecoder',
        'structuredClone','globalThis','Response','Request','Headers','FormData','Blob','crypto']
        .map((g) => [g, 'readonly'])),
    )} },
    rules: { "no-undef": "error" },
  }];`;

  const { writeFile, mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'noundef-'));
  const configPath = join(dir, 'eslint.config.mjs');
  await writeFile(configPath, config);

  try {
    await run('npx', ['eslint', '--no-config-lookup', '--config', configPath, 'src/platforms/slack/'],
      { cwd: process.cwd(), timeout: 120000 });
  } catch (err) {
    assert.fail(`no-undef violations in src/platforms/slack/:\n${err.stdout || err.message}`);
  }
});

for (const saveAllowed of [true, false]) {
  test(`a DOCX attachment is text-extracted and inlined like a PDF (saveAllowed=${saveAllowed})`, async () => {
    const docx = buildDocx('<w:p><w:r><w:t>Quarterly plan alpha</w:t></w:r></w:p>');
    const result = await ingestOne({ name: 'plan.docx', mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', body: docx, saveAllowed });
    assert.match(result.inlineText, /--- Attached DOCX: plan\.docx ---\nQuarterly plan alpha\n--- End of plan\.docx ---/);
    assert.deepEqual(result.notes, []);
    assert.equal(result.savedFiles.length, saveAllowed ? 1 : 0);
  });

  test(`a legacy .doc attachment is text-extracted and inlined like a DOCX (saveAllowed=${saveAllowed})`, async () => {
    const result = await ingestOne({ name: 'notes.doc', mimetype: 'application/msword', body: sampleLegacyDoc(), saveAllowed });
    assert.equal(result.inlineText, `--- Attached DOC: notes.doc ---\n${SAMPLE_DOC_TEXT}\n--- End of notes.doc ---`);
    assert.deepEqual(result.notes, []);
    assert.equal(result.savedFiles.length, saveAllowed ? 1 : 0);
  });

  test(`a .doc that is not a Word file gets a note, not raw bytes (saveAllowed=${saveAllowed})`, async () => {
    const result = await ingestOne({ name: 'notes.doc', mimetype: 'application/msword', body: Buffer.from('<html><body>Sign in to continue</body></html>'), saveAllowed });
    assert.equal(result.inlineText, null);
    assert.equal(result.notes.length, 1);
    assert.match(result.notes[0], /^\[Attached DOC: notes\.doc .*text extraction failed: not a legacy Word document \(no OLE header\); text not inlined/);
  });
}
