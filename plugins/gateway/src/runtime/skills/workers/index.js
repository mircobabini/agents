import { LocalClaudeWorker } from "./local-claude.js";
import { ApiWorker } from "./api.js";
import { ExecWorker } from "./exec.js";

/**
 * Worker factory. Selection order:
 *   1. skill frontmatter `worker:` (per-skill pin — consolidated skills can
 *      run on a cheap catalog model while everything else keeps the default)
 *   2. deployment.skills.workers.by_tag[<skill tag>]
 *   3. deployment.skills.workers.default
 *   4. "local-claude"
 *
 * Kinds:
 *   - local-claude: spawn `claude -p` (the CLI's subscription or API key).
 *   - api: agentic loop over the deployment's provider catalog (see api.js).
 *   - exec: run the skill's own `command`, no LLM (see exec.js).
 *   - pi: documented but not implemented.
 *
 * Quota fallback: `skills.workers.quota_fallback: { worker, model }` retries a
 * run once on another worker when the primary dies on quota (see runner.js).
 * Exec runs never fall back.
 *
 * Data boundary: the api worker sends the whole skill prompt, including the
 * recent thread context, to the provider that hosts the chosen model. Pinning
 * a third-party catalog model (per skill, by tag, or as quota_fallback) is a
 * deployment decision about where that conversation data may go.
 */

/** The worker kind createWorker() would pick for this skill (same order). */
export function resolveWorkerKind({ deployment, frontmatter } = {}) {
  const config = deployment?.skills?.workers || {};
  if (frontmatter?.worker) return String(frontmatter.worker).trim();
  const byTag = config.by_tag || {};
  const tags = Array.isArray(frontmatter?.tags) ? frontmatter.tags : [];
  for (const tag of tags) {
    if (byTag[tag]) return byTag[tag];
  }
  return config.default || "local-claude";
}

export function createWorker({ deployment, skillName, frontmatter }) {
  return instantiate(resolveWorkerKind({ deployment, frontmatter }), { deployment, skillName, frontmatter });
}

/** Direct instantiation by kind — used by the runner's quota fallback. */
export function createWorkerOfKind(kind, args) {
  return instantiate(kind, args);
}

// Extra worker kinds registered at runtime (a plugin's own worker, or a stub
// in tests). Built-in kind names cannot be overridden.
const registeredKinds = new Map();

export function registerWorkerKind(kind, WorkerClass) {
  if (["local-claude", "api", "exec", "pi"].includes(kind)) {
    throw new Error(`Cannot override built-in worker kind: ${kind}`);
  }
  registeredKinds.set(kind, WorkerClass);
}

function instantiate(kind, args) {
  switch (kind) {
    case "local-claude":
      return new LocalClaudeWorker(args);
    case "api":
      return new ApiWorker(args);
    case "exec":
      return new ExecWorker(args);
    case "pi":
      throw new Error("Pi worker not implemented in v1. See PLAN-skills.md rabbit holes.");
    default: {
      const Registered = registeredKinds.get(kind);
      if (Registered) return new Registered(args);
      throw new Error(`Unknown worker kind: ${kind}`);
    }
  }
}
