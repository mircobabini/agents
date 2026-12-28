import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTools } from '../src/runtime/tools.js';

const PEOPLE = [
  { name: 'Alex Rivera', github: 'arivera', emails: ['arivera@example.com'] },
  { name: 'Alex Chen', github: 'achen', emails: ['achen@example.com'] },
  { name: 'Pat Jordan', github: 'pjordan', emails: ['pjordan@example.com'] },
];

let userSeq = 0;
function buildIssueTools({ issues = {}, context = {} } = {}) {
  userSeq += 1;
  return buildTools({
    context: {
      platform: 'slack', workspace: 'test', userId: `U${userSeq}`, userName: 'Alex Chen',
      userEmail: 'achen@example.com', isDM: true, channelVisibility: 'dm', ...context,
    },
    profile: { can_use_tools: true },
    deployment: {
      deployment: { id: 'test' }, memory: {}, identity: { assistant_name: 'Botley' },
      tools: { issues: { repos: ['acme/*'], people: PEOPLE, ...issues } },
    },
    acl: { tools: { enabled: true, allow: ['*'] } },
    onToolEvent: async () => {},
  });
}

function mockGithub(t, { grant = (logins) => logins } = {}) {
  const originalFetch = global.fetch;
  const originalToken = process.env.GATEWAY_GITHUB_TOKEN;
  process.env.GATEWAY_GITHUB_TOKEN = 'synthetic-token';
  t.after(() => {
    global.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.GATEWAY_GITHUB_TOKEN; else process.env.GATEWAY_GITHUB_TOKEN = originalToken;
  });
  const calls = [];
  global.fetch = async (url, init = {}) => {
    if (String(url).startsWith('https://slack.com/api/chat.getPermalink')) {
      calls.push({ url: String(url) });
      return Response.json({ ok: true, permalink: 'https://example.slack.com/archives/C1/p1' });
    }
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), body });
    return Response.json({
      html_url: 'https://github.com/acme/events/issues/99',
      number: 99,
      title: body.title,
      assignees: grant(body.assignees || []).map((login) => ({ login })),
    }, { status: 201 });
  };
  return calls;
}

test('create_issue resolves "me", full names, and logins to GitHub assignees', async (t) => {
  const calls = mockGithub(t);
  const tools = buildIssueTools();
  const result = await tools.create_issue.execute({
    repo: 'acme/events', title: 'Bug', body: 'Steps', assignees: ['me', 'Pat Jordan', '@arivera'],
  });
  assert.deepEqual(calls[0].body.assignees, ['achen', 'pjordan', 'arivera']);
  assert.match(result, /Issue created: https:\/\/github\.com\/acme\/events\/issues\/99/);
  assert.match(result, /Assigned: achen, pjordan, arivera/);
});

test('create_issue refuses an ambiguous first name instead of guessing', async (t) => {
  const calls = mockGithub(t);
  const tools = buildIssueTools();
  const result = await tools.create_issue.execute({ repo: 'acme/events', title: 'Bug', body: 'Steps', assignees: ['Alex'] });
  assert.match(result, /"Alex" matches Alex Rivera and Alex Chen; ask which one/);
  assert.equal(calls.length, 0);
});

test('create_issue refuses "me" when the requester has no GitHub login on file', async (t) => {
  const calls = mockGithub(t);
  const tools = buildIssueTools({ context: { userName: 'Someone', userEmail: 'someone@example.com' } });
  const result = await tools.create_issue.execute({ repo: 'acme/events', title: 'Bug', body: 'Steps', assignees: ['me'] });
  assert.match(result, /no GitHub login on file for the requester \(Someone\)/);
  assert.equal(calls.length, 0);
});

test('create_issue refuses repos outside tools.issues.repos', async (t) => {
  const calls = mockGithub(t);
  const tools = buildIssueTools();
  const result = await tools.create_issue.execute({ repo: 'someone-else/repo', title: 'Bug', body: 'Steps' });
  assert.match(result, /not a repo this deployment files issues on/);
  assert.equal(calls.length, 0);
});

test('create_issue enforces the per-user hourly cap', async (t) => {
  mockGithub(t);
  const tools = buildIssueTools({ issues: { max_per_user_per_hour: 1 } });
  const args = { repo: 'acme/events', title: 'Bug', body: 'Steps' };
  assert.match(await tools.create_issue.execute(args), /Issue created/);
  assert.match(await tools.create_issue.execute(args), /issue limit reached for this user \(1 per hour\)/);
});

