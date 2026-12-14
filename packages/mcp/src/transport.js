'use strict';

const { SseParser } = require('./sse');
const { redact } = require('./redact');

// MCP protocol versions are calendar dates, for example 2025-03-26.
const PROTOCOL_VERSION_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_PROTOCOL_VERSION_LENGTH = 32;

function isSafeProtocolVersion(value) {
  return typeof value === 'string' && value.length <= MAX_PROTOCOL_VERSION_LENGTH && PROTOCOL_VERSION_RE.test(value);
}

class TransportError extends Error {
  constructor(code, message, data) {
    super(message);
    this.rpcCode = code;
    this.data = data;
  }
}

// Error codes. -32000 to -32099 are free for server use in JSON-RPC 2.0.
const CODE_HTTP = -32000;
const CODE_TIMEOUT = -32001;
const CODE_NETWORK = -32002;
const CODE_BAD_RESPONSE = -32003;

class HttpTransport {
  constructor({ url, apiKey, getApiKey, onStatus, timeoutMs, maxResponseBytes, userAgent, log, fetchImpl }) {
    this.url = url;
    this.apiKey = apiKey;
    // Optional. getApiKey() gives the current Bearer value. onStatus(status, payload, body) sees each HTTP error and its parsed JSON body.
    this.getApiKey = getApiKey;
    this.onStatus = onStatus;
    this.timeoutMs = timeoutMs;
    this.maxResponseBytes = maxResponseBytes;
    this.userAgent = userAgent;
    this.log = log;
    this.fetch = fetchImpl || globalThis.fetch;
    this.sessionId = undefined;
    this.protocolVersion = undefined;
    this.controllers = new Set();
    this.closing = false;
  }

  // Store a protocol version only if it is a safe YYYY-MM-DD token.
  setProtocolVersion(value) {
    if (isSafeProtocolVersion(value)) {
      this.protocolVersion = value;
      return true;
    }
    this.protocolVersion = undefined;
    if (this.log) this.log('warn', 'ignored an invalid protocol version from initialize.');
    return false;
  }

  currentKey() {
    return this.getApiKey ? this.getApiKey() : this.apiKey;
  }

