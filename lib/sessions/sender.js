// Who typed a message into a harness session: a "[From <name>]" tag in front of each web send.

const TAG = /^\[From ([^\]\r\n]{1,80})\] /;

/** Launch instructions (Claude Code) that explain the tag and the server's own Claude login. */
export const SENDER_NOTE = [
  'Messages sent from the Stranger Agents web app start with a tag like "[From Alex Parker]".',
  'That tag names the person writing to you in that message; it can differ from message to message when several people share a chat.',
  'Greet and address that person by that name.',
  'Any account email or name in your session context comes from how Claude is set up on this server and may be someone else, so never take who you are talking to from it.',
  "Don't repeat the tag in your replies.",
].join(' ');

/** A display name safe to put inside the tag (no brackets or line breaks), or null. */
export function cleanSenderName(name) {
  const s = String(name ?? '').replace(/[\[\]\r\n\t\0]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80).trim();
  return s || null;
}

/** `text` with the sender tag in front. Slash commands and `!` shell lines go through untouched. */
export function tagSender(text, name) {
  const who = cleanSenderName(name);
  const t = String(text ?? '');
  if (!t.trim()) return t;
  // Keep line-leading "[From " on later lines from looking like another coalesced sender tag.
  const escaped = t.replace(/(\r?\n)(\[From )/g, '$1 $2');
  if (!who || /^\s*[/!]/.test(escaped)) return escaped;
  return `[From ${who}] ${escaped.replace(/^\s+/, '')}`;
}

/** `{ text, from }` with a leading sender tag removed (`from` is null when there was none). */
export function stripSender(text) {
  const t = String(text ?? '');
  const m = TAG.exec(t);
  return m ? { text: t.slice(m[0].length), from: m[1] } : { text: t, from: null };
}

/**
 * Split a coalesced user turn (multiple `[From <name>] ` sends merged onto separate
 * lines by Antigravity) into individual `{ text, from }` items whenever any line outside
 * a closed fenced code block carries a sender tag.
 */
export function splitCoalescedSenders(text) {
  const t = String(text ?? '');
  const lines = t.split(/\r?\n/);
  // Only matched open/close ``` pairs mask tags so an unclosed fence in one send cannot swallow later sends.
  const fenced = new Array(lines.length).fill(false);
  let openAt = -1;
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*```/.test(lines[i])) continue;
    if (openAt < 0) openAt = i;
    else {
      for (let j = openAt; j <= i; j++) fenced[j] = true;
      openAt = -1;
    }
  }
  const parts = [];
  let sawTag = false;
  let current = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = !fenced[i] ? TAG.exec(line) : null;
    if (m) {
      sawTag = true;
      if (current) parts.push(current);
      current = { from: m[1], lines: [line.slice(m[0].length)] };
    } else if (current) {
      current.lines.push(line);
    } else {
      current = { from: null, lines: [line] };
    }
  }
  if (current) parts.push(current);
  if (!sawTag) return [stripSender(t)];
  const out = parts
    .map((p) => ({ text: p.lines.join('\n').trim(), from: p.from }))
    .filter((p) => p.text.length > 0);
  return out.length ? out : [stripSender(t)];
}

// Turn-1 briefings prepended for harnesses without --append-system-prompt (agy, codex, pi).
// Agent panes keep the briefing's line breaks; shell fallbacks and older logs fold it onto one line, so match either shape.
const LAUNCH_CONTEXT = /^(?:\[Decision cards\]\s[\s\S]*?\[End decision cards context\]|\[(?:Orchestrator mode|Managed worker) — threadId=[^\]\r\n]+\]\s[\s\S]*?\[End orchestrator context\])\s+/;

/** Remove a leading turn-1 launch briefing block when real prompt text follows it. */
export function stripLaunchContext(text) {
  const t = String(text ?? '');
  const m = LAUNCH_CONTEXT.exec(t);
  if (!m) return t;
  const rest = t.slice(m[0].length);
  return rest.trim() ? rest : t;
}
