import { claudeAccountToken } from "@/lib/claude-account";
import { isFeatureEnabled } from "@/lib/features";

export type HarnessLoginCaller = {
  userId: number;
  /** Started from a signed-in browser, not an API key: only then do personal connections reach the pane. */
  interactive?: boolean;
};

export class HarnessLoginError extends Error {
  status = 409;
  code = "claude_account_required";
}

/**
 * Env for a harness pane so it runs on the caller's own login. Claude Code with
 * `sessions.claude_account` on: the caller's saved token as CLAUDE_CODE_OAUTH_TOKEN
 * (and no API key, which Claude Code would otherwise prefer). Everyone needs one,
 * admins included: there's no fallback to the server's login or API key. Anything else: no env.
 */
export function harnessLoginEnv(
  kind: string | null | undefined,
  caller: HarnessLoginCaller | null | undefined,
  deps: { enabled?: () => boolean; token?: (userId: number) => string | null } = {},
): Record<string, string> {
  if (kind !== "claude" || !caller) return {};
  const enabled = deps.enabled ?? (() => isFeatureEnabled("sessions.claude_account"));
  if (!enabled()) return {};
  const token = (deps.token ?? claudeAccountToken)(caller.userId);
  if (token) return { CLAUDE_CODE_OAUTH_TOKEN: token, ANTHROPIC_API_KEY: "" };
  throw new HarnessLoginError("Connect your Claude account to start Claude Code. It runs on your own Claude subscription.");
}
