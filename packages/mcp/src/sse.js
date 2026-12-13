'use strict';

// Incremental parser for text/event-stream.
// Call push(text) for each decoded chunk. It returns finished events.
// Each event is { event, data, id }. Only events with data are returned.
class SseParser {
  constructor() {
    this.buffer = '';
  }

  push(text) {
    this.buffer += text;
    const events = [];
    // Normalize CRLF and lone CR to LF. Hold a trailing CR for the next chunk.
    let normalized = this.buffer.replace(/\r\n/g, '\n');
    let carry = '';
    if (normalized.endsWith('\r')) {
      carry = '\r';
      normalized = normalized.slice(0, -1);
    }
    normalized = normalized.replace(/\r/g, '\n');
    let idx;
    while ((idx = normalized.indexOf('\n\n')) !== -1) {
      const block = normalized.slice(0, idx);
      normalized = normalized.slice(idx + 2);
      const ev = parseBlock(block);
      if (ev) events.push(ev);
    }
    this.buffer = normalized + carry;
    return events;
  }

  // Call at end of stream. A final event without a blank line still counts.
  flush() {
    const rest = this.buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    this.buffer = '';
    const ev = parseBlock(rest.replace(/\n+$/, ''));
    return ev ? [ev] : [];
  }
}

function parseBlock(block) {
  if (!block) return null;
  let event = 'message';
  let id;
  const data = [];
  for (const line of block.split('\n')) {
    if (line === '' || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') data.push(value);
    else if (field === 'event') event = value;
    else if (field === 'id') id = value;
  }
  if (data.length === 0) return null;
  return { event, data: data.join('\n'), id };
}

module.exports = { SseParser };
