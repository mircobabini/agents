// Render public output as literal rich-text elements, never mention elements.
const STATES = new Map([
  ['idle', 'Ready'], ['done', 'Ready'], ['working', 'Working'],
  ['blocked', 'Waiting for terminal input'], ['disconnected', 'Disconnected'],
]);

function text(value, fallback = 'unknown', limit = 120) {
  return typeof value === 'string' && value.trim()
    ? Array.from(value.replace(/[\x00-\x1f\x7f]/g, ' ')).slice(0, limit).join('')
    : fallback;
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function sessionFooter(snapshot = {}) {
  const fields = [snapshot.harness, snapshot.model].filter((value) => typeof value === 'string' && value.trim()).map((value) => text(value));
  if (snapshot.effort) fields.push(`effort ${text(snapshot.effort)}`);
  const used = count(snapshot.context?.used);
  const capacity = count(snapshot.context?.capacity);
  if (used !== null && capacity !== null && capacity > 0 && used <= capacity) {
    fields.push(`context ${used}/${capacity} · ${capacity - used} left${snapshot.context.estimated === true ? ' (estimated)' : ''}`);
  } else if (used !== null && capacity === null) {
    fields.push(`context ${used} used · capacity unknown${snapshot.context.estimated === true ? ' (estimated)' : ''}`);
  }
  // Never infer context occupancy from cumulative API billing counters.
  const input = count(snapshot.usage?.input);
  const output = count(snapshot.usage?.output);
  if (input !== null || output !== null) {
    fields.push(`usage in ${input ?? '?'} / out ${output ?? '?'}`);
  }
  return fields.join(' · ');
}

export function buildSessionStatus(snapshot = {}, { now = Date.now() } = {}) {
  const state = snapshot.turnFinishedAt && snapshot.state === 'idle' ? 'Done' : STATES.get(snapshot.state) ?? 'State unknown';
  const parts = [state];
  if (snapshot.state === 'working' && Number.isFinite(snapshot.turnStartedAt) && Number.isFinite(now) && now >= snapshot.turnStartedAt) {
    parts.push(`${Math.floor((now - snapshot.turnStartedAt) / 1000)}s elapsed`);
  }
  // operationLabel must be an allowlisted adapter category, not arbitrary
  // command/tool input. Unknown categories are omitted rather than echoed.
  const operations = new Set(['command', 'read file', 'write file', 'edit file', 'search', 'find files', 'web search', 'read web page', 'agent task', 'tool']);
  if (snapshot.state === 'working' && operations.has(snapshot.operationLabel)) parts.push(snapshot.operationLabel);
  if (snapshot.state !== 'working' && snapshot.turnFinishedAt && Number.isFinite(snapshot.turnStartedAt)) parts.push(`${Math.max(0, Math.floor((snapshot.turnFinishedAt - snapshot.turnStartedAt) / 1000))}s`);
  const summary = toolSummary(snapshot.tools);
  if (summary) parts.push(summary);
  const headline = parts.join(' · ');
  return {
    text: headline,
    blocks: [
      { type: 'section', text: { type: 'plain_text', text: headline, emoji: false } },
      ...(sessionFooter(snapshot) ? [{ type: 'context', elements: [{ type: 'plain_text', text: sessionFooter(snapshot), emoji: false }] }] : []),
    ],
    unfurl_links: false, unfurl_media: false,
  };
}

export function richReplyBlock(value) {
  const elements = [];
  const inline = (text) => {
    const result = [];
    const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g;
    let offset = 0;
    for (const match of text.matchAll(pattern)) {
      if (match.index > offset) result.push({ type: 'text', text: text.slice(offset, match.index) });
      const code = match[0].startsWith('`');
      result.push({ type: 'text', text: match[0].slice(code ? 1 : 2, code ? -1 : -2), style: code ? { code: true } : { bold: true } });
      offset = match.index + match[0].length;
    }
    if (offset < text.length) result.push({ type: 'text', text: text.slice(offset) });
    return result.length ? result : [{ type: 'text', text: ' ' }];
  };
  for (const paragraph of value.split(/\n\s*\n/)) {
    const lines = paragraph.split('\n');
    if (lines.every((line, index) => /^\d{1,4}\. /.test(line) && Number.parseInt(line, 10) === Number.parseInt(lines[0], 10) + index)) {
      elements.push({ type: 'rich_text_list', style: 'ordered', offset: Number.parseInt(lines[0], 10) - 1,
        elements: lines.map((line) => ({ type: 'rich_text_section', elements: inline(line.replace(/^\d+\. /, '')) })) });
    } else elements.push({ type: 'rich_text_section', elements: inline(paragraph) });
  }
  return { type: 'rich_text', elements };
}

export function toolSummary(tools = {}) {
  const labels = { command: 'commands', read: 'file reads', write: 'file writes', edit: 'edits', search: 'searches', tool: 'other tools' };
  return Object.entries(labels).filter(([key]) => Number.isSafeInteger(tools[key]) && tools[key] > 0)
    .map(([key, label]) => `${tools[key]} ${label}`).join(' · ');
}

/** Public text only. Split rather than truncate; callers post each returned
 * message and persist native message IDs to avoid replay after reconnect.
 */
export function buildSessionReply(publicText, snapshot = {}) {
  if (typeof publicText !== 'string' || !publicText.trim()) return [];
  const points = Array.from(publicText.replace(/\x00/g, ''));
  const messages = [];
  for (let index = 0; index < points.length; index += 2900) {
    const chunk = points.slice(index, index + 2900).join('');
    messages.push({
      // Slack's fallback text is escaped too; no arbitrary mrkdwn mentions.
      text: chunk.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
      mrkdwn: false,
      blocks: [richReplyBlock(chunk)],
      unfurl_links: false, unfurl_media: false,
    });
  }
  if (sessionFooter(snapshot)) messages.at(-1).blocks.push({ type: 'context', elements: [{ type: 'plain_text', text: sessionFooter(snapshot), emoji: false }] });
  return messages;
}
