'use strict';

// A PeerFoundry key looks like pf_ plus 32 hex characters.
// A workspace token looks like pfw_ plus 32 hex characters. Hide both.
const KEY_PATTERN = /pfw?_[0-9A-Za-z]{8,}/g;
const BEARER_PATTERN = /(Bearer\s+)([^\s"',;]+)/gi;
const PREFIX_LENGTH = 8;

function keyPrefix(key) {
  if (typeof key !== 'string' || key.length === 0) return '(none)';
  return `${key.slice(0, PREFIX_LENGTH)}...`;
}

// Remove every secret from a string before it goes to stderr.
// Rules: the exact configured key, any pf_ key, any pfw_ workspace token, and any Bearer token.
function redact(text, apiKey) {
  let out = String(text);
  if (typeof apiKey === 'string' && apiKey.length > 0) {
    out = out.split(apiKey).join(keyPrefix(apiKey));
  }
  out = out.replace(KEY_PATTERN, (m) => `${m.slice(0, PREFIX_LENGTH)}...`);
  out = out.replace(BEARER_PATTERN, (_m, head, token) => `${head}${token.slice(0, PREFIX_LENGTH)}...`);
  return out;
}

module.exports = { keyPrefix, redact, PREFIX_LENGTH };
