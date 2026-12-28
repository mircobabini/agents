import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  channelEntryMatches,
  loadWorkspaceScopes,
  manifestScope,
  matchRepoPattern,
  parseChannelEntry,
  resolveWorkspaceForChannel,
  workspaceTemplateDirs,
} from '../src/runtime/workspace-scope.js';

function templates(files) {
  const dir = mkdtempSync(join(tmpdir(), 'ws-templates-'));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
}

const ALPHA = '---\nname: Project Alpha\nscope:\n  channels: [slack:example-team/p-project-alpha, C_TEST_001]\n  repos: ["example-org/alpha-*"]\n  clone_repos: [example-org/alpha-api]\n---\nbody\n';

test('scoped manifests load; unscoped ones are ignored; broken ones are reported with their slug', () => {
  const dir = templates({
    'project-alpha.md': ALPHA,
    'sandbox.md': '---\nname: Sandbox\nbase_repo: example-org/sandbox\n---\n',
    'plain.md': 'no frontmatter at all\n',
    'project-bad.md': '---\nname: Bad\nscope:\n  channels: p-bad\n---\n',
    'project-open.md': '---\nname: Open\nscope:\n  channels: [x]\n',
    'Not_A_Slug.md': '---\nscope:\n  channels: [x]\n---\n',
  });
  const { scopes, errors } = loadWorkspaceScopes(dir);
  assert.deepEqual(scopes.map((scope) => scope.slug), ['project-alpha']);
  assert.deepEqual(scopes[0].clone_repos, ['example-org/alpha-api']);
  assert.deepEqual(errors, [
    'project-bad: scope.channels must be a list of strings',
    'project-open: frontmatter is not closed with ---',
  ]);
  assert.deepEqual(loadWorkspaceScopes(join(dir, 'missing')), { scopes: [], errors: [] });
});

test('CRLF line endings and a UTF-8 BOM do not hide a scope', () => {
  const dir = templates({ 'project-crlf.md': `﻿${ALPHA.replace(/\n/g, '\r\n')}` });
  const { scopes, errors } = loadWorkspaceScopes(dir);
  assert.deepEqual(errors, []);
  assert.equal(scopes[0].slug, 'project-crlf');
});

test('data templates override plugin templates by slug, in the same order the web app uses', () => {
  const root = mkdtempSync(join(tmpdir(), 'ws-root-'));
  const dataDir = join(root, '.data');
  mkdirSync(join(root, 'config'), { recursive: true });
  writeFileSync(join(root, 'config', 'plugins.json'), JSON.stringify(['plugin-b', 'plugin-a']));
  for (const plugin of ['plugin-a', 'plugin-b']) mkdirSync(join(root, 'plugins', plugin, 'workspaces'), { recursive: true });
  mkdirSync(join(dataDir, 'workspaces', 'templates'), { recursive: true });
  writeFileSync(join(root, 'plugins', 'plugin-a', 'workspaces', 'project-alpha.md'), '---\nscope:\n  channels: [from-plugin]\n---\n');
  writeFileSync(join(root, 'plugins', 'plugin-b', 'workspaces', 'project-beta.md'), '---\nscope:\n  channels: [beta-channel]\n---\n');
  writeFileSync(join(dataDir, 'workspaces', 'templates', 'project-alpha.md'), '---\nscope:\n  channels: [from-data]\n---\n');

  const dirs = workspaceTemplateDirs({ dataDir, root });
  assert.deepEqual(dirs, [
    join(dataDir, 'workspaces', 'templates'),
    join(root, 'plugins', 'plugin-a', 'workspaces'),
    join(root, 'plugins', 'plugin-b', 'workspaces'),
  ]);
  const { scopes } = loadWorkspaceScopes(dirs);
  assert.deepEqual(scopes.map((scope) => [scope.slug, scope.channels[0]]), [['project-alpha', 'from-data'], ['project-beta', 'beta-channel']]);
});

