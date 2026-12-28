import { randomBytes } from 'node:crypto';
import { mkdir, lstat, realpath, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { registerPiSessionBridge } from './pi-extension.mjs';

async function privateDirectory(directory) {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) || await realpath(directory) !== directory) throw new Error('Pi registry must be private and canonical');
}

export async function readPiRegistration(directory, terminalId) {
  if (!/^term_[A-Za-z0-9_-]+$/.test(terminalId)) return null;
  await privateDirectory(directory);
  const filename = path.join(directory, `${terminalId}.json`);
  let info;
  try { info = await lstat(filename); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) || info.size > 16384) throw new Error('Invalid Pi registration');
  const descriptor = JSON.parse(await readFile(filename, 'utf8'));
  if (descriptor.harness !== 'pi' || descriptor.terminalId !== terminalId || !/^[A-Za-z0-9-]{1,128}$/.test(descriptor.sessionId ?? '') || descriptor.endpoint !== path.join(directory, `${terminalId}.sock`) || typeof descriptor.token !== 'string' || descriptor.token.length < 32) throw new Error('Invalid Pi registration identity');
  return descriptor;
}

export function registerLocalPiSessionBridge(pi, { directory, env = process.env }) {
  if (env.HERDR_ENV !== '1' || !/^term_[A-Za-z0-9_-]+$/.test(env.HERDR_TERMINAL_ID ?? '')) return null;
  const terminalId = env.HERDR_TERMINAL_ID;
  const token = randomBytes(32).toString('hex');
  const endpoint = path.join(directory, `${terminalId}.sock`);
  const bridge = registerPiSessionBridge(pi, { env, socketPath: endpoint, token });
  pi.on('session_start', async (_event, ctx) => {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await privateDirectory(directory);
    const filename = path.join(directory, `${terminalId}.json`);
    const temp = `${filename}.${randomBytes(8).toString('hex')}.tmp`;
    await writeFile(temp, JSON.stringify({ harness: 'pi', terminalId, sessionId: ctx.sessionManager.getSessionId(), endpoint, token }), { mode: 0o600, flag: 'wx' });
    await rename(temp, filename);
  });
  return bridge;
}
