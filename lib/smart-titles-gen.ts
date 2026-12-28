/**
 * In-process bookkeeping for the smart-titles pass (chat.smart_titles). No
 * imports, so lib/db.ts can bump a generation without pulling in the pass.
 *
 * A thread's generation goes up whenever its title resets to "New chat"; a pass
 * started under an older generation must not write. Title model calls are
 * capped per thread per process so a client can't re-trigger them forever.
 */
/** Title model calls per thread per generation (a reset starts a fresh allowance). */
export const MAX_TITLE_PASSES = 3;
/** Title model calls per thread per process, however many resets. */
export const MAX_TITLE_PASSES_TOTAL = 20;

type Attempts = { gen: number; inGen: number; total: number };

const g = globalThis as typeof globalThis & {
  __agentsSmartTitleGen?: Map<string, number>;
  __agentsSmartTitleAttempts2?: Map<string, Attempts>;
};
const gens = (g.__agentsSmartTitleGen ??= new Map());
const attempts = (g.__agentsSmartTitleAttempts2 ??= new Map());

export function titleGeneration(threadId: string): number {
  return gens.get(threadId) ?? 0;
}

export function bumpTitleGeneration(threadId: string): void {
  gens.set(threadId, titleGeneration(threadId) + 1);
}

/** True when nothing reset the thread since a pass captured `startGen`. */
export function passIsCurrent(threadId: string, startGen: number): boolean {
  return titleGeneration(threadId) === startGen;
}

/** Counts one title model call; false once the generation or the thread has used its allowance. */
export function claimTitleAttempt(threadId: string, gen = titleGeneration(threadId)): boolean {
  const prev = attempts.get(threadId);
  const cur: Attempts = prev && prev.gen === gen ? prev : { gen, inGen: 0, total: prev?.total ?? 0 };
  if (cur.inGen >= MAX_TITLE_PASSES || cur.total >= MAX_TITLE_PASSES_TOTAL) return false;
  attempts.set(threadId, { gen, inGen: cur.inGen + 1, total: cur.total + 1 });
  return true;
}

/** Drops a deleted thread's entries so the maps don't grow without bound. */
export function forgetTitleState(threadId: string): void {
  gens.delete(threadId);
  attempts.delete(threadId);
}
