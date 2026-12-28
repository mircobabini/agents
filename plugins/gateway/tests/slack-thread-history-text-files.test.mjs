import test from 'node:test';
import assert from 'node:assert/strict';

const { fetchThreadHistory, attachThreadTextFiles } = await import('../src/platforms/slack/helpers.js');
const { checkPdftotext } = await import('../src/runtime/document-extract.js');
const { minimalPdf } = await import('./fixtures/minimal-pdf.mjs');
const { sampleLegacyDoc, SAMPLE_DOC_TEXT } = await import('./fixtures/legacy-doc.mjs');
const { buildDocx } = await import('./fixtures/docx.mjs');

const HAS_PDFTOTEXT = await checkPdftotext();
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const PARENT = { ts: '100.000', user: 'U_ALEX', text: 'weekly numbers below' };

function slackClient(messages) {
  return {
    conversations: {
      replies: async () => ({ messages: [PARENT, ...messages] }),
    },
    users: {
      info: async ({ user }) => ({ user: { id: user, real_name: user === 'U_ALEX' ? 'Alex' : 'Sam', is_bot: false } }),
    },
  };
}

function textFile(id, name, body, extra = {}) {
  return {
    id,
    name,
    mimetype: 'text/plain',
    size: Buffer.byteLength(body),
    url_private_download: `https://files.example.test/${id}/${name}`,
    ...extra,
  };
}

function stubFetch(t, bodies) {
  const originalFetch = global.fetch;
  const calls = [];
  t.after(() => { global.fetch = originalFetch; });
  global.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), auth: opts.headers?.Authorization || null });
    if (!(String(url) in bodies)) throw new Error(`unexpected fetch ${url}`);
    const body = bodies[String(url)];
    if (body instanceof Error) throw body;
    return new Response(body, { status: 200 });
  };
  return calls;
}

async function historyFor(t, files, bodies, opts = {}) {
  const calls = stubFetch(t, bodies);
  const filePost = { ts: '101.000', user: 'U_ALEX', text: '', files };
  const trigger = { ts: '102.000', user: 'U_SAM', text: 'what is on row 40 of that table?' };
  const event = { channel: 'C_TEST_001', thread_ts: '100.000', ts: '102.000' };
  const history = await fetchThreadHistory(slackClient([filePost, trigger]), event, 'U_BOT');
  await attachThreadTextFiles(history, { botToken: 'xoxb-test', ...opts });
  return { history, calls, fileEntry: history.find((entry) => entry.ts === '101.000') };
}

test('thread history inlines the contents of a table posted earlier in the thread', async (t) => {
  const rows = Array.from({ length: 60 }, (_, i) => `row-${i + 1}\tvalue ${i + 1}`).join('\n');
  const file = textFile('F_TEST_TSV', 'numbers.tsv', rows, { mimetype: 'text/tab-separated-values', filetype: 'tsv' });
  const { fileEntry, calls } = await historyFor(t, [file], { [file.url_private_download]: rows });

  assert.ok(fileEntry, 'file-only message stays in history');
  assert.match(fileEntry.content, /numbers\.tsv/);
  assert.match(fileEntry.content, /--- Attached file: numbers\.tsv ---/);
  assert.match(fileEntry.content, /row-40\tvalue 40/);
  assert.doesNotMatch(fileEntry.content, /truncated/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].auth, 'Bearer xoxb-test');
});

test('a file over the per-file budget is cut with an explicit marker', async (t) => {
  const body = 'a'.repeat(5000);
  const file = textFile('F_TEST_BIG', 'big.log', body);
  const { fileEntry } = await historyFor(t, [file], { [file.url_private_download]: body }, { maxFileBytes: 1000 });

  assert.match(fileEntry.content, /\[\.\.\. truncated: showing the first 1000 of 5000 bytes of big\.log \.\.\.\]/);
  assert.ok(!fileEntry.content.includes('a'.repeat(1001)));
});

