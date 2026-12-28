import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveClaudeAccountToken, setupTokenError, setupTokenResult, setupTokenUrl, type ClaudeAccountStatus } from "@/lib/claude-account";

// Drives `claude setup-token` in a pseudo-terminal (util-linux `script`) so a person can sign in
// from the browser: start → show its sign-in URL, finish → type their code, keep the printed token.

const LOGIN_TTL_MS = 10 * 60 * 1000;
const URL_WAIT_MS = 45_000;
const TOKEN_WAIT_MS = 60_000;
const MAX_OUTPUT = 256 * 1024;
/** Unfinished sign-ins across all users at once. */
const MAX_PENDING = 20;

type PendingLogin = { proc: ChildProcess; home: string; output: string; url: string | null; timer: NodeJS.Timeout; exited: boolean; finishing: boolean; cancelled: boolean };

const pending = new Map<number, PendingLogin>();

export class ClaudeLoginError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = "claude_login_failed") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function claudeBin(): string {
  return process.env.CLAUDE_BIN || "claude";
}

/** Tear down one sign-in; the map entry goes only if it's still this one (a newer start may have replaced it). */
function stop(userId: number, p: PendingLogin) {
  if (pending.get(userId) === p) pending.delete(userId);
  clearTimeout(p.timer);
  if (!p.exited && p.proc.pid) {
    // The whole group: `script` and the `claude` it runs.
    try { process.kill(-p.proc.pid, "SIGKILL"); } catch { try { p.proc.kill("SIGKILL"); } catch { /* already gone */ } }
  }
  rmSync(p.home, { recursive: true, force: true });
}

function waitFor<T>(p: PendingLogin, pick: () => T | null, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      const v = pick();
      if (v !== null) return resolve(v);
      if (p.exited || Date.now() - started > ms) return resolve(null);
      setTimeout(tick, 200);
    };
    tick();
  });
}

/** Start a sign-in for this user (replacing any unfinished one) and return the URL they open. */
export async function startClaudeLogin(userId: number): Promise<{ url: string; expiresInSeconds: number }> {
  // Checked up front: otherwise the token is minted and then can't be saved.
  if (!claudeLoginsStorable()) throw new ClaudeLoginError("This server can't store Claude logins yet (STRANGER_AGENTS_SECRET_KEY isn't set)", 503, "claude_login_unavailable");
  const prev = pending.get(userId);
  if (prev?.finishing) throw new ClaudeLoginError("A sign-in is finishing. Wait a moment and try again.", 409, "claude_login_busy");
  if (prev) stop(userId, prev);
  if (pending.size >= MAX_PENDING) throw new ClaudeLoginError("Too many Claude sign-ins in progress. Try again in a few minutes.", 429, "claude_login_busy");
  // A throwaway HOME: setup-token only prints the token, and nothing should touch the service user's config.
  const home = mkdtempSync(join(tmpdir(), "claude-login-"));
  const env: Record<string, string> = {
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    TERM: "xterm-256color",
    LANG: process.env.LANG || "C.UTF-8",
    BROWSER: "/bin/true",
    CLAUDE_LOGIN_BIN: claudeBin(),
  };
  // Wide columns so the URL and token never wrap.
  const command = `stty cols 2000 rows 50; exec "$CLAUDE_LOGIN_BIN" setup-token`;
  const proc = spawn("script", ["-qfec", command, "/dev/null"], { env: env as unknown as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"], detached: true });
  const p: PendingLogin = { proc, home, output: "", url: null, exited: false, finishing: false, cancelled: false, timer: setTimeout(() => stop(userId, p), LOGIN_TTL_MS) };
  const take = (chunk: Buffer) => { p.output = (p.output + chunk.toString("utf8")).slice(-MAX_OUTPUT); };
  proc.stdout?.on("data", take);
  proc.stderr?.on("data", take);
  // A write after the process died (EPIPE) must not become an uncaught error.
  proc.stdin?.on("error", () => {});
  proc.on("exit", () => { p.exited = true; });
  proc.on("error", () => { p.exited = true; });
  pending.set(userId, p);

  const url = await waitFor(p, () => setupTokenUrl(p.output), URL_WAIT_MS);
  if (!url) {
    const replaced = pending.get(userId) !== p;
    stop(userId, p);
    if (replaced) throw new ClaudeLoginError("A newer sign-in replaced this one", 409, "claude_login_replaced");
    throw new ClaudeLoginError("Couldn't start the Claude sign-in on the server (is the claude CLI installed for the service user?)", 502, "claude_login_unavailable");
  }
  p.url = url;
  return { url, expiresInSeconds: Math.floor(LOGIN_TTL_MS / 1000) };
}

/** Type the code from Claude's page into the waiting sign-in and save the token it prints. */
export async function finishClaudeLogin(userId: number, code: string): Promise<ClaudeAccountStatus> {
  const p = pending.get(userId);
  if (!p || p.exited) {
    if (p) stop(userId, p);
    throw new ClaudeLoginError("That sign-in expired. Start again.", 409, "claude_login_expired");
  }
  if (p.finishing) throw new ClaudeLoginError("This sign-in is already finishing", 409, "claude_login_busy");
  const clean = code.trim();
  if (!clean || clean.length > 512 || /[\r\n\x00-\x1f]/.test(clean)) throw new ClaudeLoginError("Paste the code Claude showed you");
  p.finishing = true;
  const before = p.output.length;
  p.proc.stdin?.write(clean);
  await new Promise((r) => setTimeout(r, 300));
  p.proc.stdin?.write("\r");
  const token = await waitFor(p, () => setupTokenResult(p.output.slice(before)), TOKEN_WAIT_MS);
  const failure = token ? null : setupTokenError(p.output.slice(before));
  stop(userId, p);
  if (p.cancelled) throw new ClaudeLoginError("Disconnected while signing in", 409, "claude_login_cancelled");
  if (!token) throw new ClaudeLoginError(failure ? `Claude didn't accept that code: ${failure.slice(0, 160)}` : "Claude didn't return a token. Start again and paste a fresh code.", 400, "claude_login_rejected");
  return saveClaudeAccountToken(userId, token);
}

/** Cancel an unfinished sign-in; one that's finishing is marked so its token is never saved. */
export function cancelClaudeLogin(userId: number) {
  const p = pending.get(userId);
  if (!p) return;
  if (p.finishing) p.cancelled = true;
  else stop(userId, p);
}

/** Whether this server can store Claude logins at all. */
export function claudeLoginsStorable(): boolean {
  return !!process.env.STRANGER_AGENTS_SECRET_KEY;
}