test('qualified entries bind one platform and workspace; bare names are ambiguous across platforms', () => {
  assert.deepEqual(parseChannelEntry('slack:example-team/p-alpha'), { platform: 'slack', workspace: 'example-team', channel: 'p-alpha' });
  assert.deepEqual(parseChannelEntry('discord:dev'), { platform: 'discord', channel: 'dev' });
  assert.deepEqual(parseChannelEntry('#Dev'), { channel: 'dev' });

  const slackAlpha = { platform: 'slack', workspace: 'example-team', channelId: 'C_TEST_001', channelName: 'p-alpha' };
  assert.ok(channelEntryMatches('slack:example-team/p-alpha', slackAlpha));
  assert.ok(channelEntryMatches('slack:example-team/C_TEST_001', slackAlpha));
  assert.ok(!channelEntryMatches('slack:other-team/p-alpha', slackAlpha), 'another Slack workspace is a different channel');
  assert.ok(!channelEntryMatches('discord:p-alpha', slackAlpha), 'another platform is a different channel');

  // The documented ambiguity: a bare name matches every platform the gateway serves.
  const discordDev = { platform: 'discord', workspace: '123456789', channelId: '999', channelName: 'dev' };
  const slackDev = { platform: 'slack', workspace: 'example-team', channelId: 'C_TEST_002', channelName: 'dev' };
  assert.ok(channelEntryMatches('dev', discordDev) && channelEntryMatches('dev', slackDev));
  assert.ok(channelEntryMatches('slack:dev', slackDev) && !channelEntryMatches('slack:dev', discordDev));
});

test('resolution: scoped, conflict, unscoped, and unknown when a manifest is unreadable (fail closed)', () => {
  const alpha = manifestScope('project-alpha', { scope: { channels: ['slack:example-team/p-alpha'] } });
  const beta = manifestScope('project-beta', { scope: { channels: ['shared-channel'] } });
  const gamma = manifestScope('project-gamma', { scope: { channels: ['Shared-Channel'] } });
  const context = { platform: 'slack', workspace: 'example-team', channelName: 'p-alpha' };

  assert.equal(resolveWorkspaceForChannel([alpha], context).scope.slug, 'project-alpha');
  assert.deepEqual(resolveWorkspaceForChannel([beta, gamma], { platform: 'slack', channelName: 'shared-channel' }), {
    status: 'conflict', slugs: ['project-beta', 'project-gamma'],
  });
  assert.deepEqual(resolveWorkspaceForChannel({ scopes: [alpha], errors: [] }, { channelName: 'test-channel' }), { status: 'unscoped' });
  assert.deepEqual(resolveWorkspaceForChannel({ scopes: [alpha], errors: ['project-broken: frontmatter is not closed with ---'] }, { channelName: 'test-channel' }), {
    status: 'unknown', errors: ['project-broken: frontmatter is not closed with ---'],
  });
  // A channel that does resolve is not blocked by an unrelated broken manifest.
  assert.equal(resolveWorkspaceForChannel({ scopes: [alpha], errors: ['x: broken'] }, context).status, 'scoped');
});

test('repository patterns: owner/name, case-insensitive, "*" never crosses "/"', () => {
  assert.ok(matchRepoPattern('example-org/*', 'Example-Org/anything'));
  assert.ok(matchRepoPattern('example-org/alpha-*', 'example-org/alpha-api'));
  assert.ok(!matchRepoPattern('example-org/alpha-*', 'example-org/beta'));
  assert.ok(!matchRepoPattern('example-*', 'example-org/alpha'), 'a pattern without a name segment matches nothing');
  assert.ok(!matchRepoPattern('*/alpha', 'a/b/alpha'));
});

test('scope validation: clone_repos must fall inside repos, repos must be owner/name', () => {
  assert.throws(
    () => manifestScope('project-alpha', { scope: { channels: ['c'], repos: ['example-org/alpha-*'], clone_repos: ['other-org/x'] } }),
    /project-alpha: scope\.clone_repos outside scope\.repos: other-org\/x/,
  );
  assert.throws(() => manifestScope('project-alpha', { scope: { channels: ['c'], repos: ['example-org'] } }), /is not owner\/name/);
  assert.throws(() => manifestScope('project-alpha', { scope: { channels: ['slack:team/'] } }), /empty channel/);
  assert.equal(manifestScope('project-alpha', { name: 'x' }), null);
});

test("scope.channels rejects unknown platform prefixes", () => {
  assert.throws(() => manifestScope("alpha", { scope: { channels: ["slak:team/dev"] } }), /unknown platform/);
  assert.equal(manifestScope("alpha", { scope: { channels: ["slack:team/dev"] } }).channels[0], "slack:team/dev");
});
