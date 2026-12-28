import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchThreadHistory as slackFetchThreadHistory } from '../src/platforms/slack/helpers.js';
import { fetchThreadHistory as discordFetchThreadHistory } from '../src/platforms/discord/helpers.js';

// Slack: an audio file posted earlier in the thread should surface as an
// audioFiles entry and a transcribe_audio hint appended to the message content.
test('slack fetchThreadHistory surfaces thread audio with a transcribe_audio hint', async () => {
  const audioUrl = 'https://files.slack.com/files-pri/T1-F9/voice.m4a';
  const client = {
    conversations: {
      replies: async () => ({
        messages: [
          { ts: '100.1', user: 'U1', text: 'senti questo', files: [
            { id: 'F9', name: 'voice.m4a', mimetype: 'audio/mp4', url_private_download: audioUrl, size: 1234 },
          ] },
        ],
      }),
    },
    users: { info: async () => ({ user: { id: 'U1', real_name: 'Marco' } }) },
  };
  const event = { channel: 'C1', thread_ts: '100.1', ts: '200.2' };
  const history = await slackFetchThreadHistory(client, event, 'BOT');
  assert.equal(history.length, 1);
  const entry = history[0];
  assert.equal(entry.audioFiles.length, 1);
  assert.equal(entry.audioFiles[0].url, audioUrl);
  assert.match(entry.content, /senti questo/);
  assert.match(entry.content, /transcribe_audio/);
  assert.match(entry.content, new RegExp(audioUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('slack fetchThreadHistory leaves non-audio messages without an audio hint', async () => {
  const client = {
    conversations: { replies: async () => ({ messages: [{ ts: '100.1', user: 'U1', text: 'ciao', files: [] }] }) },
    users: { info: async () => ({ user: { id: 'U1', real_name: 'Marco' } }) },
  };
  const history = await slackFetchThreadHistory({ ...client }, { channel: 'C1', thread_ts: '100.1', ts: '200.2' }, 'BOT');
  assert.equal(history[0].audioFiles.length, 0);
  assert.doesNotMatch(history[0].content, /transcribe_audio/);
});

// Discord: same, with a public CDN url (no auth needed).
test('discord fetchThreadHistory surfaces thread audio with a transcribe_audio hint', async () => {
  const audioUrl = 'https://cdn.discordapp.com/attachments/1/2/voice.ogg';
  const message = {
    id: '555',
    author: { id: 'U1', username: 'marco' },
    member: { displayName: 'Marco' },
    content: 'trascrivi',
    attachments: new Map([['a1', { id: 'a1', name: 'voice.ogg', contentType: 'audio/ogg', url: audioUrl, size: 999 }]]),
  };
  const channel = { messages: { fetch: async () => new Map([['555', message]]) } };
  const history = await discordFetchThreadHistory(channel, 'BOT');
  assert.equal(history.length, 1);
  assert.equal(history[0].audioFiles.length, 1);
  assert.equal(history[0].audioFiles[0].url, audioUrl);
  assert.match(history[0].content, /transcribe_audio/);
  assert.match(history[0].content, new RegExp(audioUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});
