/**
 * Delegate routing — pick an agent profile from task text using regex signals.
 *
 * Zero LLM cost: keyword signals score each routable profile; the high scorer
 * wins. Weak/tied signals fall back to the generic worker. The principle
 * (borrowed from AutoHub's model router): routing is cheap, reasoning is
 * expensive — keep the router dumb and fast.
 */
import { genericProfile, ROUTABLE_PROFILES, type DelegateProfile } from "./profiles";

const SIGNALS: Record<string, RegExp[]> = {
  analyst: [
    /\b(strateg|architect|analyz|evaluat|assess|trade.?off)\b/i,
    /\b(compare|competit|position|root cause|why (is|does|did))\b/i,
    /\b(security (review|audit)|design (decision|system))\b/i,
  ],
  writer: [
    /\b(write|draft|compose|rewrite|revise|edit)\b/i,
    /\b(blog post|article|email|newsletter|copy|outline|summary)\b/i,
  ],
  researcher: [
    /\b(research|investigate|find( out)?|look ?up|gather|search)\b/i,
    /\b(what|who|when|where|how many)\b/i,
    /\b(sources?|citation|background|context) (on|for|about)\b/i,
  ],
};

/** Score a profile slug against the task text. */
function score(slug: string, text: string): number {
  const signals = SIGNALS[slug] || [];
  return signals.reduce((n, re) => (re.test(text) ? n + 1 : n), 0);
}

/**
 * Route a task to the best-matching routable profile.
 * Requires a winning score ≥1 with no tie; otherwise returns the generic worker.
 */
export function routeProfile(task: string): DelegateProfile {
  const text = (task || "").toLowerCase();
  const scored = ROUTABLE_PROFILES.map((p) => ({ profile: p, score: score(p.slug, text) }))
    .sort((a, b) => b.score - a.score);

  const [top, second] = scored;
  if (!top || top.score === 0) return genericProfile();
  if (second && second.score === top.score) return genericProfile(); // tie → generic
  return top.profile;
}