  buildHeaders(extra) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'User-Agent': this.userAgent,
    };
    const key = this.currentKey();
    if (key) headers.Authorization = `Bearer ${key}`;
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
    if (isSafeProtocolVersion(this.protocolVersion)) headers['MCP-Protocol-Version'] = this.protocolVersion;
    return Object.assign(headers, extra);
  }

  abortAll() {
    this.closing = true;
    for (const c of this.controllers) c.abort();
  }

  // POST one JSON-RPC payload. Calls onMessage(obj) for each JSON-RPC message
  // in the reply. Resolves when the reply is complete. Throws TransportError.
  async post(payload, onMessage, { isInitialize = false } = {}) {
    const controller = new AbortController();
    this.controllers.add(controller);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    try {
      const headers = this.buildHeaders();
      const hadKey = Boolean(headers.Authorization);
      if (isInitialize) delete headers['MCP-Protocol-Version'];
      let res;
      try {
        res = await this.fetch(this.url, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch (err) {
        throw this.mapFetchError(err, timedOut);
      }

      const sid = res.headers.get('mcp-session-id');
      if (sid && /^[\x21-\x7e]+$/.test(sid) && sid.length <= 512) this.sessionId = sid;

      if (res.status >= 300 && res.status < 400) {
        await discard(res);
        throw new TransportError(CODE_HTTP, `Upstream sent a redirect (HTTP ${res.status}). The proxy does not follow redirects.`, {
          status: res.status,
        });
      }

      if (res.status === 202) {
        await discard(res);
        return;
      }

      const type = (res.headers.get('content-type') || '').toLowerCase();

      if (!res.ok) {
        // A JSON-RPC error body is safe to pass on. Anything else becomes a generic error.
        let passed = false;
        let parsed;
        if (type.includes('application/json')) {
          const text = await this.readText(res, controller, () => timedOut);
          parsed = tryParse(text);
        } else {
          await discard(res);
        }
        let authNote;
        if (this.onStatus) {
          try {
            authNote = this.onStatus(res.status, payload, parsed);
          } catch (_e) {
            authNote = undefined;
          }
        }
        if (parsed !== undefined) {
          if (isRpcMessage(parsed) && parsed.error !== undefined) {
            onMessage(parsed);
            passed = true;
          } else {
            this.log('debug', `upstream HTTP ${res.status} body: ${truncate(JSON.stringify(parsed), 200)}`);
          }
        }
        if (res.status === 404 && this.sessionId) {
          this.log('warn', 'upstream says the session is gone (HTTP 404). Session id cleared.');
          this.sessionId = undefined;
          this.protocolVersion = undefined;
        }
        if (passed) return;
        throw new TransportError(CODE_HTTP, authNote || httpMessage(res.status, hadKey), { status: res.status });
      }

      if (type.includes('text/event-stream')) {
        await this.readSse(res, controller, onMessage, () => timedOut);
        return;
      }

      if (type.includes('application/json')) {
        const text = await this.readText(res, controller, () => timedOut);
        if (text.trim() === '') return;
        const parsed = tryParse(text);
        if (parsed === undefined) {
          throw new TransportError(CODE_BAD_RESPONSE, 'Upstream sent invalid JSON.');
        }
        emitParsed(parsed, onMessage);
        return;
      }

      await discard(res);
      throw new TransportError(CODE_BAD_RESPONSE, `Upstream sent an unexpected content type: ${truncate(type || '(none)', 60)}.`);
    } finally {
      clearTimeout(timer);
      this.controllers.delete(controller);
    }
  }

  // End the session on the server. Best effort. Never throws.
  async terminate() {
    if (!this.sessionId) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      const headers = this.buildHeaders();
      delete headers['Content-Type'];
      const res = await this.fetch(this.url, {
        method: 'DELETE',
        headers,
        redirect: 'manual',
        signal: controller.signal,
      });
      await discard(res);
    } catch (_e) {
      // Ignore. The server may not support DELETE.
    } finally {
      clearTimeout(timer);
      this.sessionId = undefined;
    }
  }

  mapFetchError(err, timedOut) {
    if (timedOut) {
      return new TransportError(CODE_TIMEOUT, `Upstream did not answer within ${this.timeoutMs} ms.`);
    }
    if (this.closing) return new TransportError(CODE_NETWORK, 'The proxy is shutting down.');
    const cause = err && err.cause && err.cause.code ? ` (${err.cause.code})` : '';
    return new TransportError(CODE_NETWORK, redact(`Network error talking to upstream${cause}.`, this.currentKey()));
  }

  async readText(res, controller, wasTimedOut) {
    let total = 0;
    let text = '';
    try {
      const reader = res.body ? res.body.getReader() : null;
      if (!reader) return '';
      const decoder = new TextDecoder('utf-8');
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > this.maxResponseBytes) {
          controller.abort();
          throw new TransportError(CODE_BAD_RESPONSE, 'Upstream reply is larger than the size limit.');
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } catch (err) {
      if (err instanceof TransportError) throw err;
      throw this.mapFetchError(err, wasTimedOut());
    }
    return text;
  }

  async readSse(res, controller, onMessage, wasTimedOut) {
    const parser = new SseParser();
    const decoder = new TextDecoder('utf-8');
    let total = 0;
    const handle = (events) => {
      for (const ev of events) {
        if (ev.event !== 'message') continue;
        const parsed = tryParse(ev.data);
        if (parsed === undefined) {
          this.log('warn', 'dropped an SSE event that is not valid JSON.');
          continue;
        }
        emitParsed(parsed, onMessage);
      }
    };
    try {
      const reader = res.body ? res.body.getReader() : null;
      if (!reader) return;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > this.maxResponseBytes) {
          controller.abort();
          throw new TransportError(CODE_BAD_RESPONSE, 'Upstream stream is larger than the size limit.');
        }
        handle(parser.push(decoder.decode(value, { stream: true })));
      }
      handle(parser.push(decoder.decode()));
      handle(parser.flush());
    } catch (err) {
      if (err instanceof TransportError) throw err;
      throw this.mapFetchError(err, wasTimedOut());
    }
  }
}

function emitParsed(parsed, onMessage) {
  if (Array.isArray(parsed)) {
    // A batch reply goes out as one line, so the client sees the same shape.
    if (parsed.length > 0 && parsed.every(isRpcMessage)) onMessage(parsed);
    return;
  }
  if (isRpcMessage(parsed)) onMessage(parsed);
}

function isRpcMessage(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && v.jsonrpc === '2.0';
}

function tryParse(text) {
  try {
    return JSON.parse(text);
  } catch (_e) {
    return undefined;
  }
}

async function discard(res) {
  try {
    if (res.body) await res.body.cancel();
  } catch (_e) {
    // Ignore.
  }
}

function truncate(s, n) {
  return s.length > n ? `${s.slice(0, n)}...` : s;
}

function httpMessage(status, hasKey) {
  if (status === 401 || status === 403) {
    return hasKey
      ? `Upstream refused the key or token (HTTP ${status}). Check PEERFOUNDRY_API_KEY.`
      : `Upstream needs a key or token (HTTP ${status}). Set PEERFOUNDRY_API_KEY.`;
  }
  if (status === 429) return 'Upstream rate limit reached (HTTP 429). Try again later.';
  if (status >= 500) return `Upstream server error (HTTP ${status}).`;
  return `Upstream rejected the request (HTTP ${status}).`;
}

module.exports = {
  HttpTransport,
  TransportError,
  isRpcMessage,
  isSafeProtocolVersion,
  MAX_PROTOCOL_VERSION_LENGTH,
  CODE_HTTP,
  CODE_TIMEOUT,
  CODE_NETWORK,
  CODE_BAD_RESPONSE,
};