test('the whole-thread budget serves the newest file first', async (t) => {
  const older = textFile('F_TEST_OLD', 'older.csv', 'o'.repeat(800), { mimetype: 'text/csv' });
  const newer = textFile('F_TEST_NEW', 'newer.csv', 'n'.repeat(800), { mimetype: 'text/csv' });
  const calls = stubFetch(t, {
    [older.url_private_download]: 'o'.repeat(800),
    [newer.url_private_download]: 'n'.repeat(800),
  });
  const messages = [
    { ts: '101.000', user: 'U_ALEX', text: '', files: [older] },
    { ts: '102.000', user: 'U_SAM', text: '', files: [newer] },
    { ts: '103.000', user: 'U_SAM', text: 'compare them' },
  ];
  const event = { channel: 'C_TEST_001', thread_ts: '100.000', ts: '103.000' };
  const history = await fetchThreadHistory(slackClient(messages), event, 'U_BOT');
  await attachThreadTextFiles(history, { botToken: 'xoxb-test', maxTotalBytes: 1000 });

  const olderEntry = history.find((entry) => entry.ts === '101.000');
  const newerEntry = history.find((entry) => entry.ts === '102.000');
  assert.ok(newerEntry.content.includes('n'.repeat(800)));
  assert.match(olderEntry.content, /showing the first 200 of 800 bytes of older\.csv/);
  assert.equal(calls.length, 2);
});

test('binary, image and unreachable files are never inlined', async (t) => {
  const binary = textFile('F_TEST_BIN', 'dump.txt', 'x');
  const broken = textFile('F_TEST_ERR', 'gone.txt', 'x');
  const image = { id: 'F_TEST_IMG', name: 'chart.png', mimetype: 'image/png', size: 10, url_private_download: 'https://files.example.test/img' };
  const archive = { id: 'F_TEST_ZIP', name: 'bundle.zip', mimetype: 'application/zip', size: 10, url_private_download: 'https://files.example.test/zip' };
  const { fileEntry, calls } = await historyFor(t, [binary, broken, image, archive], {
    [binary.url_private_download]: new Uint8Array([0x50, 0x4b, 0x00, 0x03]),
    [broken.url_private_download]: new Error('socket hang up'),
  });

  assert.match(fileEntry.content, /\[Attached file: dump\.txt — binary content, not inlined\]/);
  assert.match(fileEntry.content, /\[Attached file: gone\.txt — download failed: socket hang up\]/);
  assert.match(fileEntry.content, /bundle\.zip/, 'non-text files are still named');
  assert.doesNotMatch(fileEntry.content, /--- Attached file/);
  assert.deepEqual(calls.map((c) => c.url).sort(), [binary.url_private_download, broken.url_private_download].sort());
});

test('a PDF posted earlier in the thread is text-extracted and inlined', { skip: !HAS_PDFTOTEXT && 'pdftotext not installed' }, async (t) => {
  const pdf = minimalPdf('Quarterly plan alpha');
  const file = { id: 'F_TEST_PDF', name: 'plan.pdf', mimetype: 'application/pdf', size: pdf.length, url_private_download: 'https://files.example.test/pdf' };
  const { fileEntry, calls } = await historyFor(t, [file], { [file.url_private_download]: pdf });

  assert.match(fileEntry.content, /--- Attached PDF: plan\.pdf ---\nQuarterly plan alpha\n--- End of plan\.pdf ---/);
  assert.equal(calls.length, 1);
});

test('a .docx whose body is not a ZIP archive is named as not a valid DOCX', async (t) => {
  const file = { id: 'F_TEST_DOC', name: 'brief.docx', mimetype: DOCX_MIME, size: 4, url_private_download: 'https://files.example.test/docx' };
  const { fileEntry } = await historyFor(t, [file], { [file.url_private_download]: new Uint8Array([0x50, 0x4b, 0x00, 0x03]) });

  assert.match(fileEntry.content, /\[Attached file: brief\.docx — not a valid DOCX\]/);
  assert.doesNotMatch(fileEntry.content, /--- Attached/);
});

test('a legacy .doc posted earlier in the thread is text-extracted and inlined', async (t) => {
  const doc = sampleLegacyDoc();
  const file = { id: 'F_TEST_LEGACY_DOC', name: 'notes.doc', mimetype: 'application/msword', size: doc.length, url_private_download: 'https://files.example.test/doc' };
  const { fileEntry, calls } = await historyFor(t, [file], { [file.url_private_download]: doc });

  assert.ok(fileEntry.content.includes(`--- Attached DOC: notes.doc ---\n${SAMPLE_DOC_TEXT}\n--- End of notes.doc ---`));
  assert.equal(calls.length, 1);
});

