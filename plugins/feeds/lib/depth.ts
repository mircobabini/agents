/**
 * Depth budgets for chat `read_url`.
 *
 * `read` used to mean a 5k head. That made summaries of long articles and
 * YouTube transcripts describe the opening and invent the rest. A body over
 * the old budget is promoted to `deep`. `skim` is still a glance.
 */

export type ReadDepth = "skim" | "read" | "deep";

export const DEPTH_BUDGETS: Record<ReadDepth, { head: number; tail: number }> = {
  skim: { head: 800, tail: 400 },
  read: { head: 5000, tail: 0 },
  deep: { head: Infinity, tail: 0 },
};

export function resolveDepth(body: string, requested: ReadDepth): ReadDepth {
  if (requested === "read" && (body?.length || 0) > DEPTH_BUDGETS.read.head) return "deep";
  return requested;
}

function truncationNotice(bodyLen: number, budget: { head: number; tail: number }): string {
  const shown = budget.head + budget.tail;
  const pct = Math.round((shown / bodyLen) * 100);
  const span = budget.tail
    ? `first ${budget.head.toLocaleString()} and last ${budget.tail.toLocaleString()}`
    : `the first ${budget.head.toLocaleString()}`;
  return (
    `\n\n[TRUNCATED: showing ${span} of ${bodyLen.toLocaleString()} characters (~${pct}%). ` +
    `You have NOT seen the rest. Pass depth='deep' for full content. ` +
    `Do not guess at the remainder or fill it in from other sources.]\n\n`
  );
}

export function applyDepth(
  body: string,
  requested: ReadDepth,
): {
  body: string;
  truncated: boolean;
  depth: ReadDepth;
  depthRequested: ReadDepth;
} {
  const depth = resolveDepth(body, requested);
  const budget = DEPTH_BUDGETS[depth];
  if (!body) return { body: "", truncated: false, depth, depthRequested: requested };
  if (!Number.isFinite(budget.head)) {
    return { body, truncated: false, depth, depthRequested: requested };
  }
  if (body.length <= budget.head + budget.tail) {
    return { body, truncated: false, depth, depthRequested: requested };
  }
  const head = body.slice(0, budget.head);
  const tail = budget.tail ? body.slice(-budget.tail) : "";
  const notice = truncationNotice(body.length, budget);
  return {
    body: tail ? `${head}${notice}${tail}` : `${head}${notice}`,
    truncated: true,
    depth,
    depthRequested: requested,
  };
}
