import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, chmod, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { readPiRegistration } from '../src/session-bridge/adapters/pi-registration.mjs';
import { HerdrNativeHub } from '../src/session-bridge/herdr-native.mjs';
const Database = createRequire(import.meta.url)('better-sqlite3');

test('dynamic Pi registration pins current session and uses native busy state', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-registration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const terminalId = 'term_example';
  const descriptor = { harness: 'pi', terminalId, sessionId: 'session-example', endpoint: path.join(root, `${terminalId}.sock`), token: 'a'.repeat(64) };
  const filename = path.join(root, `${terminalId}.json`);
  await writeFile(filename, JSON.stringify(descriptor), { mode: 0o600 });
  const db = new Database(':memory:');
  t.after(() => db.close());
  const pane = { terminal_id: terminalId, agent: 'pi', agent_status: 'idle', label: 'Current agent', agent_session: { agent: 'pi', kind: 'path', value: '/synthetic/session.jsonl' } };
  const hub = new HerdrNativeHub({ database: db, servers: [{ id: 'local', session: 'local', piConnectionDir: root }],
    run: async () => ({ stdout: JSON.stringify({ result: { panes: [pane] } }) }),
    clientFactory: async () => ({ snapshot: async () => ({ idle: false, model: 'example-model', session: { file: '/synthetic/session.jsonl' } }), close: async () => {} }),
  });
  const sessions = await hub.listLive();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].native.nativeSessionId, descriptor.sessionId);
  const snapshot = await hub.getLive(sessions[0].native);
  assert.equal(snapshot.state, 'working');
  assert.equal(snapshot.model, 'example-model');
  pane.agent_session.value = '/synthetic/other-session.jsonl';
  assert.equal(await hub.getLive(sessions[0].native), null);
  await chmod(filename, 0o644);
  await assert.rejects(readPiRegistration(root, terminalId), /Invalid Pi registration/);
  await rm(filename);
  await symlink('/synthetic/elsewhere', filename);
  await assert.rejects(readPiRegistration(root, terminalId), /Invalid Pi registration/);
});