test('create_issue footer names the requester; DMs get no channel or link', async (t) => {
  const calls = mockGithub(t);
  const tools = buildIssueTools({ context: { slackBotToken: 'xoxb-synthetic', channelId: 'D1', messageTs: '1.2' } });
  await tools.create_issue.execute({ repo: 'acme/events', title: 'Bug', body: 'Steps' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.body, 'Steps\n\n---\n_Filed by Botley for Alex Chen via Slack._');
});

test('create_issue footer links the thread from a public channel', async (t) => {
  const calls = mockGithub(t);
  const tools = buildIssueTools({
    context: { isDM: false, channelVisibility: 'public', channelName: 'dev', slackBotToken: 'xoxb-synthetic', channelId: 'C1', messageTs: '1.2' },
  });
  await tools.create_issue.execute({ repo: 'acme/events', title: 'Bug', body: 'Steps' });
  const issueCall = calls.find((c) => c.body);
  assert.equal(issueCall.body.body, 'Steps\n\n---\n_Filed by Botley for Alex Chen via Slack in #dev ([thread](https://example.slack.com/archives/C1/p1))._');
});

test('create_issue footer never names a private channel', async (t) => {
  const calls = mockGithub(t);
  const tools = buildIssueTools({
    context: { isDM: false, channelVisibility: 'private', channelName: 'directors', slackBotToken: 'xoxb-synthetic', channelId: 'G1', messageTs: '1.2' },
  });
  await tools.create_issue.execute({ repo: 'acme/events', title: 'Bug', body: 'Steps' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.body, 'Steps\n\n---\n_Filed by Botley for Alex Chen via Slack._');
});

test('create_issue reports assignees GitHub dropped', async (t) => {
  mockGithub(t, { grant: (logins) => logins.filter((l) => l !== 'pjordan') });
  const tools = buildIssueTools();
  const result = await tools.create_issue.execute({
    repo: 'acme/events', title: 'Bug', body: 'Steps', assignees: ['Alex Chen', 'Pat Jordan'],
  });
  assert.match(result, /Assigned: achen/);
  assert.match(result, /Not assigned \(no access to acme\/events, or not a GitHub login\): pjordan/);
});

test('create_issue attribution can be turned off', async (t) => {
  const calls = mockGithub(t);
  const tools = buildIssueTools({ issues: { attribution: false } });
  await tools.create_issue.execute({ repo: 'acme/events', title: 'Bug', body: 'Steps' });
  assert.equal(calls[0].body.body, 'Steps');
});

test('create_issue refuses an unknown bare name rather than treating it as a login', async (t) => {
  const calls = mockGithub(t);
  const tools = buildIssueTools();
  const result = await tools.create_issue.execute({ repo: 'acme/events', title: 'Bug', body: 'Steps', assignees: ['jordan'] });
  assert.match(result, /no GitHub login on file for "jordan"; ask for their GitHub username and pass it as @username/);
  assert.equal(calls.length, 0);
});

test('create_issue accepts an explicit @login not in the people map', async (t) => {
  const calls = mockGithub(t);
  const tools = buildIssueTools();
  await tools.create_issue.execute({ repo: 'acme/events', title: 'Bug', body: 'Steps', assignees: ['@someone-else'] });
  assert.deepEqual(calls[0].body.assignees, ['someone-else']);
});

test('create_issue cap holds against parallel calls and refunds failed creates', async (t) => {
  let fail = true;
  const originalFetch = global.fetch;
  const originalToken = process.env.GATEWAY_GITHUB_TOKEN;
  process.env.GATEWAY_GITHUB_TOKEN = 'synthetic-token';
  t.after(() => {
    global.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.GATEWAY_GITHUB_TOKEN; else process.env.GATEWAY_GITHUB_TOKEN = originalToken;
  });
  global.fetch = async (url, init = {}) => {
    await new Promise((r) => setTimeout(r, 10));
    if (fail) return Response.json({ message: 'Validation Failed' }, { status: 422 });
    const body = JSON.parse(init.body);
    return Response.json({ html_url: 'https://github.com/acme/events/issues/1', number: 1, title: body.title, assignees: [] }, { status: 201 });
  };
  const tools = buildIssueTools({ issues: { max_per_user_per_hour: 1 } });
  const args = { repo: 'acme/events', title: 'Bug', body: 'Steps' };
  assert.match(await tools.create_issue.execute(args), /Error creating issue: Validation Failed/);
  fail = false;
  const results = await Promise.all([tools.create_issue.execute(args), tools.create_issue.execute(args)]);
  assert.equal(results.filter((r) => /Issue created/.test(r)).length, 1);
  assert.equal(results.filter((r) => /issue limit reached/.test(r)).length, 1);
});
