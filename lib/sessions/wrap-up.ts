/** Commands that wrap a session up; the reply to the latest one gets an Archive link. */
export const WRAP_UP_COMMAND = /^\/done(\s|$)/;
/** Skills that do the same when the agent runs them on request ("run /done now"). */
const WRAP_UP_SKILLS = new Set(["done"]);

type ToolLike = { name?: string; summary?: string } | string | null | undefined;
type TranscriptItem = { id: string; role: string; text: string; tool?: ToolLike };

function isWrapUpSkill(tool: ToolLike): boolean {
  if (!tool || typeof tool === "string") return false;
  // "Done", "someplugin:done", and "done <args>" all name the done skill.
  const skill = (tool.summary ?? "").trim().split(/\s/)[0].toLowerCase().replace(/^[\w-]+:/, "");
  return tool.name?.toLowerCase() === "skill" && WRAP_UP_SKILLS.has(skill);
}

/**
 * The last assistant reply of the latest wrap-up turn, and whether that turn
 * is still the newest (so the reply may still be streaming). A turn wraps up
 * when the user typed /done or the agent ran the done skill in it. Null when
 * there's no such turn or it has no reply yet.
 */
export function wrapUpReply(items: TranscriptItem[]): { id: string; latest: boolean } | null {
  // Turns start at user items; anything before the first user item is its own leading turn.
  const starts: number[] = [];
  items.forEach((it, i) => { if (it.role === "user") starts.push(i); });
  if (!starts.length || starts[0] !== 0) starts.unshift(0);
  for (let t = starts.length - 1; t >= 0; t--) {
    const from = starts[t];
    const to = t + 1 < starts.length ? starts[t + 1] : items.length;
    const turn = items.slice(from, to);
    const opener = turn[0];
    const wraps = (opener?.role === "user" && WRAP_UP_COMMAND.test(opener.text.trim())) || turn.some((it) => it.role === "tool" && isWrapUpSkill(it.tool));
    if (!wraps) continue;
    // A prompt queued mid-turn splits it; then the wrap-up's reply is the first one after.
    let at = -1;
    for (let i = to - 1; i >= from; i--) if (items[i].role === "assistant") { at = i; break; }
    if (at < 0) at = items.findIndex((it, i) => i >= to && it.role === "assistant");
    if (at < 0) return null;
    return { id: items[at].id, latest: !items.slice(at + 1).some((it) => it.role === "user") };
  }
  return null;
}
