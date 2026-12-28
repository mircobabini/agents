import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { readdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import { readPiRegistration } from './adapters/pi-registration.mjs';
import { ClaudeTranscriptReader } from './transcripts/claude-transcript.mjs';

const runFile = promisify(execFile);
const nativeKey = (n) => JSON.stringify([n.serverId, n.terminalId, n.nativeSessionId]);
const handleFor = (n) => createHash('sha256').update(nativeKey(n)).digest('hex').slice(0, 12);
const same = (a, b) => a && b && nativeKey(a) === nativeKey(b);
const SPAWN_KINDS = new Set(['claude', 'codex', 'pi']);
const SPAWN_MODEL_FLAGS = {
  claude: (model) => ['--model', model],
  codex: (model) => ['-m', model],
  pi: (model) => ['--model', model],
};

export class HerdrNativeHub {
  constructor({ servers, database, binary = 'herdr', run = runFile, clientFactory = null }) {
    this.servers = servers;
    this.db = database;
    this.binary = binary;
    this.run = run;
    this.clientFactory = clientFactory;
    this.records = new Map();
    this.locks = new Map();
    this.db.exec(`CREATE TABLE IF NOT EXISTS bridge_herdr_inputs (
      id TEXT PRIMARY KEY, native_key TEXT NOT NULL, text TEXT NOT NULL,
      state TEXT NOT NULL, created_at INTEGER NOT NULL, input_message_id TEXT,
      payload_json TEXT
    )`);
    const inputColumns = new Set(this.db.prepare('PRAGMA table_info(bridge_herdr_inputs)').all().map((column) => column.name));
    if (!inputColumns.has('payload_json')) this.db.exec('ALTER TABLE bridge_herdr_inputs ADD COLUMN payload_json TEXT');
  }

  async command(server, args, { timeout = 5000 } = {}) {
    const { stdout } = await this.run(this.binary, ['--session', server.session, ...args], { timeout, maxBuffer: 2 * 1024 * 1024 });
    const result = stdout?.trim() ? JSON.parse(stdout) : null;
    if (result?.error) throw new Error('Herdr command failed');
    return result?.result;
  }

  // Open a new Herdr tab and start an interactive agent in it. Returns the
  // pane's terminal id; discovery picks the session up once the harness
  // reports its identity (Claude after the first prompt, Pi via registration).
  async spawn({ serverId, kind, model = null, cwd, label = null, timeoutMs = 45000 }) {
    const server = this.servers.find((s) => s.id === serverId) ?? this.servers[0];
    if (!server) throw new Error('No Herdr server is configured');
    if (!SPAWN_KINDS.has(kind)) throw new Error('Unsupported agent kind');
    if (model !== null && !/^[A-Za-z0-9._:/-]{1,80}$/.test(model)) throw new Error('Invalid model id');
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.includes('\0')) throw new Error('Spawn cwd must be an absolute path');
    const name = (label ?? `${kind} via Slack`).replace(/[^\w .:/-]/g, '').slice(0, 60) || kind;
    const created = await this.command(server, ['tab', 'create', '--cwd', cwd, '--label', name, '--no-focus']);
    const pane = created?.root_pane;
    if (!pane?.pane_id || !pane?.terminal_id) throw new Error('Herdr did not return the new pane');
    const agentArgs = model ? SPAWN_MODEL_FLAGS[kind](model) : [];
    try {
      await this.command(server, ['agent', 'start', name, '--kind', kind, '--pane', pane.pane_id, '--timeout', String(timeoutMs), ...(agentArgs.length ? ['--', ...agentArgs] : [])], { timeout: timeoutMs + 5000 });
    } catch (error) {
      await this.command(server, ['tab', 'close', created.tab?.tab_id ?? pane.tab_id]).catch(() => {});
      throw error;
    }
    return { serverId: server.id, terminalId: pane.terminal_id, paneId: pane.pane_id, tabId: created.tab?.tab_id ?? pane.tab_id, kind, model, cwd, label: name };
  }

  async listLive() {
    const sessions = [];
    let lastError;
    for (const server of this.servers) {
      try {
      const result = await this.command(server, ['pane', 'list']);
      if (!Array.isArray(result?.panes)) throw new Error('Herdr did not return live pane metadata');
      for (const pane of result.panes) {
        let record;
        try { record = await this.#record(server, pane); } catch (error) {
          lastError = error;
          console.warn('[session-bridge] Native session discovery failed', server.id, pane.terminal_id, error.code ?? error.name);
          continue;
        }
        if (!record) continue;
        sessions.push({ handle: record.handle, native: record.native, harness: record.harness,
          summary: pane.terminal_title_stripped || pane.terminal_title || record.summary || path.basename(pane.cwd || '') || 'Native session',
          cwd: typeof pane.cwd === 'string' ? pane.cwd : null, state: pane.agent_status ?? null, terminalId: pane.terminal_id, paneId: pane.pane_id ?? null });
      }
      } catch (error) {
        lastError = error;
        console.warn('[session-bridge] Server discovery failed', server.id, error.code ?? error.name);
      }
    }
    if (lastError && !sessions.length) throw lastError;
    return sessions;
  }

  #skip(server, pane, reason) {
    console.warn('[session-bridge] skipped pane', server.id, pane.terminal_id, pane.agent ?? 'none', reason);
    return null;
  }

  async #record(server, pane) {
    const metadata = pane.agent_session;
    if (!metadata || metadata.agent !== pane.agent) return this.#skip(server, pane, 'no matching agent_session');
    let sessionId = metadata.kind === 'id' ? metadata.value : null;
    const connection = server.connections?.find((c) => c.terminalId === pane.terminal_id)
      ?? (pane.agent === 'pi' && server.piConnectionDir ? await readPiRegistration(server.piConnectionDir, pane.terminal_id) : null);
    if (!sessionId && connection) sessionId = connection.sessionId;
    if (!sessionId || !/^[a-zA-Z0-9-]{1,128}$/.test(sessionId)) return this.#skip(server, pane, connection ? 'invalid session id' : 'no session id or registration');
    const native = { serverId: server.id, terminalId: pane.terminal_id, nativeSessionId: sessionId };
    const key = nativeKey(native);
    let record = this.records.get(key);
    if (record?.client?.closed) { await record.client.close(); this.records.delete(key); record = null; }
    if (record) { record.pane = pane; return record; }
    if (pane.agent === 'claude' && server.claudeTranscriptRoot && server.claudeEmptyComposerAcknowledged === true) {
      const transcriptPath = await this.#findTranscript(server.claudeTranscriptRoot, sessionId);
      if (!transcriptPath) return this.#skip(server, pane, 'no transcript for session id');
      record = { native, server, pane, harness: 'claude', reader: new ClaudeTranscriptReader({ sessionId, transcriptPath }), transcriptPath };
    } else if (connection && connection.harness === pane.agent && connection.sessionId === sessionId && this.clientFactory) {
      const client = await this.clientFactory({ ...connection, native });
      let snapshot;
      try { snapshot = await client.snapshot(); } catch (error) { await client.close(); throw error; }
      if (pane.agent === 'codex' && snapshot.fullOutputCapability !== true) {
        await client.close();
        return this.#skip(server, pane, 'codex full-output capability missing');
      }
      const transcriptPath = snapshot.thread?.path ?? snapshot.session?.file ?? (metadata.kind === 'path' ? metadata.value : null);
      if (metadata.kind === 'path' && transcriptPath !== metadata.value) { await client.close(); return this.#skip(server, pane, 'transcript path mismatch'); }
      record = { native, server, pane, harness: pane.agent, client, transcriptPath };
    } else return this.#skip(server, pane, pane.agent === 'claude' ? 'claude transcript root not configured or unacknowledged' : 'no connection descriptor');
    record.handle = handleFor(native);
    this.records.set(key, record);
    return record;
  }

  async #findTranscript(root, sessionId) {
    const rootStat = await lstat(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('Invalid Claude transcript root');
    const matches = [];
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const candidate = path.join(root, entry.name, `${sessionId}.jsonl`);
      try {
        const info = await lstat(candidate);
        if (info.isFile() && !info.isSymbolicLink()) matches.push(candidate);
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (matches.length > 1) throw new Error('Native transcript identity is ambiguous');
    return matches[0] ?? null;
  }

  async #current(native) {
    let record = this.records.get(nativeKey(native));
    if (!record) {
      await this.listLive();
      record = this.records.get(nativeKey(native));
    }
    if (!record) return null;
    const result = await this.command(record.server, ['pane', 'list']);
    if (!Array.isArray(result?.panes)) throw new Error('Herdr live identity is unavailable');
    const pane = result.panes.find((p) => p.terminal_id === native.terminalId);
    if (!pane || pane.agent !== record.harness) return null;
    const expected = pane.agent_session;
    if (!expected || expected.agent !== record.harness) return null;
    if (expected.kind === 'id' && expected.value !== native.nativeSessionId) return null;
    if (expected.kind === 'path' && (!record.transcriptPath || path.resolve(expected.value ?? '') !== path.resolve(record.transcriptPath))) return null;
    if (!['path', 'id'].includes(expected.kind)) return null;
    record.pane = pane;
    return record;
  }

  async getLive(native) {
    const record = await this.#current(native);
    if (!record) return null;
    const clientSnapshot = record.client ? await record.client.snapshot() : {};
    const capabilities = record.harness === 'codex'
      ? [...new Set([...(clientSnapshot.capabilities ?? []).filter((value) => value !== 'interrupt_current'), 'steer', 'queue', 'interrupt'])]
      : clientSnapshot.capabilities ?? ['steer', 'queue', 'interrupt'];
    return { ...record.snapshot, ...clientSnapshot, native: record.native, harness: record.harness, state: record.harness === 'pi' && typeof clientSnapshot.idle === 'boolean' ? (clientSnapshot.idle && !clientSnapshot.startupPending ? 'idle' : 'working') : record.pane.agent_status, lastFinal: record.lastFinal ?? clientSnapshot.lastFinal, capabilities };
  }

  async bootstrap(native) {
    const record = await this.#current(native);
    if (!record) throw new Error('Native session exited');
    if (record.client) return record.client.bootstrap();
    let cursor;
    const text = new Map();
    for (let page = 0; page < 256; page++) {
      const result = await record.reader.poll(cursor);
      cursor = result.cursor;
      for (const event of result.events) {
        if (event.metadata) record.snapshot = { ...record.snapshot, ...event.metadata };
        if (event.type === 'output') text.set(event.messageId, event.text);
        if (event.type === 'final' && text.has(event.messageId)) record.lastFinal = text.get(event.messageId);
      }
      if (text.size > 256) { const last = [...text.entries()].slice(-128); text.clear(); for (const pair of last) text.set(...pair); }
      if (!result.hasMore) { record.publicTexts = text; return cursor; }
    }
    throw new Error('Transcript bootstrap exceeded its bounded scan');
  }

  async readOutput({ native, cursor }) {
    const record = await this.#current(native);
    if (!record) return { alive: false, cursor, events: [], snapshot: { native, state: 'disconnected' } };
    if (record.client) {
      const result = await record.client.readOutput({ cursor });
      if (record.harness === 'codex') this.#classifyCodexInputs(record, result.events ?? []);
      this.#observeClientAdmission(record, result);
      // Output reads are asynchronous. Re-pin the live pane before they are
      // allowed to trigger one locally queued follow-up.
      const current = await this.#current(native);
      if (current && ['idle', 'done'].includes(current.pane.agent_status)) await this.#drain(native);
      const snapshot = current ? await this.getLive(native) : { native, harness: record.harness, state: 'disconnected' };
      return { ...result, alive: Boolean(current) && result.alive !== false, snapshot: { ...result.snapshot, ...snapshot } };
    }
    const result = await record.reader.poll(cursor);
    const key = nativeKey(native);
    record.publicTexts ??= new Map();
    for (const event of result.events) {
      if (event.metadata) record.snapshot = { ...record.snapshot, ...event.metadata };
      if (event.type === 'output') record.publicTexts.set(event.messageId, event.text);
      if (event.type === 'final') {
        record.lastFinal = record.publicTexts.get(event.messageId) ?? record.lastFinal;
        if (record.snapshot) delete record.snapshot.turnStartedAt;
      }
      if (event.type === 'input') {
        record.snapshot ??= {};
        record.snapshot.turnStartedAt ??= event.at ?? Date.now();
        const marker = /^\[Slack bridge:([A-Za-z0-9:_-]+)\]/.exec(event.text);
        const echo = marker ? this.db.prepare("SELECT id,text,state FROM bridge_herdr_inputs WHERE native_key=? AND id=?").get(key, marker[1]) : null;
        event.source = marker ? (echo && echo.text === event.text && echo.state === 'scheduled' ? 'slack' : 'unknown') : 'terminal';
        if (event.source === 'slack') this.db.prepare('UPDATE bridge_herdr_inputs SET input_message_id=? WHERE id=?').run(event.messageId, echo.id);
      }
    }
    if (record.publicTexts.size > 256) record.publicTexts = new Map([...record.publicTexts].slice(-128));
    if (['idle', 'done'].includes(record.pane.agent_status)) await this.#drain(native);
    return { alive: true, cursor: result.cursor, events: result.events, snapshot: await this.getLive(native), reset: result.reset };
  }

  async submit({ native, text = '', attachments = [], delivery, requestId }) {
    if (!['steer', 'queue'].includes(delivery)) throw new Error('Unsupported native delivery mode');
    return this.#serialize(native, async () => {
      const record = await this.#current(native);
      if (!record) throw new Error('Native session identity changed');
      if (record.client && delivery === 'queue') {
        const id = this.#validateRequest(requestId);
        const payload = this.#clientPayload(record.harness, text, attachments);
        const key = nativeKey(native);
        const prior = this.db.prepare('SELECT state,native_key,text,payload_json FROM bridge_herdr_inputs WHERE id=?').get(id);
        if (prior && prior.native_key !== key) throw new Error('Native request identity was reused across sessions');
        if (prior && (prior.text !== payload.text || prior.payload_json !== payload.json)) {
          throw new Error('Native request identity was reused with different input');
        }
        if (prior) return { status: prior.state === 'queued' ? 'accepted' : 'scheduled' };
        this.db.prepare('INSERT INTO bridge_herdr_inputs (id,native_key,text,state,created_at,payload_json) VALUES (?,?,?,?,?,?)')
          .run(id, key, payload.text, 'queued', Date.now(), payload.json);
        if (['idle', 'done'].includes(record.pane.agent_status)) await this.#drainLocked(native);
        return { status: 'accepted', admission: 'gateway_durable_queue', requestId: id };
      }
      if (record.client && record.harness === 'codex') {
        const id = this.#validateRequest(requestId);
        const payload = this.#clientPayload(record.harness, text, attachments);
        const key = nativeKey(native);
        const prior = this.db.prepare('SELECT state,native_key,text,payload_json FROM bridge_herdr_inputs WHERE id=?').get(id);
        if (prior && prior.native_key !== key) throw new Error('Native request identity was reused across sessions');
        if (prior && (prior.text !== payload.text || prior.payload_json !== payload.json)) throw new Error('Native request identity was reused with different input');
        if (prior) return { status: 'scheduled' };
        this.db.prepare('INSERT INTO bridge_herdr_inputs (id,native_key,text,state,created_at,payload_json) VALUES (?,?,?,?,?,?)')
          .run(id, key, payload.text, 'dispatching', Date.now(), payload.json);
        return this.#submitCodex(record, { id, ...payload.value });
      }
      if (record.client) {
        const receipt = await record.client.submit({ text, attachments, delivery, requestId });
        this.#recordClientAdmission(record, requestId, receipt);
        return receipt;
      }
      const pieces = [text || 'Please inspect the attached input.'];
      for (const attachment of attachments) {
        if (!path.isAbsolute(attachment.path) || /[\x00-\x1f\x7f]/.test(attachment.path)) throw new Error('Claude attachment path must be absolute without control characters');
        pieces.push(`Attachment ${attachment.type === 'image' ? 'image' : 'file'} path: ${attachment.path}`);
      }
      if (!/^[A-Za-z0-9:_-]{1,128}$/.test(requestId)) throw new Error('Invalid native request identity');
      const prompt = `[Slack bridge:${requestId}]\n${pieces.join('\n')}`;
      if (Buffer.byteLength(prompt) > 32000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(prompt)) throw new Error('Native input contains unsupported controls or exceeds size limit');
      const prior = this.db.prepare('SELECT state,native_key FROM bridge_herdr_inputs WHERE id=?').get(requestId);
      if (prior && prior.native_key !== nativeKey(native)) throw new Error('Native request identity was reused across sessions');
      if (prior) return { status: prior.state === 'queued' ? 'accepted' : 'scheduled' };
      this.db.prepare('INSERT INTO bridge_herdr_inputs (id,native_key,text,state,created_at) VALUES (?,?,?,?,?)').run(requestId, nativeKey(native), prompt, delivery === 'queue' ? 'queued' : 'dispatching', Date.now());
      if (delivery === 'queue') return { status: 'accepted' };
      return this.#paste(record, prompt, requestId);
    });
  }

  async #paste(record, prompt, id) {
    const current = await this.#current(record.native);
    if (!current || !same(current.native, record.native) || !['idle', 'done', 'working'].includes(current.pane.agent_status)) {
      this.db.prepare("UPDATE bridge_herdr_inputs SET state='rejected' WHERE id=?").run(id);
      throw new Error('Native input is not currently available');
    }
    try {
      await this.command(current.server, ['pane', 'send-text', current.pane.pane_id, prompt]);
      await new Promise((resolve) => setTimeout(resolve, 350));
      const ready = await this.#current(record.native);
      if (!ready || !['idle', 'done', 'working'].includes(ready.pane.agent_status)) throw new Error('Native occupant changed before submit');
      await this.command(ready.server, ['pane', 'send-keys', ready.pane.pane_id, 'enter']);
    }
    catch (error) { this.db.prepare("UPDATE bridge_herdr_inputs SET state='uncertain' WHERE id=?").run(id); throw error; }
    this.db.prepare("UPDATE bridge_herdr_inputs SET state='scheduled' WHERE id=?").run(id);
    const after = await this.#current(record.native);
    if (!after) throw new Error('Native occupant changed during submission');
    return { status: 'scheduled' };
  }

  async #drain(native) {
    return this.#serialize(native, async () => {
      await this.#drainLocked(native);
    });
  }

  async #drainLocked(native) {
    const record = await this.#current(native);
    if (!record || !['idle', 'done'].includes(record.pane.agent_status)) return;
    if (record.client) {
      const readiness = this.#clientReadiness(await record.client.snapshot(), record.harness);
      if (!readiness.idle || record.bridgeAdmission) return;
    }
    const item = this.db.prepare("SELECT q.* FROM bridge_herdr_inputs q JOIN bridge_inbound_claims i ON i.claim_id=q.id JOIN bridge_bindings b ON b.id=i.binding_id AND b.revision=i.binding_revision WHERE q.native_key=? AND q.state='queued' AND b.state='active' ORDER BY q.created_at,q.rowid LIMIT 1").get(nativeKey(native));
    if (!item) return;
    this.db.prepare("UPDATE bridge_herdr_inputs SET state='dispatching' WHERE id=? AND state='queued'").run(item.id);
    if (record.client) {
      const payload = this.#parseClientPayload(record.harness, item);
      await this.#submitQueuedClient(record, { id: item.id, ...payload });
    } else await this.#paste(record, item.text, item.id);
  }

  async interrupt({ native, requestId }) {
    return this.#serialize(native, async () => {
      this.db.prepare("UPDATE bridge_herdr_inputs SET state='canceled' WHERE native_key=? AND state='queued'").run(nativeKey(native));
      const record = await this.#current(native);
      if (!record) throw new Error('Native session identity changed');
      if (record.client && record.harness === 'codex') {
        const readiness = this.#clientReadiness(await record.client.snapshot(), record.harness);
        if (readiness.idle && !record.bridgeAdmission) return { status: 'accepted' };
        const receipt = await record.client.interrupt({ requestId, cancelQueued: false });
        if (record.bridgeAdmission) record.bridgeAdmission.stopping = true;
        return receipt;
      }
      if (record.client) {
        const readiness = this.#clientReadiness(await record.client.snapshot(), record.harness);
        if (readiness.idle && !record.bridgeAdmission) return { status: 'accepted' };
        const receipt = await record.client.interrupt({ requestId, cancelQueued: true });
        if (record.bridgeAdmission) record.bridgeAdmission.stopping = true;
        return receipt;
      }
      if (['idle', 'done'].includes(record.pane.agent_status)) return { status: 'accepted' };
      if (record.pane.agent_status !== 'working') throw new Error('Use the terminal to resolve its current dialog');
      await this.command(record.server, ['pane', 'send-keys', record.pane.pane_id, 'esc']);
      return { status: 'accepted' };
    });
  }

  #serialize(native, action) {
    const key = nativeKey(native);
    const pending = (this.locks.get(key) ?? Promise.resolve()).catch(() => {}).then(action);
    this.locks.set(key, pending);
    return pending.finally(() => { if (this.locks.get(key) === pending) this.locks.delete(key); });
  }

  #validateRequest(requestId) {
    if (!/^[A-Za-z0-9:_-]{1,128}$/.test(requestId)) throw new Error('Invalid native request identity');
    return requestId;
  }

  #clientPayload(harness, text, attachments) {
    if (typeof text !== 'string' || !Array.isArray(attachments)) throw new Error('Invalid native input payload');
    if (!text.trim() && attachments.length === 0) throw new Error('Native input payload is empty');
    for (const [index, attachment] of attachments.entries()) {
      const supportedPath = ['image', 'file'].includes(attachment?.type) && typeof attachment.path === 'string' && path.isAbsolute(attachment.path);
      const supportedImageUrl = attachment?.type === 'image' && typeof attachment.url === 'string';
      const supportedImageData = attachment?.type === 'image' && typeof attachment.data === 'string' && typeof attachment.mimeType === 'string';
      const supported = harness === 'codex' ? supportedPath || supportedImageUrl : supportedPath || supportedImageData;
      if (!supported) throw new Error(`Unsupported ${harness} attachment at index ${index}`);
    }
    const effectiveText = harness === 'codex' && !text.trim() ? 'Please inspect the attached input.' : text;
    const value = { text, attachments };
    const json = JSON.stringify(value);
    if (Buffer.byteLength(json) > 1024 * 1024) throw new Error('Codex input payload exceeds size limit');
    return { text: effectiveText, value, json };
  }

  #parseClientPayload(harness, item) {
    if (typeof item.payload_json !== 'string') throw new Error('Queued native input has no durable payload');
    let value;
    try { value = JSON.parse(item.payload_json); } catch { throw new Error('Queued native input payload is corrupt'); }
    const normalized = this.#clientPayload(harness, value?.text, value?.attachments);
    if (normalized.text !== item.text || normalized.json !== item.payload_json) throw new Error('Queued native input payload does not match its ledger');
    return normalized.value;
  }

  async #submitQueuedClient(record, { id, text, attachments }) {
    try {
      const current = await this.#current(record.native);
      if (!current || !same(current.native, record.native)) throw new Error('Native input is not currently available');
      const readiness = this.#clientReadiness(await current.client.snapshot(), current.harness);
      if (!['idle', 'done'].includes(current.pane.agent_status) || !readiness.idle || current.bridgeAdmission) {
        this.db.prepare("UPDATE bridge_herdr_inputs SET state='queued' WHERE id=? AND state='dispatching'").run(id);
        return;
      }
      const receipt = await current.client.submit({ text, attachments, delivery: 'steer', requestId: id });
      if (!['accepted', 'scheduled'].includes(receipt?.status)) throw new Error('Native input was not acknowledged');
      this.db.prepare("UPDATE bridge_herdr_inputs SET state='scheduled' WHERE id=? AND state='dispatching'").run(id);
      this.#recordClientAdmission(record, id, receipt);
    } catch (error) {
      this.db.prepare("UPDATE bridge_herdr_inputs SET state='uncertain' WHERE id=? AND state='dispatching'").run(id);
      throw error;
    }
  }

  async #submitCodex(record, { id, text, attachments }) {
    try {
      const current = await this.#current(record.native);
      if (!current || !same(current.native, record.native)) throw new Error('Native input is not currently available');
      const receipt = await current.client.submit({ text, attachments, delivery: 'steer', requestId: id });
      if (receipt?.status !== 'accepted') throw new Error('Codex input was not acknowledged');
      this.db.prepare("UPDATE bridge_herdr_inputs SET state='scheduled' WHERE id=? AND state='dispatching'").run(id);
      this.#recordClientAdmission(record, id, receipt);
      return receipt;
    } catch (error) {
      this.db.prepare("UPDATE bridge_herdr_inputs SET state='uncertain' WHERE id=? AND state='dispatching'").run(id);
      throw error;
    }
  }

  #classifyCodexInputs(record, events) {
    const key = nativeKey(record.native);
    for (const event of events) {
      if (event.type !== 'input' || event.source !== 'unknown' || typeof event.clientUserMessageId !== 'string') continue;
      const echo = this.db.prepare('SELECT id,text,state FROM bridge_herdr_inputs WHERE native_key=? AND id=?').get(key, event.clientUserMessageId);
      event.source = echo && echo.text === event.text && echo.state === 'scheduled' ? 'slack' : 'unknown';
      if (event.source === 'slack') this.db.prepare('UPDATE bridge_herdr_inputs SET input_message_id=? WHERE id=?').run(event.messageId, echo.id);
    }
  }

  #recordClientAdmission(record, requestId, receipt) {
    if (!['accepted', 'scheduled'].includes(receipt?.status)) return;
    record.bridgeAdmission = {
      requestId,
      seenActive: record.harness === 'codex' ? Boolean(receipt.result?.turn?.id) : receipt.dispatched === true,
      stopping: false,
    };
  }

  #observeClientAdmission(record, result) {
    const admission = record.bridgeAdmission;
    if (!admission) return;
    let completed = false;
    for (const event of result.events ?? []) {
      const matchingInput = record.harness === 'codex'
        ? event.type === 'input' && event.clientUserMessageId === admission.requestId
        : event.type === 'submitted_input' && event.source !== 'terminal';
      if (matchingInput || event.type === 'turn_start' || (event.type === 'status' && event.status !== 'idle')) admission.seenActive = true;
      if (admission.seenActive && ['final', 'turn_end'].includes(event.type)) completed = true;
    }
    const readiness = this.#clientReadiness(result.snapshot, record.harness);
    if (readiness.active) admission.seenActive = true;
    if ((completed && readiness.idle) || (admission.stopping && readiness.idle && admission.seenActive)) {
      record.bridgeAdmission = null;
    }
  }

  #clientReadiness(snapshot, harness) {
    if (harness === 'codex') {
      const status = snapshot?.thread?.status?.type ?? snapshot?.thread?.status;
      const active = Boolean(snapshot?.activeTurnId) || ['active', 'running', 'working', 'inProgress'].includes(status);
      return { active, idle: !active && ['idle', 'done'].includes(status) };
    }
    const active = snapshot?.idle === false || snapshot?.pending === true || snapshot?.isStreaming === true || snapshot?.agentRunning === true;
    return { active, idle: !active && snapshot?.idle === true && snapshot?.pending !== true };
  }

  async close() { await Promise.all([...this.records.values()].map((r) => r.client?.close())); }
}
