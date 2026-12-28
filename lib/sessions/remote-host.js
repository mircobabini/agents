/**
 * Client for bin/herdr-host-agent.mjs: a herdr server on another machine.
 * `exec` runs one herdr CLI call there; `fs` reads that machine's session logs
 * with the same shapes transcript.js uses for local disk. A host that doesn't
 * answer is skipped for a few seconds, so one dead box can't stall every poll.
 */

const FS_TIMEOUT_MS = 5000;
const READ_TIMEOUT_MS = 15000;
const DOWN_MS = 5000;
const PING_TIMEOUT_MS = 1500;
const READ_MAX = 4 * 1024 * 1024;

export class RemoteHostError extends Error {
  constructor(message, status = 502, code = 'host_unreachable', extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

/**
 * `url` is the agent's base URL (http or https), `token` its bearer key, `name`
 * the server key (for messages and cache ids). `timeouts` overrides the defaults
 * ({ fs, ping } in ms).
 */
export function remoteHost({ url, token, name, timeouts = {} }) {
  const fsTimeout = timeouts.fs ?? FS_TIMEOUT_MS;
  const pingTimeout = timeouts.ping ?? PING_TIMEOUT_MS;
  const base = String(url).replace(/\/+$/, '');
  let downUntil = 0;

  const post = (path, body, timeout) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeout),
  });

  // After a timeout: a short ping tells a slow call (host answers) from a host that
  // drops packets or hangs (no answer), which is then skipped like a refused one.
  let pinging = null;
  function checkAfterTimeout() {
    pinging ??= post('/v1/ping', {}, pingTimeout)
      .then(async (res) => { await res.arrayBuffer(); return res.ok; }, () => false)
      .then((ok) => { if (!ok) downUntil = Date.now() + DOWN_MS; })
      .finally(() => { pinging = null; });
    return pinging;
  }

  async function call(path, body, { timeout = fsTimeout, raw = false } = {}) {
    if (Date.now() < downUntil) throw new RemoteHostError(`herdr host ${name} is unreachable`);
    const timedOut = async () => {
      await checkAfterTimeout();
      return Date.now() < downUntil
        ? new RemoteHostError(`herdr host ${name} is unreachable (no answer)`)
        : new RemoteHostError(`herdr host ${name} timed out`, 504, 'host_timeout');
    };
    let res;
    try {
      res = await post(path, body, timeout);
    } catch (err) {
      if (err?.name === 'TimeoutError') throw await timedOut();
      downUntil = Date.now() + DOWN_MS;
      throw new RemoteHostError(`herdr host ${name} is unreachable (${err?.cause?.code || err?.message || 'failed'})`);
    }
    if (!res.ok) {
      let e = null;
      try { e = (await res.json())?.error; } catch { /* not JSON */ }
      const status = res.status === 401 ? 502 : res.status;
      const code = res.status === 401 ? 'host_auth_failed' : e?.code || 'host_error';
      throw new RemoteHostError(e?.message || `herdr host ${name} answered ${res.status}`, status, code, { fsCode: e?.code });
    }
    // The timeout still runs while the body arrives.
    try {
      return raw ? Buffer.from(await res.arrayBuffer()) : await res.json();
    } catch (err) {
      if (err?.name === 'TimeoutError') throw await timedOut();
      throw new RemoteHostError(`herdr host ${name} sent a bad answer (${err?.message || 'unreadable'})`, 502, 'host_error');
    }
  }

  // Errors the way fs/promises throws them, so transcript code's ENOENT handling holds.
  async function fsCall(path, body, opts) {
    try {
      return await call(path, body, opts);
    } catch (err) {
      if (err instanceof RemoteHostError && err.fsCode === 'not_found') {
        const e = new Error(`ENOENT: ${body?.path ?? ''}`);
        e.code = 'ENOENT';
        throw e;
      }
      throw err;
    }
  }

  const statOf = (s) => ({
    size: s.size, mtimeMs: s.mtimeMs, ino: s.ino,
    isFile: () => !!s.isFile, isDirectory: () => !!s.isDirectory,
  });

  const fs = {
    id: `remote:${name}`,
    async stat(path) { return statOf(await fsCall('/v1/fs/stat', { path })); },
    async realpath(path) { return (await fsCall('/v1/fs/realpath', { path })).path; },
    async readdir(path, opts = {}) {
      const { entries } = await fsCall('/v1/fs/readdir', { path });
      if (!opts.withFileTypes) return entries.map((e) => e.name);
      return entries.map((e) => ({ name: e.name, isFile: () => !!e.isFile, isDirectory: () => !!e.isDirectory }));
    },
    async open(path) {
      return {
        // fs FileHandle.read(buffer, offset, length, position), split into READ_MAX requests.
        async read(buf, offset, length, position) {
          let done = 0;
          while (done < length) {
            const want = Math.min(READ_MAX, length - done);
            const bytes = await fsCall('/v1/fs/read', { path, offset: position + done, length: want }, { timeout: READ_TIMEOUT_MS, raw: true });
            bytes.copy(buf, offset + done);
            done += bytes.length;
            if (bytes.length < want) break;
          }
          return { bytesRead: done, buffer: buf };
        },
        async close() {},
      };
    },
  };

  /** One herdr CLI call on the host; resolves to stdout, rejects like execFile (stdout/stderr/code) or with RemoteHostError. */
  async function exec(args, { timeout = 10000 } = {}) {
    const r = await call('/v1/herdr', { args, timeout }, { timeout: timeout + 3000 });
    if (r.exitCode === 0) return { stdout: String(r.stdout ?? '') };
    const err = new Error(r.error || `herdr exited ${r.exitCode}`);
    err.stdout = String(r.stdout ?? '');
    err.stderr = String(r.stderr ?? '');
    err.code = r.errno || r.exitCode;
    throw err;
  }

  return { url: base, exec, fs };
}
