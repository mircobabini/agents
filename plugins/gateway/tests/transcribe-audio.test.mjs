import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildTools,
  transcribeAudioFromUrl,
  transcribeAudioFromPath,
} from '../src/runtime/tools.js';

// Default-provider tests must not inherit a TRANSCRIBE_PROVIDER from the host
// environment (a deployment that routes transcription elsewhere would
// otherwise send these requests to its compatible endpoint).
function withOpenAiKey(t) {
  const prev = process.env.OPENAI_API_KEY;
  const prevProvider = process.env.TRANSCRIBE_PROVIDER;
  process.env.OPENAI_API_KEY = 'test-key';
  delete process.env.TRANSCRIBE_PROVIDER;
  t.after(() => {
    if (prev === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prev;
    if (prevProvider === undefined) delete process.env.TRANSCRIBE_PROVIDER; else process.env.TRANSCRIBE_PROVIDER = prevProvider;
  });
}

function mockFetch(t, handler) {
  const prev = global.fetch;
  global.fetch = handler;
  t.after(() => { global.fetch = prev; });
}

const OPENAI_URL = 'https://api.openai.com/v1/audio/transcriptions';

test('transcribeAudioFromUrl downloads audio and returns the transcript', async (t) => {
  withOpenAiKey(t);
  // Public IP literal so assertFetchableUrl skips the (sandbox-unavailable) DNS lookup.
  const audioUrl = 'https://93.184.216.34/voice/note.m4a?Expires=1';
  mockFetch(t, async (url) => {
    if (String(url) === audioUrl) {
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { 'content-type': 'audio/mp4' } });
    }
    if (String(url) === OPENAI_URL) return Response.json({ text: 'hello from audio' });
    throw new Error(`unexpected fetch ${url}`);
  });
  const transcript = await transcribeAudioFromUrl(audioUrl);
  assert.equal(transcript, 'hello from audio');
});

test('transcribeAudioFromUrl rejects a non-audio URL before calling OpenAI', async (t) => {
  withOpenAiKey(t);
  const url = 'https://93.184.216.34/report.pdf';
  let openAiCalled = false;
  mockFetch(t, async (u) => {
    if (String(u) === OPENAI_URL) { openAiCalled = true; return Response.json({ text: 'x' }); }
    return new Response(new Uint8Array([1]), { status: 200, headers: { 'content-type': 'application/pdf' } });
  });
  await assert.rejects(() => transcribeAudioFromUrl(url), /does not serve audio/i);
  assert.equal(openAiCalled, false);
});

test('transcribeAudioFromPath refuses a path outside allowed roots', async (t) => {
  withOpenAiKey(t);
  const prevRoots = process.env.STRANGER_AGENTS_GATEWAY_READ_ROOTS;
  process.env.STRANGER_AGENTS_GATEWAY_READ_ROOTS = '/nonexistent-root';
  t.after(() => { if (prevRoots === undefined) delete process.env.STRANGER_AGENTS_GATEWAY_READ_ROOTS; else process.env.STRANGER_AGENTS_GATEWAY_READ_ROOTS = prevRoots; });
  await assert.rejects(() => transcribeAudioFromPath('/etc/passwd.m4a'), /outside the allowed directories/i);
});

test('transcribeAudioFromPath refuses a non-audio file', async (t) => {
  withOpenAiKey(t);
  const dir = mkdtempSync(join(tmpdir(), 'audio-'));
  const prevRoots = process.env.STRANGER_AGENTS_GATEWAY_READ_ROOTS;
  process.env.STRANGER_AGENTS_GATEWAY_READ_ROOTS = dir;
  t.after(() => { if (prevRoots === undefined) delete process.env.STRANGER_AGENTS_GATEWAY_READ_ROOTS; else process.env.STRANGER_AGENTS_GATEWAY_READ_ROOTS = prevRoots; });
  const filePath = join(dir, 'note.txt');
  writeFileSync(filePath, 'not audio');
  await assert.rejects(() => transcribeAudioFromPath(filePath), /does not look like an audio file/i);
});

function buildToolsForTest(context = {}) {
  return buildTools({
    context: { platform: 'slack', workspace: 'test', ...context },
    profile: { can_use_tools: true },
    deployment: { deployment: { id: 'test' }, memory: {} },
    acl: { tools: { enabled: true, allow: ['*'] } },
    onToolEvent: async () => {},
  });
}

test('transcribe_audio tool: file_path branch', async (t) => {
  withOpenAiKey(t);
  const dir = mkdtempSync(join(tmpdir(), 'audio-'));
  const prevRoots = process.env.STRANGER_AGENTS_GATEWAY_READ_ROOTS;
  process.env.STRANGER_AGENTS_GATEWAY_READ_ROOTS = dir;
  t.after(() => { if (prevRoots === undefined) delete process.env.STRANGER_AGENTS_GATEWAY_READ_ROOTS; else process.env.STRANGER_AGENTS_GATEWAY_READ_ROOTS = prevRoots; });
  const filePath = join(dir, 'voice.ogg');
  writeFileSync(filePath, Buffer.from('bytes'));
  mockFetch(t, async (u) => {
    if (String(u) === OPENAI_URL) return Response.json({ text: 'ok transcript' });
    throw new Error(`unexpected fetch ${u}`);
  });
  const tools = buildToolsForTest();
  const result = await tools.transcribe_audio.execute({ file_path: filePath });
  assert.deepEqual(result, { transcript: 'ok transcript' });
});

