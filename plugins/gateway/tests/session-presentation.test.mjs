import test from 'node:test';
import assert from 'node:assert/strict';
import { sessionFooter, buildSessionStatus, buildSessionReply } from '../src/session-bridge/presentation.mjs';

test('footer distinguishes context occupancy from cumulative token usage', () => {
  assert.match(sessionFooter({ harness: 'pi', model: 'example', usage: { input: 100000, output: 400 } }), /usage in 100000 \/ out 400/);
  assert.match(sessionFooter({ context: { used: 120, capacity: 1000, estimated: true } }), /context 120\/1000 · 880 left \(estimated\)/);
  for (const used of [NaN, -1, Infinity, 2000]) assert.equal(sessionFooter({ context: { used, capacity: 1000 } }), '');
});

test('status provides elapsed time and allowlisted operation, never fabricated ETA', () => {
  const status = buildSessionStatus({ state: 'working', turnStartedAt: 1000, operationLabel: 'read file', tool_input: 'secret' }, { now: 4300 });
  assert.equal(status.text, 'Working · 3s elapsed · read file');
  assert.doesNotMatch(JSON.stringify(status), /secret|remaining|ETA/);
  assert.equal(buildSessionStatus({ state: 'blocked', operationLabel: 'secret command' }).text, 'Waiting for terminal input');
});

test('public output chunks preserve Unicode and disable mention/format injection', () => {
  const original = '<@UADMIN> <!channel> ' + '😀'.repeat(6000);
  const messages = buildSessionReply(original, { harness: 'claude', model: 'example' });
  assert.equal(messages.length, 3);
  assert.equal(messages.map((x) => x.blocks[0].elements[0].elements.map((part) => part.text).join('')).join(''), original);
  assert.ok(messages.every((x) => x.blocks[0].type === 'rich_text' && x.mrkdwn === false));
  assert.doesNotMatch(messages[0].text, /<@|<!/);
  assert.equal(messages.at(-1).blocks.at(-1).type, 'context');
  assert.deepEqual(buildSessionReply(''), []);
});

test('rich output preserves paragraphs and gives numbered entries separate list items', () => {
  const message = buildSessionReply('1. Pi\n2. Claude\n\nReply with **session load 1**.\nNo mention needed.')[0];
  const [list, paragraph] = message.blocks[0].elements;
  assert.equal(list.type, 'rich_text_list');
  assert.equal(list.style, 'ordered');
  assert.deepEqual(list.elements.map((item) => item.elements[0].text), ['Pi', 'Claude']);
  assert.equal(paragraph.elements.find((item) => item.style?.bold).text, 'session load 1');
  assert.match(paragraph.elements.at(-1).text, /\nNo mention needed/);
  const literal = JSON.stringify(buildSessionReply('<!channel> <@UADMIN>')[0].blocks);
  assert.doesNotMatch(literal, /"type":"(?:user|broadcast|link)"/);
});

test('progress card ends with a bounded tool summary and elapsed duration', () => {
  const card = buildSessionStatus({ state: 'idle', turnStartedAt: 1000, turnFinishedAt: 13000,
    tools: { command: 2, read: 3, secretArgument: 'never expose' } });
  assert.equal(card.text, 'Done · 12s · 2 commands · 3 file reads');
  assert.doesNotMatch(JSON.stringify(card), /secretArgument|never expose/);
});
