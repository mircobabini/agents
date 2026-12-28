// Fuzzy ranking of live sessions against a free-text description such as
// "the claude session about the billing PR". Cheap token overlap over
// the harness, terminal title, and cwd; no transcript text is read here.
const STOP = new Set(['the', 'a', 'an', 'session', 'sessions', 'about', 'on', 'in', 'for', 'with', 'my', 'that', 'this', 'we', 'were', 'working', 'one', 'up', 'pull', 'open', 'connect', 'to', 'of', 'and', 'code']);

export function tokenize(value) {
  return String(value ?? '').toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length > 1 && !STOP.has(token));
}

export function scoreSession(session, queryTokens) {
  if (!queryTokens.length) return 0;
  const haystack = new Set([...tokenize(session.harness), ...tokenize(session.summary), ...tokenize(session.cwd)]);
  let hits = 0;
  for (const token of queryTokens) {
    if (haystack.has(token)) hits += 1;
    else if ([...haystack].some((word) => word.startsWith(token) || token.startsWith(word))) hits += 0.5;
  }
  return Math.round((hits / queryTokens.length) * 100) / 100;
}

export function rankSessions(sessions, query) {
  const tokens = tokenize(query);
  if (!tokens.length) return sessions.map((session) => ({ ...session }));
  return sessions
    .map((session) => ({ ...session, score: scoreSession(session, tokens) }))
    .sort((a, b) => b.score - a.score);
}