test('transcribe_audio tool: rejects both file_path and url together', async (t) => {
  withOpenAiKey(t);
  const tools = buildToolsForTest();
  const result = await tools.transcribe_audio.execute({ file_path: '/x.m4a', url: 'https://93.184.216.34/y.m4a' });
  assert.match(result, /only one of file_path or url/i);
});

test('transcribe_audio tool: url branch adds Slack auth header for slack.com hosts', async (t) => {
  withOpenAiKey(t);
  let sawAuthHeader = null;
  const slackUrl = 'https://files.slack.com/files-pri/T1-F1/note.m4a';
  mockFetch(t, async (u, opts = {}) => {
    if (String(u) === slackUrl) {
      sawAuthHeader = (opts.headers || {}).Authorization || null;
      return new Response(new Uint8Array([1, 2]), { status: 200, headers: { 'content-type': 'audio/mp4' } });
    }
    if (String(u) === OPENAI_URL) return Response.json({ text: 'slack audio' });
    throw new Error(`unexpected fetch ${u}`);
  });
  const tools = buildToolsForTest({ slackBotToken: 'test-token' });
  const result = await tools.transcribe_audio.execute({ url: slackUrl });
  assert.deepEqual(result, { transcript: 'slack audio' });
  assert.equal(sawAuthHeader, 'Bearer test-token');
});

function withEnv(t, vars) {
  const prev = {};
  for (const [key, value] of Object.entries(vars)) {
    prev[key] = process.env[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
}

test('TRANSCRIBE_PROVIDER=openai-compatible sends audio to the OPENAI_COMPATIBLE_* endpoint, not OpenAI', async (t) => {
  withEnv(t, {
    TRANSCRIBE_PROVIDER: 'openai-compatible',
    OPENAI_COMPATIBLE_BASE_URL: 'https://llm-gateway.example.test/api/v1/',
    OPENAI_COMPATIBLE_API_KEY: 'compatible-key',
    OPENAI_TRANSCRIBE_MODEL: 'vendor/transcriber-1',
    OPENAI_API_KEY: undefined,
  });
  const audioUrl = 'https://93.184.216.34/voice/note.m4a';
  let seen;
  mockFetch(t, async (url, init = {}) => {
    if (String(url) === audioUrl) {
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'audio/mp4' } });
    }
    if (String(url) === OPENAI_URL) throw new Error('must not call OpenAI directly');
    seen = { url: String(url), auth: init.headers?.Authorization, model: init.body.get('model') };
    return Response.json({ text: 'routed transcript' });
  });
  const transcript = await transcribeAudioFromUrl(audioUrl);
  assert.equal(transcript, 'routed transcript');
  assert.equal(seen.url, 'https://llm-gateway.example.test/api/v1/audio/transcriptions');
  assert.equal(seen.auth, 'Bearer compatible-key');
  assert.equal(seen.model, 'vendor/transcriber-1');
});

test('TRANSCRIBE_PROVIDER=openai-compatible without its endpoint fails clearly before any network call', async (t) => {
  withEnv(t, {
    TRANSCRIBE_PROVIDER: 'openai-compatible',
    OPENAI_COMPATIBLE_BASE_URL: undefined,
    OPENAI_COMPATIBLE_API_KEY: undefined,
    OPENAI_API_KEY: 'test-key',
  });
  const dir = mkdtempSync(join(tmpdir(), 'audio-'));
  withEnv(t, { STRANGER_AGENTS_GATEWAY_READ_ROOTS: dir });
  const filePath = join(dir, 'note.m4a');
  writeFileSync(filePath, Buffer.from([1, 2]));
  mockFetch(t, async () => { throw new Error('no network expected'); });
  await assert.rejects(() => transcribeAudioFromPath(filePath), /needs OPENAI_COMPATIBLE_BASE_URL and OPENAI_COMPATIBLE_API_KEY/);
});

test('an unknown TRANSCRIBE_PROVIDER is rejected instead of silently falling back to OpenAI', async (t) => {
  withEnv(t, { TRANSCRIBE_PROVIDER: 'something-else', OPENAI_API_KEY: 'test-key' });
  const dir = mkdtempSync(join(tmpdir(), 'audio-'));
  withEnv(t, { STRANGER_AGENTS_GATEWAY_READ_ROOTS: dir });
  const filePath = join(dir, 'note.m4a');
  writeFileSync(filePath, Buffer.from([1, 2]));
  mockFetch(t, async () => { throw new Error('no network expected'); });
  await assert.rejects(() => transcribeAudioFromPath(filePath), /Unknown TRANSCRIBE_PROVIDER/);
});
