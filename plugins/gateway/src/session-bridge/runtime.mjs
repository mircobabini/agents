import { createRequire } from 'node:module';
import { mkdir, lstat, realpath, chmod } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { normalizeLiveSessionsConfig, resolveAndroidBridgeIdentity } from './config.mjs';
import { ANDROID_THREAD_ID, ANDROID_WORKSPACE_ID, androidThread, isAndroidThread } from './android-thread.mjs';
import { parseSessionControl } from './ingress-policy.mjs';
import { BridgeBindingStore } from './binding-store.mjs';
import { BridgeOutputStore } from './output-store.mjs';
import { SessionFileStore } from './session-files.mjs';
import { HerdrNativeHub } from './herdr-native.mjs';
import { LiveSessionBridge } from './service.mjs';
import { SessionOutputPump } from './output-pump.mjs';
import { SessionMetaAdapter } from './meta.mjs';
import { BindingLifecycleCoordinator, BindingLifecycleNoticeStore, BindingLifecycleNoticePump } from './lifecycle-notices.mjs';
import { QueueOutcomeNoticeStore, QueueOutcomeNoticePump } from './queue-outcome-notices.mjs';
import { createSessionArtifactPublisher } from './artifact-publisher.mjs';
import { createSlackBridgeIo, resolveSessionBridgeIdentity } from '../platforms/slack/session-bridge-seam.js';
import { createSessionAttachmentIntake } from '../platforms/slack/session-attachments.js';
import { rankSessions } from './session-match.mjs';
import { createAndroidAttachmentIntake, createAndroidBridgeIo, createAndroidUploadClient } from '../platforms/android/session-bridge-io.js';
const require = createRequire(import.meta.url);
const NATIVE_FIELDS = ['serverId', 'terminalId', 'nativeSessionId'];
const nativeKeyOf = (native) => NATIVE_FIELDS.map((key) => native?.[key] ?? '').join('\u0000');
// Android thread meta reasons for each binding end_reason.
const ANDROID_END_REASONS = { detached: 'detached', native_exit: 'exited', reattached: 'displaced', native_output_reset: 'reset', thread_deleted: 'thread_deleted',
  android_disabled: 'android_disabled', android_unavailable: 'android_unavailable' };

