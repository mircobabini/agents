import assert from 'node:assert/strict';
import test from 'node:test';
import { createUnavailableSessionRuntime } from '../src/session-bridge/unavailable.mjs';
import { normalizeLiveSessionsConfig } from '../src/session-bridge/config.mjs';

test('disabled gateway directs admin session commands without intercepting ordinary chat', async () => {
  const notice = 'Use your DM in the local workspace.';
  const runtime = createUnavailableSessionRuntime({ notice });
  const messages = [];
  const input = { identity: { canonicalAdmin: true }, io: { postMessage: async (value) => messages.push(value.text) } };
  for (const text of ['!session list', '!session load abc', '!SESSION status', '!session']) {
    assert.deepEqual(await runtime.routeInbound({ ...input, event: { text, isDm: true } }), { handled: true, disposition: 'unavailable' });
    assert.equal(messages.at(-1), notice);
  }
  for (const text of ['hello', 'queue fix this', 'stop', '!sessional']) {
    assert.deepEqual(await runtime.routeInbound({ ...input, event: { text, isDm: true } }), { handled: false });
  }
  assert.equal(messages.length, 4);
  assert.equal(runtime.hasBinding({}), false);
});

test('disabled gateway keeps admin routing details out of public replies and ignores non-admins', async () => {
  const runtime = createUnavailableSessionRuntime({ notice: 'Private admin routing' });
  const messages = [];
  const io = { postMessage: async (value) => messages.push(value.text) };
  await runtime.routeInbound({ event: { text: '!session list', isDm: false }, identity: { canonicalAdmin: true }, io });
  assert.deepEqual(messages, ['Live terminal sessions are only available from your DM with this bot.']);
  assert.deepEqual(await runtime.routeInbound({ event: { text: '!session list', isDm: true }, identity: { canonicalAdmin: false }, io }), { handled: false });
  assert.equal(messages.length, 1);
});

test('enabled native runtime refuses remote relay configuration', () => {
  for (const field of ['remote', 'relay']) {
    assert.throws(() => normalizeLiveSessionsConfig({ enabled: true, [field]: {} }), /local gateway/);
  }
});