test('a .doc whose body is not an OLE file is named as not a valid DOC', async (t) => {
  const page = '<!doctype html><html><body>Sign in to continue</body></html>';
  const file = { id: 'F_TEST_HTML_DOC', name: 'notes.doc', mimetype: 'application/msword', size: page.length, url_private_download: 'https://files.example.test/doc-login' };
  const { fileEntry } = await historyFor(t, [file], { [file.url_private_download]: page });

  assert.match(fileEntry.content, /\[Attached file: notes\.doc — not a valid DOC\]/);
  assert.doesNotMatch(fileEntry.content, /--- Attached/);
});

test('a DOCX saved with a .doc name in the thread is read as DOCX', async (t) => {
  const docx = buildDocx('<w:p><w:r><w:t>Quarterly plan alpha</w:t></w:r></w:p>');
  const file = { id: 'F_TEST_DOCX_AS_DOC', name: 'plan.doc', mimetype: 'application/msword', size: docx.length, url_private_download: 'https://files.example.test/docx-as-doc' };
  const { fileEntry } = await historyFor(t, [file], { [file.url_private_download]: docx });

  assert.match(fileEntry.content, /--- Attached DOC: plan\.doc ---\nQuarterly plan alpha\n--- End of plan\.doc ---/);
});

test('a password-protected .doc in the thread is named with the reason', async (t) => {
  const doc = sampleLegacyDoc();
  doc[doc.indexOf(Buffer.from([0xec, 0xa5, 0xc1, 0x00])) + 11] |= 0x01;
  const file = { id: 'F_TEST_LOCKED_DOC', name: 'locked.doc', mimetype: 'application/msword', size: doc.length, url_private_download: 'https://files.example.test/locked-doc' };
  const { fileEntry } = await historyFor(t, [file], { [file.url_private_download]: doc });

  assert.match(fileEntry.content, /\[Attached file: locked\.doc — text extraction failed: password-protected or encrypted Word document\]/);
});

test('a .pdf URL that serves an HTML page is not inlined as a PDF', async (t) => {
  const page = '<!doctype html><html><body>Sign in to continue</body></html>';
  const file = { id: 'F_TEST_HTML_PDF', name: 'terms.pdf', mimetype: 'application/pdf', size: page.length, url_private_download: 'https://files.example.test/login' };
  const { fileEntry } = await historyFor(t, [file], { [file.url_private_download]: page });

  assert.match(fileEntry.content, /\[Attached file: terms\.pdf — not a valid PDF\]/);
  assert.doesNotMatch(fileEntry.content, /Sign in to continue/);
});

test('a PDF with no text layer is named once and not downloaded again', { skip: !HAS_PDFTOTEXT && 'pdftotext not installed' }, async (t) => {
  const pdf = minimalPdf('');
  const file = { id: 'F_TEST_SCAN', name: 'scan.pdf', mimetype: 'application/pdf', size: pdf.length, url_private_download: 'https://files.example.test/scan' };
  const { fileEntry, calls } = await historyFor(t, [file], { [file.url_private_download]: pdf });
  assert.match(fileEntry.content, /\[Attached file: scan\.pdf — no extractable text \(scanned or image-only PDF\?\)\]/);

  const event = { channel: 'C_TEST_001', thread_ts: '100.000', ts: '102.000' };
  const messages = [{ ts: '101.000', user: 'U_ALEX', text: '', files: [file] }, { ts: '102.000', user: 'U_SAM', text: 'and now?' }];
  const again = await fetchThreadHistory(slackClient(messages), event, 'U_BOT');
  await attachThreadTextFiles(again, { botToken: 'xoxb-test' });
  assert.match(again.find((entry) => entry.ts === '101.000').content, /no extractable text/);
  assert.equal(calls.length, 1, 'the permanent failure is cached');
});