export async function createLiveSessionRuntime({ deployment, clientFactory = null, run = undefined }) {
  const config = normalizeLiveSessionsConfig(deployment.live_sessions);
  if (!config.enabled) return null;
  for (const [workspace, access] of Object.entries(config.workspaces)) for (const id of access.allowedUserIds) {
    if (!Object.values(deployment.people ?? {}).some((p) => p?.admin === true && p.slack_ids?.[workspace] === id)) throw new Error('Every live-session identity must map to an explicit canonical admin');
  }
  const androidIdentity = config.android.enabled ? resolveAndroidBridgeIdentity(deployment) : null;
  await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
  const root = await lstat(config.stateDir);
  if (!root.isDirectory() || root.isSymbolicLink() || (root.mode & 0o077) || await realpath(config.stateDir) !== config.stateDir) throw new Error('Session state root must be private and canonical');
  const dbPath = path.join(config.stateDir, 'bridge.sqlite');
  try { if ((await lstat(dbPath)).isSymbolicLink()) throw new Error('Session database symlink is not allowed'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const Database = require('better-sqlite3');
  const db = new Database(dbPath);
  try {
  await chmod(dbPath, 0o600);
  db.pragma('journal_mode = WAL');
  const store = new BridgeBindingStore(db);
  const outputStore = new BridgeOutputStore(db);
  const lifecycleStore = new BindingLifecycleNoticeStore(db);
  const lifecycle = new BindingLifecycleCoordinator(store, lifecycleStore);
  const files = new SessionFileStore({ root: path.join(config.stateDir, 'files') });
  if (!clientFactory) clientFactory = (await import('./adapters/native-clients.mjs')).createNativeClient;
  const native = new HerdrNativeHub({ servers: config.servers, database: db, binary: config.binary, clientFactory, ...(run ? { run } : {}) });
  // Remember harness/cwd/pane per native session so android rows can name them.
  const liveInfo = new Map();
  const listLive = native.listLive.bind(native);
  native.listLive = async () => {
    const live = await listLive();
    for (const session of live) liveInfo.set(nativeKeyOf(session.native), { harness: session.harness ?? null, cwd: session.cwd ?? null, title: session.summary ?? null, paneId: session.paneId ?? null });
    return live;
  };
  const queueNotices = new QueueOutcomeNoticeStore(db);
  queueNotices.reconcileStartup();
  const metaAdapter = new SessionMetaAdapter({ config: config.meta });
  const connections = new Map();
  const slackFor = (workspaceId) => {
    const slack = [...connections.values()].find((connection) => connection.workspaceId === workspaceId);
    if (!slack) throw new Error('Bound Slack workspace is unavailable');
    return slack;
  };
  const meta = { async respond({ bindingId, text, snapshot }) {
    const result = await metaAdapter.chat({ bindingKey: bindingId, text, snapshot: { session: { agent: snapshot.harness, state: snapshot.state }, publicEvents: snapshot.lastFinal ? [{ type: 'final', text: snapshot.lastFinal }] : [], ...snapshot } });
    return result.enabled === false ? 'Separate session commentary is not configured.' : result.text;
  } };
  const services = new Map(Object.entries(config.workspaces).map(([workspace, access]) => [workspace,
    new LiveSessionBridge({ store, native, outputStore, lifecycle, meta, trustedSlackUserIds: access.allowedUserIds,
      artifactPublisher: {
        describe: (input) => connections.get(workspace).publisher.describe(input),
        publish: (input) => slackFor(input.workspaceId).publisher.publish(input),
      },
      attachmentIntake: (input) => slackFor(input.workspaceId).intake(input),
    }),
  ]));
  let android = null;
  const androidFor = () => {
    if (!android) throw new Error('The Android app channel is unavailable');
    return android;
  };
  // Binding ids for android message meta; harness comes from the live listing.
  const androidBindingMeta = (threadId) => {
    const binding = store.getByThread({ slack: androidThread(threadId) });
    if (!binding) return null;
    return { server_id: binding.native.serverId, terminal_id: binding.native.terminalId, native_session_id: binding.native.nativeSessionId,
      harness: liveInfo.get(nativeKeyOf(binding.native))?.harness ?? null };
  };
  const ioFor = (thread) => {
    if (isAndroidThread(thread)) return createAndroidBridgeIo(androidFor().client, { threadId: thread.threadTs, bindingMeta: () => androidBindingMeta(thread.threadTs) });
    const slack = slackFor(thread.workspaceId);
    return createSlackBridgeIo(slack.client, { channelId: thread.channelId, threadTs: thread.threadTs, botUserId: slack.botUserId });
  };
  const androidService = androidIdentity ? new LiveSessionBridge({ store, native, outputStore, lifecycle, meta, trustedSlackUserIds: [androidIdentity.userId],
    artifactPublisher: {
      describe: (input) => androidFor().publisher.describe(input),
      publish: (input) => androidFor().publisher.publish(input),
    },
    attachmentIntake: (input) => androidFor().intake(input),
  }) : null;
  const pump = new SessionOutputPump({ bindingStore: store, outputStore, native, humanName: config.humanName, postCommentary: config.postCommentary,
    ioFactory: async (binding) => ioFor(binding.slack),
  });
  const lifecyclePump = new BindingLifecycleNoticePump({ store: lifecycleStore, ioFactory: async (thread) => ioFor(thread) });
  const queueNoticePump = new QueueOutcomeNoticePump({ store: queueNotices, ioFactory: async (thread) => ioFor(thread) });
  // Mirror android binding state onto app thread meta. Rows touched since the
  // last pass are re-applied idempotently, so every bind/detach/exit path
  // (android, Slack displacement, native exit) converges within one poll.
  let androidWatermark = null;
  let androidSync = Promise.resolve();
  const sessionMatches = (session, binding) => Boolean(session) && session.server_id === binding.native.serverId
    && session.terminal_id === binding.native.terminalId && session.native_session_id === binding.native.nativeSessionId
    && session.bound_at === binding.createdAt;
  // Every android row touched since `since`, oldest revision first, paged so
  // a large backlog never drops the newest rows.
  const androidRows = (since) => {
    const rows = [];
    for (let after = 0; ;) {
      const page = store.listByWorkspace({ workspaceId: ANDROID_WORKSPACE_ID, updatedSince: since, afterRevision: after, limit: 500 });
      rows.push(...page);
      if (page.length < 500) return rows;
      after = page.at(-1).revision;
    }
  };
  const releaseAndroidBindings = (reason) => {
    let released = 0;
    for (const binding of androidRows(null)) {
      if (binding.state !== 'active') continue;
      try { store.detach({ bindingId: binding.id, revision: binding.revision, reason }); released += 1; }
      catch (error) { console.warn('[session-bridge] android binding release failed', error?.code ?? 'unknown'); }
    }
    return released;
  };
  // Lane off: android bindings left from an earlier boot must not keep native
  // sessions bound to threads that now chat with the model.
  if (!androidService) releaseAndroidBindings('android_disabled');
  const reconcileAndroidMeta = async () => {
    if (!android) return;
    const client = android.client;
    const startedAt = new Date().toISOString();
    for (const binding of androidRows(androidWatermark)) {
      const threadId = binding.slack.threadTs;
      if (!client.store.getThread(threadId)) continue;
      const current = client.threadMeta(threadId) ?? {};
      if (binding.state === 'active') {
        if (sessionMatches(current.session, binding)) continue;
        if (store.getByThread({ slack: binding.slack })?.id !== binding.id) continue;
        let info = liveInfo.get(nativeKeyOf(binding.native));
        if (!info) {
          await native.listLive().catch(() => []);
          info = liveInfo.get(nativeKeyOf(binding.native)) ?? {};
        }
        client.updateThreadMeta(threadId, { session: {
          host: binding.native.serverId, server_id: binding.native.serverId, terminal_id: binding.native.terminalId,
          pane_id: info.paneId ?? null, native_session_id: binding.native.nativeSessionId, harness: info.harness ?? null,
          cwd: info.cwd ?? null, title: info.title ?? null, bound_at: binding.createdAt,
        } });
      } else if (sessionMatches(current.session, binding)) {
        client.updateThreadMeta(threadId, { session: null, last_session: { ...current.session, ended_at: binding.endedAt ?? null,
          reason: ANDROID_END_REASONS[binding.endReason] ?? binding.endReason ?? binding.state } });
      }
    }
    androidWatermark = startedAt;
  };
  const syncAndroidMeta = () => {
    androidSync = androidSync.then(reconcileAndroidMeta).catch((error) => console.warn('[session-bridge] android thread meta sync failed', error?.message ?? 'unknown'));
    return androidSync;
  };
  const androidTarget = ({ userId, threadTs }) => {
    if (!androidService) throw new Error('Live sessions are not configured for the Android app');
    if (userId !== androidIdentity.personId && userId !== androidIdentity.userId) throw new Error('Live sessions are limited to canonical admins');
    if (!ANDROID_THREAD_ID.test(String(threadTs ?? '')) || !androidFor().client.store.getThread(threadTs)) throw new Error('Session tools need an Android app thread');
    return androidThread(threadTs);
  };
  const pending = new Set();
  let stopping = false;
  const requireAdmin = ({ workspace, userId }) => {
    const service = services.get(workspace);
    const slack = connections.get(workspace);
    if (!service || !slack) throw new Error('Live sessions are not configured for this workspace');
    const identity = resolveSessionBridgeIdentity(deployment, workspace, userId);
    if (identity.canonicalAdmin !== true) throw new Error('Live sessions are limited to canonical admins');
    return { service, slack, identity };
  };
  // Tool calls become ordinary DM ingress events so policy, dedup and fencing
  // stay in one place. The ts only needs to be a unique Slack-shaped id.
  const runViaService = async ({ platform, workspace, userId, channelId, threadTs, text }) => {
    if (platform === 'android') {
      const thread = androidTarget({ userId, threadTs });
      if (stopping) return { handled: true, disposition: 'reconnecting' };
      const event = { ...thread, ts: `tool_${randomBytes(9).toString('base64url')}`, userId: androidIdentity.userId, text, isDm: true, attachments: [] };
      const task = androidService.routeInbound({ event, identity: androidIdentity, io: ioFor(thread), source: 'tool' });
      pending.add(task);
      try { return await task; } finally { pending.delete(task); await syncAndroidMeta(); }
    }
    const { service, slack } = requireAdmin({ workspace, userId });
    if (!/^D[A-Z0-9]{1,31}$/.test(String(channelId ?? ''))) throw new Error('Session tools are limited to direct messages');
    const ts = `${Math.floor(Date.now() / 1000)}.${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`;
    const event = { workspaceId: slack.workspaceId, channelId, ts, threadTs: threadTs ?? ts, userId, text, isDm: true, attachments: [] };
    const io = createSlackBridgeIo(slack.client, { channelId, threadTs: event.threadTs, botUserId: slack.botUserId });
    if (stopping) return { handled: true, disposition: 'reconnecting' };
    const task = service.routeInbound({ event, identity: resolveSessionBridgeIdentity(deployment, workspace, userId), io, workspace, source: 'tool' });
    pending.add(task);
    try { return await task; } finally { pending.delete(task); }
  };
  let lifecycleTimer = null;
  const pollLifecycle = () => Promise.all([lifecyclePump.pollNow(), queueNoticePump.pollNow(), syncAndroidMeta()]).catch(() => console.warn('Session lifecycle notice poll failed'));
  const runtime = {
    async registerSlackWorkspace(connection) {
      if (!services.has(connection.workspace)) return;
      const slack = connections.get(connection.workspace);
      if (slack && slack.workspaceId !== connection.workspaceId) throw new Error('Configured Slack workspace changed identity');
      connections.set(connection.workspace, { ...connection,
        intake: createSessionAttachmentIntake({ client: connection.client, botToken: connection.botToken, workspaceId: connection.workspaceId, store: files }),
        publisher: createSessionArtifactPublisher({ stateRoot: config.stateDir, fileStore: files, client: connection.client }),
      });
    },
    // The android adapter registers its channel client at start, the same way
    // Slack workspaces register their Web API clients.
    // With the lane disabled the client still registers so thread meta can
    // record the bindings released at boot.
    async registerAndroidClient(client) {
      if (!client?.store || typeof client.threadMeta !== 'function' || typeof client.updateThreadMeta !== 'function') throw new Error('Invalid android channel client');
      android = androidService ? { client,
        intake: createAndroidAttachmentIntake({ androidClient: client, store: files }),
        publisher: createSessionArtifactPublisher({ stateRoot: config.stateDir, fileStore: files, client: createAndroidUploadClient(client, { bindingMeta: androidBindingMeta }) }),
      } : { client };
      androidWatermark = null;
      await syncAndroidMeta();
    },
    unregisterAndroidClient(client) {
      if (android?.client === client) android = null;
    },
    androidSessions: { enabled: Boolean(androidService), spawn: Boolean(androidService) && config.spawn.enabled },
    // Whether an android message belongs to the bridge: the thread has an
    // active binding, or the text is a session control word.
    // A bound thread wants the bridge even when no channel is registered, so
    // routeAndroidInbound can fail closed instead of starting a model turn.
    androidThreadWantsBridge({ threadId, text }) {
      if (!androidService || !ANDROID_THREAD_ID.test(String(threadId ?? ''))) return false;
      return Boolean(store.getByThread({ slack: androidThread(threadId) })) || Boolean(parseSessionControl(text));
    },
    async routeAndroidInbound({ threadId, messageId, text = '', attachments = [] }) {
      if (!androidService) return { handled: false };
      if (!ANDROID_THREAD_ID.test(String(threadId ?? ''))) throw new Error('Unknown android thread');
      const thread = androidThread(threadId);
      const bound = Boolean(store.getByThread({ slack: thread }));
      // A detached thread goes back to normal chat unless the text is a control.
      if (!bound && !parseSessionControl(text)) return { handled: false };
      if (!android?.intake) throw new Error('The Android channel is not registered with the session bridge');
      if (!android.client.store.getThread(threadId)) throw new Error('Unknown android thread');
      const event = { ...thread, ts: messageId, userId: androidIdentity.userId, text, isDm: true,
        attachments: attachments.map((file) => ({ providerFileId: file.id, filename: file.name, mime: file.mime, size: file.size, threadId })) };
      const io = ioFor(thread);
      if (stopping) {
        await io.postMessage({ text: 'The gateway is reconnecting. No new session action was attempted. Check the terminal before resending.', bridgeTone: 'error' });
        return { handled: true, disposition: 'reconnecting' };
      }
      const task = androidService.routeInbound({ event, identity: androidIdentity, io, source: 'android' });
      pending.add(task);
      try { return await task; } finally { pending.delete(task); await syncAndroidMeta(); }
    },
    // A deleted app thread must not keep a native session bound to nowhere.
    async androidThreadDeleted(threadId) {
      if (!ANDROID_THREAD_ID.test(String(threadId ?? ''))) return false;
      const binding = store.getByThread({ slack: androidThread(threadId) });
      if (!binding) return false;
      store.detach({ bindingId: binding.id, revision: binding.revision, reason: 'thread_deleted' });
      return true;
    },
    async routeInbound(input) {
      const service = services.get(input.workspace);
      if (!service) return { handled: false };
      if (connections.get(input.workspace)?.workspaceId !== input.event?.workspaceId) throw new Error('Slack workspace identity mismatch');
      input = { ...input, identity: resolveSessionBridgeIdentity(deployment, input.workspace, input.event.userId) };
      if (stopping) {
        await input.io?.postMessage({ text: 'The gateway is reconnecting. No new session action was attempted. Check the terminal before resending.' });
        return { handled: true, disposition: 'reconnecting' };
      }
      const task = service.routeInbound(input);
      pending.add(task);
      try { return await task; } finally { pending.delete(task); }
    },
    // Tool-facing entry points. Same identity proof and service path as the
    // bang commands: a caller-supplied identity is ignored and re-resolved.
    toolsAvailable: services.size > 0,
    androidToolsAvailable: Boolean(androidService),
    spawnEnabled: config.spawn.enabled,
    async listSessions({ platform, workspace, userId, channelId, threadTs, query = null }) {
      if (platform === 'android') {
        const thread = androidTarget({ userId, threadTs });
        const ranked = await androidService.listSessions({ slack: thread, userId: androidIdentity.userId, order: (live) => rankSessions(live, query) });
        return ranked.map((session, index) => ({ n: index + 1, handle: session.handle, harness: session.harness, title: session.summary,
          cwd: session.cwd ?? null, state: session.state ?? null, ...(session.score !== undefined ? { score: session.score } : {}) }));
      }
      const { service, slack } = requireAdmin({ workspace, userId });
      const ranked = await service.listSessions({ slack: { workspaceId: slack.workspaceId, channelId, threadTs }, userId, order: (live) => rankSessions(live, query) });
      return ranked.map((session, index) => ({ n: index + 1, handle: session.handle, harness: session.harness, title: session.summary,
        cwd: session.cwd ?? null, state: session.state ?? null, ...(session.score !== undefined ? { score: session.score } : {}) }));
    },
    async connectSession({ platform, workspace, userId, channelId, threadTs, handle }) {
      if (!/^[A-Za-z0-9-]{1,64}$/.test(String(handle ?? ''))) throw new Error('Invalid session handle');
      return runViaService({ platform, workspace, userId, channelId, threadTs, text: `session load ${handle}` });
    },
    async sendToSession({ platform, workspace, userId, channelId, threadTs, text, delivery = 'steer' }) {
      if (typeof text !== 'string' || !text.trim()) throw new Error('Text is required');
      if (!['steer', 'queue'].includes(delivery)) throw new Error('Invalid delivery mode');
      return runViaService({ platform, workspace, userId, channelId, threadTs, text: delivery === 'queue' ? `queue ${text}` : text });
    },
    async detachSession({ platform, workspace, userId, channelId, threadTs }) {
      return runViaService({ platform, workspace, userId, channelId, threadTs, text: 'session detach' });
    },
    async spawnSession({ platform, workspace, userId, channelId, threadTs, kind, model = null, cwd = null, label = null, connect = false }) {
      if (platform === 'android') androidTarget({ userId, threadTs });
      else requireAdmin({ workspace, userId });
      if (!config.spawn.enabled) throw new Error('Spawning sessions is disabled for this gateway');
      const targetCwd = cwd ?? config.spawn.defaultCwd ?? process.env.HOME;
      if (config.spawn.cwdRoots.length && !config.spawn.cwdRoots.some((root) => targetCwd === root || targetCwd.startsWith(root + path.sep))) throw new Error('Spawn cwd is outside the allowed roots');
      const spawned = await native.spawn({ kind, model, cwd: targetCwd, label });
      // Discovery needs the harness to report its identity; poll briefly.
      let session = null;
      for (let attempt = 0; attempt < 8 && !session; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const live = await native.listLive().catch(() => []);
        session = live.find((candidate) => candidate.terminalId === spawned.terminalId) ?? null;
      }
      const result = { spawned, discovered: Boolean(session), handle: session?.handle ?? null, title: session?.summary ?? null };
      if (session && connect) result.connection = await runViaService({ platform, workspace, userId, channelId, threadTs, text: `session load ${session.handle}` });
      return result;
    },
    hasBinding: (conversation) => (services.values().next().value ?? androidService).hasBinding(conversation),
    routeWatchedThread: (input) => (services.values().next().value ?? androidService).routeWatchedThread(input),
    start() {
      if (Object.keys(config.workspaces).some((workspace) => !connections.has(workspace))) throw new Error('Configured Slack bridge workspace did not connect');
      // The android channel failing to start must not take Slack sessions down.
      // An unregistered channel cannot receive output; release its sessions.
      if (androidService && !android?.intake) {
        const released = releaseAndroidBindings('android_unavailable');
        console.warn(`[session-bridge] live_sessions.android is enabled but the android channel did not register; released ${released} binding(s)`);
      }
      pump.start();
      if (!lifecycleTimer) lifecycleTimer = setInterval(() => void pollLifecycle(), 2000);
      void pollLifecycle();
    },
    async stop() {
      stopping = true;
      clearInterval(lifecycleTimer);
      lifecycleTimer = null;
      await pump.stop();
      await Promise.allSettled([...pending]);
      await pollLifecycle();
      await native.close();
      db.close();
    },
  };
  return runtime;
  } catch (error) { db.close(); throw error; }
}
