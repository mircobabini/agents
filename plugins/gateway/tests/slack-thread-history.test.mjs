import test from 'node:test';
import assert from 'node:assert/strict';

const { fetchThreadHistory } = await import('../src/platforms/slack/helpers.js');

test('thread history includes attachment-bodied bot posts (Alertmanager openers)', async () => {
  const amPost = {
    ts: '100.000',
    bot_id: 'B_AM',
    text: '',
    attachments: [{
      title: 'BlackboxProbeFailedAlert',
      text: '*Alert:* BlackboxProbeFailed *Environment:* acme_live • *Host:* shop.example.com *Job:* blackbox-acme *Severity:* warning',
      fallback: 'BlackboxProbeFailed on shop.example.com',
    }],
  };
  const reply = { ts: '101.000', user: 'U_ADMIN', text: 'silence this one for 24 hours' };
  const trigger = { ts: '102.000', user: 'U_ADMIN', text: 'still there?' };
  const client = {
    conversations: {
      replies: async () => ({ messages: [amPost, reply, trigger] }),
    },
  };

  const history = await fetchThreadHistory(client, { channel: 'C1', thread_ts: '100.000', ts: '102.000' }, 'U_BOT');

  assert.equal(history.length, 2);
  assert.match(history[0].content, /BlackboxProbeFailed/);
  assert.match(history[0].content, /shop\.example\.com/);
  assert.equal(history[1].content, 'silence this one for 24 hours');
});