test('an unreadable PDF reports the extraction error and is cached', { skip: !HAS_PDFTOTEXT && 'pdftotext not installed' }, async (t) => {
  const body = Buffer.from('%PDF-1.4\nnot really a pdf\n');
  const file = { id: 'F_TEST_BROKEN_PDF', name: 'broken.pdf', mimetype: 'application/pdf', size: body.length, url_private_download: 'https://files.example.test/broken' };
  const calls = stubFetch(t, { [file.url_private_download]: body });
  const event = { channel: 'C_TEST_001', thread_ts: '100.000', ts: '102.000' };
  const messages = [{ ts: '101.000', user: 'U_ALEX', text: '', files: [file] }, { ts: '102.000', user: 'U_SAM', text: 'read it' }];
  for (let turn = 0; turn < 2; turn += 1) {
    const history = await fetchThreadHistory(slackClient(messages), event, 'U_BOT');
    await attachThreadTextFiles(history, { botToken: 'xoxb-test' });
    assert.match(history.find((entry) => entry.ts === '101.000').content, /\[Attached file: broken\.pdf — text extraction failed: [^\]\n]+\]/);
  }
  assert.equal(calls.length, 1);
});

test('a document download error is retried on the next turn', async (t) => {
  const pdf = minimalPdf('Quarterly plan alpha');
  const file = { id: 'F_TEST_PDF_RETRY', name: 'plan.pdf', mimetype: 'application/pdf', size: pdf.length, url_private_download: 'https://files.example.test/retry' };
  const calls = stubFetch(t, { [file.url_private_download]: new Error('socket hang up') });
  const event = { channel: 'C_TEST_001', thread_ts: '100.000', ts: '102.000' };
  const messages = [{ ts: '101.000', user: 'U_ALEX', text: '', files: [file] }, { ts: '102.000', user: 'U_SAM', text: 'read it' }];
  for (let turn = 0; turn < 2; turn += 1) {
    const history = await fetchThreadHistory(slackClient(messages), event, 'U_BOT');
    await attachThreadTextFiles(history, { botToken: 'xoxb-test' });
    assert.match(history.find((entry) => entry.ts === '101.000').content, /\[Attached file: plan\.pdf — download failed: socket hang up\]/);
  }
  assert.equal(calls.length, 2);
});

test('a PDF cut by the per-file budget reports no total size', { skip: !HAS_PDFTOTEXT && 'pdftotext not installed' }, async (t) => {
  const pdf = minimalPdf('Quarterly plan alpha');
  const file = { id: 'F_TEST_PDF_CUT', name: 'plan.pdf', mimetype: 'application/pdf', size: pdf.length, url_private_download: 'https://files.example.test/cut' };
  const { fileEntry } = await historyFor(t, [file], { [file.url_private_download]: pdf }, { maxFileBytes: 10 });

  assert.match(fileEntry.content, /--- Attached PDF: plan\.pdf ---\nQuarterly \n\[\.\.\. truncated: showing the first 10 bytes of plan\.pdf \.\.\.\]/);
});

test('a document is downloaded past the text-file size limit but not past the document limit', async (t) => {
  const pdf = minimalPdf('big');
  const big = { id: 'F_TEST_BIG', name: 'scan.pdf', mimetype: 'application/pdf', size: 8 * 1024 * 1024, url_private_download: 'https://files.example.test/big' };
  const huge = { id: 'F_TEST_HUGE_PDF', name: 'archive.pdf', mimetype: 'application/pdf', size: 30 * 1024 * 1024, url_private_download: 'https://files.example.test/huge' };
  const { fileEntry, calls } = await historyFor(t, [big, huge], { [big.url_private_download]: pdf });

  assert.match(fileEntry.content, /\[Attached file: archive\.pdf — too large to inline\]/);
  assert.deepEqual(calls.map((c) => c.url), [big.url_private_download]);
});

test('a file Slack reports as huge is not downloaded', async (t) => {
  const file = textFile('F_TEST_HUGE', 'huge.csv', 'x', { mimetype: 'text/csv', size: 50 * 1024 * 1024 });
  const { fileEntry, calls } = await historyFor(t, [file], {});

  assert.match(fileEntry.content, /\[Attached file: huge\.csv — too large to inline\]/);
  assert.equal(calls.length, 0);
});

