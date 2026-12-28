import test from 'node:test';
import assert from 'node:assert/strict';
import { formatHistory } from '../src/history/messages.js';

test('formatHistory passes normal-sized messages through unchanged', () => {
  const out = formatHistory([
    { user_name: 'Alex', content: "what's the plan?" },
    { role: 'assistant', content: 'ship it' },
  ], 'Thread History');
  assert.equal(out, '## Thread History\n[Alex] what\'s the plan?\n[assistant] ship it');
});

test('formatHistory caps a single oversized message instead of replaying it in full', () => {
  const huge = 'x'.repeat(50000);
  const out = formatHistory([{ user_name: 'Bot', content: huge }], 'Thread History');
  assert.ok(out.length < huge.length, 'output must be shorter than the raw oversized content');
  assert.match(out, /truncated, was 50000 chars/);
});

test('formatHistory caps each item independently — one bad message does not swallow the rest', () => {
  const huge = 'x'.repeat(50000);
  const out = formatHistory([
    { user_name: 'Bot', content: huge },
    { user_name: 'Human', content: 'still here?' },
  ], 'Thread History');
  assert.match(out, /still here\?/);
});

test('formatHistory returns empty string for no history', () => {
  assert.equal(formatHistory([], 'Thread History'), '');
  assert.equal(formatHistory(undefined, 'Thread History'), '');
});
