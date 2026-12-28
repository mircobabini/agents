import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const { loadSlackObserverPlugins, buildSlackObservers } = await import('../src/platforms/slack/observer-plugins.js');

test('returns no factories when observer_dirs is not configured', async () => {
  const factories = await loadSlackObserverPlugins({ platforms: { slack: {} } });
  assert.deepEqual(factories, []);
});

test('loads observer factories from a configured dir and builds per-workspace hooks', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'observers-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'watch.js'), `
export default function build({ workspace }) {
  if (workspace !== 'acme') return {};
  return {
    name: 'watch',
    onMessage: async ({ event }) => event.text === 'handled',
  };
}
`);

  const deployment = {
    platforms: { slack: { observer_dirs: [dir] } },
    __meta: { configPath: path.join(dir, 'deployment.yaml') },
  };
  const factories = await loadSlackObserverPlugins(deployment);
  assert.equal(factories.length, 1);
  assert.equal(factories[0].name, 'watch');

  const observers = buildSlackObservers({ factories, api: { deployment, workspace: 'acme' } });
  assert.equal(observers.length, 1);
  assert.equal(await observers[0].onMessage({ event: { text: 'handled' } }), true);
  assert.equal(await observers[0].onMessage({ event: { text: 'other' } }), false);

  const optedOut = buildSlackObservers({ factories, api: { deployment, workspace: 'beta' } });
  assert.equal(optedOut.length, 0);
});

test('throws at load time for a missing dir or a bad export', async (t) => {
  await assert.rejects(
    loadSlackObserverPlugins({ platforms: { slack: { observer_dirs: ['/nonexistent-observer-dir'] } } }),
    /observer dir not found/,
  );

  const dir = await mkdtemp(path.join(tmpdir(), 'observers-bad-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'bad.js'), 'export const notDefault = 1;');
  await assert.rejects(
    loadSlackObserverPlugins({ platforms: { slack: { observer_dirs: [dir] } }, __meta: {} }),
    /must default-export a factory/,
  );
});

test('a throwing factory is skipped without killing the others', () => {
  const factories = [
    { name: 'broken', factory: () => { throw new Error('boom'); } },
    { name: 'fine', factory: () => ({ onReaction: async () => true }) },
  ];
  const observers = buildSlackObservers({ factories, api: {} });
  assert.equal(observers.length, 1);
  assert.equal(observers[0].name, 'fine');
});
