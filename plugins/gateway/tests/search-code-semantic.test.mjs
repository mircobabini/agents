import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A stand-in codanna that reports which embedding key it received, so the
// tests see exactly the environment search_code hands to the real binary.
const dir = mkdtempSync(join(tmpdir(), 'codanna-'));
const root = join(dir, 'repos');
mkdirSync(root);
const fakeBin = join(dir, 'codanna');
writeFileSync(fakeBin, `#!/bin/sh
printf '{"data":[{"symbol":{"name":"%s","file_path":"repo-a/src/x.ts","range":{"start_line":1,"end_line":2}},"score":0.9}]}' "key=\${CODANNA_EMBED_API_KEY:-none}"
`);
chmodSync(fakeBin, 0o755);
process.env.CODANNA_BIN = fakeBin;
process.env.STRANGER_AGENTS_GATEWAY_CODANNA_ROOT = root;

const { buildTools } = await import('../src/runtime/tools.js');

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

function searchCode(args) {
  const tools = buildTools({
    context: { platform: 'slack', workspace: 'test' },
    profile: { can_use_tools: true },
    deployment: { deployment: { id: 'test' }, memory: {} },
    acl: { tools: { enabled: true, allow: ['*'] } },
    onToolEvent: async () => {},
  });
  return tools.search_code.execute({ mode: 'semantic', ...args }, {});
}

test('semantic search runs without OPENAI_API_KEY (codanna embeds locally by default)', async (t) => {
  withEnv(t, { OPENAI_API_KEY: undefined, CODANNA_EMBED_API_KEY: undefined });
  const out = await searchCode({ query: 'where errors are handled' });
  assert.equal(out.ok, true, out.error);
  assert.equal(out.results[0].symbol, 'key=none');
});

test('a CODANNA_EMBED_API_KEY set by the deployment is passed through, not replaced by OPENAI_API_KEY', async (t) => {
  withEnv(t, { OPENAI_API_KEY: 'openai-key', CODANNA_EMBED_API_KEY: 'gateway-key' });
  const out = await searchCode({ query: 'q' });
  assert.equal(out.results[0].symbol, 'key=gateway-key');
});

test('OPENAI_API_KEY remains the fallback embedding key', async (t) => {
  withEnv(t, { OPENAI_API_KEY: 'openai-key', CODANNA_EMBED_API_KEY: undefined });
  const out = await searchCode({ query: 'q' });
  assert.equal(out.results[0].symbol, 'key=openai-key');
});
