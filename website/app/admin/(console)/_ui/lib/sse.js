'use strict';

/**
 * Server-sent-events framing for the control stream. A fetch-based reader is
 * used instead of EventSource because the control stream names its events
 * (`action.<name>`, `not_checked`) and EventSource can only hear names it was
 * told in advance. Pure: feed text chunks, get complete events back.
 */

/**
 * @returns {{ feed: (chunk: string) => Array<{ id: string, event: string, data: string }> }}
 */
function createSseParser() {
  let buffer = '';
  let id = '';
  let event = '';
  let data = [];
  const out = [];
  const flush = () => {
    if (data.length > 0) out.push({ id, event: event || 'message', data: data.join('\n') });
    event = '';
    data = [];
  };
  const line = (l) => {
    if (l === '') return flush();
    if (l.startsWith(':')) return;
    const at = l.indexOf(':');
    const field = at === -1 ? l : l.slice(0, at);
    const value = at === -1 ? '' : l.slice(at + 1).replace(/^ /, '');
    if (field === 'id' && !value.includes('\0')) id = value;
    else if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  };
  return {
    feed(chunk) {
      buffer += chunk;
      const lines = buffer.split(/\r\n|\n|\r/);
      buffer = lines.pop() ?? '';
      for (const l of lines) line(l);
      return out.splice(0, out.length);
    },
  };
}

/**
 * The control event contract (lib/control/contracts.ts ControlEvent), checked
 * field by field. Anything else is not an event, so it is never displayed.
 * @param {string} text JSON of one frame's data
 * @returns {{ id: number, at: string, kind: string, actor: string, host: 'gluecron' | 'github' | null, data: unknown } | null}
 */
function readControlEvent(text) {
  let o;
  try {
    o = JSON.parse(text);
  } catch {
    return null;
  }
  if (!o || typeof o !== 'object') return null;
  if (!Number.isInteger(o.id) || typeof o.at !== 'string' || typeof o.kind !== 'string' || typeof o.actor !== 'string') return null;
  const host = o.host === 'gluecron' || o.host === 'github' ? o.host : null;
  return { id: o.id, at: o.at, kind: o.kind, actor: o.actor, host, data: o.data };
}

module.exports = { createSseParser, readControlEvent };
