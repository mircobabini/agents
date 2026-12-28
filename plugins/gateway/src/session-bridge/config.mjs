import path from 'node:path';
import { ANDROID_WORKSPACE_ID, androidUserId } from './android-thread.mjs';

export function normalizeLiveSessionsConfig(value) {
  if (value?.enabled !== true) return { enabled: false };
  if (value.remote || value.relay) throw new Error('Live sessions require a local gateway; remote relays are not supported');
  if (value.android !== undefined && (!value.android || typeof value.android !== 'object' || Array.isArray(value.android) || (value.android.enabled !== undefined && typeof value.android.enabled !== 'boolean'))) {
    throw new Error('live_sessions.android must be an object with a boolean enabled');
  }
  const android = { enabled: value.android?.enabled === true };
  // An android-only bridge needs no Slack identities at all.
  const slackless = android.enabled && value.workspaces === undefined && value.workspace === undefined && value.allowedUserIds === undefined;
  const workspaces = slackless ? {} : value.workspaces ?? { [value.workspace ?? '']: { allowedUserIds: value.allowedUserIds } };
  if (!workspaces || Array.isArray(workspaces) || typeof workspaces !== 'object' || (!slackless && !Object.keys(workspaces).length)) throw new Error('live_sessions.workspaces is required');
  for (const [workspace, access] of Object.entries(workspaces)) {
    if (!workspace.trim() || workspace === 'undefined') throw new Error('live_sessions.workspace is required');
    if (workspace === ANDROID_WORKSPACE_ID) throw new Error('live_sessions.workspaces cannot use the reserved android key');
    if (!Array.isArray(access?.allowedUserIds) || !access.allowedUserIds.length || access.allowedUserIds.some((id) => !/^[UW][A-Z0-9]{1,31}$/.test(id))) throw new Error('live_sessions requires explicit Slack user IDs');
  }
  if (typeof value.stateDir !== 'string' || !path.isAbsolute(value.stateDir)) throw new Error('live_sessions.stateDir must be absolute');
  if (!Array.isArray(value.servers) || !value.servers.length) throw new Error('live_sessions.servers is required');
  const ids = new Set();
  const sessions = new Set();
  const servers = value.servers.map((s) => {
    if (!s || !/^[A-Za-z0-9_-]{1,80}$/.test(s.id) || !/^[A-Za-z0-9_-]{1,80}$/.test(s.session) || ids.has(s.id)) throw new Error('Invalid or repeated Herdr server');
    ids.add(s.id);
    if (sessions.has(s.session)) throw new Error('Repeated Herdr session');
    sessions.add(s.session);
    if (s.claudeTranscriptRoot && (!path.isAbsolute(s.claudeTranscriptRoot) || s.claudeEmptyComposerAcknowledged !== true)) throw new Error('Claude requires an absolute transcript root and accepted empty-composer limitation');
    if (s.piConnectionDir && !path.isAbsolute(s.piConnectionDir)) throw new Error('Pi registry must be absolute');
    const terminals = new Set();
    if (s.connections !== undefined && !Array.isArray(s.connections)) throw new Error('Native connections must be an array');
    for (const c of s.connections ?? []) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(c?.terminalId ?? '') || !/^[A-Za-z0-9-]{1,128}$/.test(c?.sessionId ?? '') || terminals.has(c.terminalId)) throw new Error('Invalid or repeated native identity');
      terminals.add(c.terminalId);
      if (!['pi', 'codex'].includes(c.harness) || !c.terminalId || !c.sessionId || typeof c.endpoint !== 'string') throw new Error('Invalid native connection');
      if (c.harness === 'pi' && (!path.isAbsolute(c.endpoint) || typeof c.token !== 'string' || c.token.length < 16)) throw new Error('Pi requires a local authenticated socket');
      if (c.harness === 'codex' && !c.endpoint.startsWith('unix:///')) throw new Error('Codex bridge requires a local Unix endpoint');
      if (c.harness === 'codex' && (typeof c.codexTranscriptRoot !== 'string' || !path.isAbsolute(c.codexTranscriptRoot))) throw new Error('Codex bridge requires an explicit absolute transcript root');
    }
    return { ...s, connections: s.connections ?? [] };
  });
  const spawn = value.spawn ?? {};
  if (spawn.cwdRoots !== undefined && (!Array.isArray(spawn.cwdRoots) || spawn.cwdRoots.some((p) => typeof p !== 'string' || !path.isAbsolute(p)))) throw new Error('live_sessions.spawn.cwdRoots must be absolute paths');
  if (spawn.enabled === true && !(spawn.cwdRoots ?? []).length) throw new Error('live_sessions.spawn.enabled requires at least one cwdRoots entry');
  const spawnConfig = { enabled: spawn.enabled === true, cwdRoots: (spawn.cwdRoots ?? []).map((p) => path.resolve(p)), defaultCwd: typeof spawn.defaultCwd === 'string' && path.isAbsolute(spawn.defaultCwd) ? path.resolve(spawn.defaultCwd) : null };
  return { enabled: true, android, spawn: spawnConfig, workspace: value.workspace, allowedUserIds: value.allowedUserIds, workspaces, stateDir: path.resolve(value.stateDir), servers, humanName: value.humanName || 'User', meta: value.meta ?? { enabled: false }, postCommentary: value.postCommentary === true, binary: value.binary || 'herdr' };
}

// live_sessions.android acts as platforms.android.person, who must be an
// explicit admin: the app's shared secret is the only identity proof.
export function resolveAndroidBridgeIdentity(deployment) {
  const personId = deployment?.platforms?.android?.person;
  const person = typeof personId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(personId) && !['admins', 'slack_users'].includes(personId)
    ? deployment?.people?.[personId] : null;
  if (!person || typeof person !== 'object' || person.admin !== true) {
    throw new Error('live_sessions.android requires platforms.android.person to name an admin in people');
  }
  // Terminal input must not be one bearer secret away from the network.
  const host = String(deployment?.platforms?.android?.host ?? '127.0.0.1').trim().toLowerCase();
  if (!(host === 'localhost' || host === '::1' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host))) {
    throw new Error('live_sessions.android requires platforms.android.host to be a loopback address');
  }
  return { userId: androidUserId(personId), personId, canonicalAdmin: true, source: 'platforms.android.person' };
}
