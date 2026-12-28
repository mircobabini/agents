import { getDb } from "@/lib/db";
import { deleteUserPluginSecret, getUserPluginSecret, getUserPluginSecretMeta, setUserPluginSecret } from "@/lib/secrets";

// A person's GitHub token for sessions: stored encrypted, never returned, used only by the
// app's GitHub proxy while they've lent it to a session (lib/sessions/github-grants.ts).
// Also who their sessions' commits are by: their name and a commit email.
const PLUGIN = "github-account";
const NAME = "token";
const COMMIT_EMAIL = "commit-email";

const TOKEN = /^(github_pat_[A-Za-z0-9_]{20,255}|gh[pousr]_[A-Za-z0-9]{20,255})$/;
const EMAIL = /^[^\s@<>"',;]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;

export type GitHubAccountStatus = {
  connected: boolean;
  login: string | null;
  last4: string | null;
  updatedAt: string | null;
  /** The email session commits use, and whether the person chose it. */
  commitEmail: string | null;
  commitEmailCustom: boolean;
  /** Where commitEmail comes from. */
  commitEmailSource: "custom" | "github" | "signin" | null;
};
type Saved = { token?: unknown; login?: unknown; id?: unknown; name?: unknown };
type Account = { token: string; login: string; id: number | null; name: string };

export function isGitHubToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN.test(value);
}

export function isCommitEmail(value: unknown): value is string {
  return typeof value === "string" && EMAIL.test(value);
}

function saved(userId: number): Account | null {
  try {
    const v = getUserPluginSecret<Saved>(userId, PLUGIN, NAME)?.value;
    if (!v || !isGitHubToken(v.token)) return null;
    return {
      token: v.token,
      login: typeof v.login === "string" ? v.login : "",
      id: typeof v.id === "number" && Number.isSafeInteger(v.id) ? v.id : null,
      name: typeof v.name === "string" ? v.name : "",
    };
  } catch {
    return null;
  }
}

function customCommitEmail(userId: number): string | null {
  try {
    const v = getUserPluginSecret<{ email?: unknown }>(userId, PLUGIN, COMMIT_EMAIL)?.value?.email;
    return isCommitEmail(v) ? v : null;
  } catch {
    return null;
  }
}

/** GitHub's no-reply address for an account: always linked to it, and allowed when the real email is private. */
export function noreplyEmail(id: number, login: string): string {
  return `${id}+${login}@users.noreply.github.com`;
}

/**
 * Who a person's session commits are by. Email: the one they chose, else their GitHub
 * no-reply address (when a token is saved), else their sign-in email. Null when nothing fits.
 */
export function commitIdentity(userId: number): { name: string; email: string; source: "custom" | "github" | "signin" } | null {
  const user = getDb().prepare("SELECT name, email FROM users WHERE id = ?").get(userId) as { name: string | null; email: string | null } | undefined;
  const account = saved(userId);
  const custom = customCommitEmail(userId);
  const github = account?.id && account.login ? noreplyEmail(account.id, account.login) : null;
  const signin = isCommitEmail(user?.email) ? user!.email : null;
  const email = custom ?? github ?? signin;
  if (!email) return null;
  const source = custom ? "custom" : github ? "github" : "signin";
  const name = (user?.name || account?.name || account?.login || email.split("@")[0]).replace(/[\r\n\0<>]/g, "").trim().slice(0, 100);
  return { name: name || email.split("@")[0], email, source };
}

export function gitHubAccountStatus(userId: number): GitHubAccountStatus {
  const s = saved(userId);
  const who = commitIdentity(userId);
  const commit = { commitEmail: who?.email ?? null, commitEmailCustom: who?.source === "custom", commitEmailSource: who?.source ?? null };
  if (!s) return { connected: false, login: null, last4: null, updatedAt: null, ...commit };
  return { connected: true, login: s.login || null, last4: s.token.slice(-4), updatedAt: getUserPluginSecretMeta(userId, PLUGIN, NAME).updatedAt, ...commit };
}

/** The saved token, for the proxy only. */
export function gitHubToken(userId: number): string | null {
  return saved(userId)?.token ?? null;
}

/** Check the token with GitHub (`GET /user`), then save it with the account it belongs to. */
export async function saveGitHubToken(userId: number, raw: string, fetchImpl: typeof fetch = fetch): Promise<GitHubAccountStatus> {
  const token = raw.trim();
  if (!isGitHubToken(token)) throw new GitHubAccountError("That doesn't look like a GitHub token (github_pat_… or ghp_…)");
  let res: Response;
  try {
    res = await fetchImpl("https://api.github.com/user", { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "stranger-agents" }, signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new GitHubAccountError("Couldn't reach GitHub to check the token. Try again.", 502);
  }
  if (res.status === 401) throw new GitHubAccountError("GitHub didn't accept that token (expired or revoked?)");
  if (!res.ok) throw new GitHubAccountError(`GitHub answered ${res.status} when checking the token`, 502);
  const user = (await res.json().catch(() => ({}))) as { login?: unknown; id?: unknown; name?: unknown };
  setUserPluginSecret(userId, PLUGIN, NAME, {
    token,
    login: typeof user.login === "string" ? user.login : "",
    id: typeof user.id === "number" ? user.id : null,
    name: typeof user.name === "string" ? user.name : "",
  });
  return gitHubAccountStatus(userId);
}

/** Choose the commit email (null goes back to the default). */
export function setCommitEmail(userId: number, email: string | null): GitHubAccountStatus {
  if (email === null || email.trim() === "") {
    deleteUserPluginSecret(userId, PLUGIN, COMMIT_EMAIL);
  } else {
    const clean = email.trim();
    if (!isCommitEmail(clean)) throw new GitHubAccountError("That doesn't look like an email address");
    setUserPluginSecret(userId, PLUGIN, COMMIT_EMAIL, { email: clean });
  }
  return gitHubAccountStatus(userId);
}

export function deleteGitHubToken(userId: number): GitHubAccountStatus {
  deleteUserPluginSecret(userId, PLUGIN, NAME);
  return gitHubAccountStatus(userId);
}

export class GitHubAccountError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}