test('downloads stop at the per-thread file cap, newest first', async (t) => {
  const files = [1, 2, 3].map((n) => textFile(`F_TEST_CAP${n}`, `part${n}.txt`, `body ${n}`));
  const calls = stubFetch(t, Object.fromEntries(files.map((f, i) => [f.url_private_download, `body ${i + 1}`])));
  const messages = files.map((f, i) => ({ ts: `10${i + 1}.000`, user: 'U_ALEX', text: '', files: [f] }));
  messages.push({ ts: '109.000', user: 'U_SAM', text: 'summarize' });
  const event = { channel: 'C_TEST_001', thread_ts: '100.000', ts: '109.000' };
  const history = await fetchThreadHistory(slackClient(messages), event, 'U_BOT');
  await attachThreadTextFiles(history, { botToken: 'xoxb-test', maxFiles: 2 });

  assert.deepEqual(calls.map((c) => c.url), [files[2].url_private_download, files[1].url_private_download]);
  assert.match(history.find((e) => e.ts === '101.000').content, /part1\.txt — thread file limit reached/);
});

test('two files in one message are inlined in post order', async (t) => {
  const a = textFile('F_TEST_A', 'a.tsv', 'alpha');
  const b = textFile('F_TEST_B', 'b.csv', 'beta');
  const { fileEntry } = await historyFor(t, [a, b], { [a.url_private_download]: 'alpha', [b.url_private_download]: 'beta' });

  assert.ok(fileEntry.content.indexOf('--- Attached file: a.tsv') < fileEntry.content.indexOf('--- Attached file: b.csv'));
});

test('a file with no reported size is read only up to the per-file budget', async (t) => {
  const file = textFile('F_TEST_NOSIZE', 'stream.log', '', { size: undefined });
  let pulled = 0;
  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });
  global.fetch = async () => new Response(new ReadableStream({
    pull(controller) {
      pulled++;
      if (pulled > 1000) controller.close();
      else controller.enqueue(new TextEncoder().encode('z'.repeat(1024)));
    },
  }), { status: 200 });
  const filePost = { ts: '101.000', user: 'U_ALEX', text: '', files: [file] };
  const event = { channel: 'C_TEST_001', thread_ts: '100.000', ts: '102.000' };
  const history = await fetchThreadHistory(slackClient([filePost, { ts: '102.000', user: 'U_SAM', text: 'tail?' }]), event, 'U_BOT');
  await attachThreadTextFiles(history, { botToken: 'xoxb-test', maxFileBytes: 4096 });

  const entry = history.find((e) => e.ts === '101.000');
  assert.ok(pulled < 20, `stream read stopped early (pulled ${pulled} chunks)`);
  assert.match(entry.content, /\[\.\.\. truncated: showing the first 4096 bytes of stream\.log \.\.\.\]/);
});

test('a file that ends in replacement characters keeps them when not cut', async (t) => {
  const body = 'ok ��';
  const file = textFile('F_TEST_FFFD', 'odd.txt', body);
  const { fileEntry } = await historyFor(t, [file], { [file.url_private_download]: body });

  assert.ok(fileEntry.content.includes(`${body}\n--- End of odd.txt ---`));
});

test('a response without a readable stream is named, never buffered whole', async (t) => {
  const file = textFile('F_TEST_NOSTREAM', 'flat.txt', 'x');
  let buffered = false;
  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });
  global.fetch = async () => ({ ok: true, status: 200, body: null, arrayBuffer: async () => { buffered = true; return new ArrayBuffer(1); } });
  const filePost = { ts: '101.000', user: 'U_ALEX', text: '', files: [file] };
  const event = { channel: 'C_TEST_001', thread_ts: '100.000', ts: '102.000' };
  const history = await fetchThreadHistory(slackClient([filePost, { ts: '102.000', user: 'U_SAM', text: 'read it' }]), event, 'U_BOT');
  await attachThreadTextFiles(history, { botToken: 'xoxb-test' });

  assert.equal(buffered, false);
  assert.match(history.find((e) => e.ts === '101.000').content, /\[Attached file: flat\.txt — download failed: response body is not streamable\]/);
});
