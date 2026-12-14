'use strict';

const { StringDecoder } = require('node:string_decoder');
const { TransportError, isRpcMessage, CODE_NETWORK } = require('./transport');

const MAX_IN_FLIGHT = 32;

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const TOO_BUSY = -32004;

function errorResponse(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error };
}

class Proxy {
  // input: readable stream of newline-delimited JSON. write(line) sends one line to stdout.
  constructor({ transport, write, log, maxMessageBytes, workspace }) {
    this.transport = transport;
    // Optional WorkspaceToken. It sees each reply to a request.
    this.workspace = workspace;
    this.write = write;
    this.log = log;
    this.maxMessageBytes = maxMessageBytes;
    this.inFlight = new Set();
    this.initIds = new Set();
  }

  send(obj) {
    this.write(`${JSON.stringify(obj)}\n`);
  }

  // Read stdin. Resolves when the input ends and all work is done.
  async run(input) {
    const decoder = new StringDecoder('utf8');
    let pending = '';
    let pendingBytes = 0;
    let discarding = false;

    const onLine = (line) => {
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.trim() === '') return;
      const task = this.handleLine(line).catch((err) => {
        this.log('error', `internal error: ${err && err.message ? err.message : String(err)}`);
      });
      this.inFlight.add(task);
      task.finally(() => this.inFlight.delete(task));
    };

    const feed = (text) => {
      let start = 0;
      for (;;) {
        const nl = text.indexOf('\n', start);
        if (nl === -1) {
          const rest = text.slice(start);
          if (!discarding) {
            pending += rest;
            pendingBytes += Buffer.byteLength(rest);
            if (pendingBytes > this.maxMessageBytes) {
              discarding = true;
              pending = '';
              pendingBytes = 0;
              this.send(errorResponse(null, INVALID_REQUEST, `Message is larger than ${this.maxMessageBytes} bytes.`));
            }
          }
          return;
        }
        const piece = text.slice(start, nl);
        start = nl + 1;
        if (discarding) {
          discarding = false;
          continue;
        }
        const line = pending + piece;
        const bytes = pendingBytes + Buffer.byteLength(piece);
        pending = '';
        pendingBytes = 0;
        if (bytes > this.maxMessageBytes) {
          this.send(errorResponse(null, INVALID_REQUEST, `Message is larger than ${this.maxMessageBytes} bytes.`));
          continue;
        }
        onLine(line);
      }
    };

    await new Promise((resolve, reject) => {
      input.on('data', (chunk) => feed(typeof chunk === 'string' ? chunk : decoder.write(chunk)));
      input.on('end', () => {
        if (!discarding && pending.trim() !== '') onLine(pending);
        resolve();
      });
      input.on('error', reject);
      input.on('close', resolve);
    });
    await this.drain();
  }

  async drain() {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  async handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (_e) {
      this.send(errorResponse(null, PARSE_ERROR, 'Parse error: input is not valid JSON.'));
      return;
    }

    const items = Array.isArray(msg) ? msg : [msg];
    if (items.length === 0 || !items.every(isRpcMessage)) {
      const id = !Array.isArray(msg) && msg && typeof msg === 'object' && isValidId(msg.id) ? msg.id : null;
      this.send(errorResponse(id, INVALID_REQUEST, 'Invalid Request: expected a JSON-RPC 2.0 message.'));
      return;
    }

    // A request has a method and an id. Everything else needs no reply.
    const expected = [];
    for (const m of items) {
      if (typeof m.method === 'string' && Object.prototype.hasOwnProperty.call(m, 'id')) {
        if (!isValidId(m.id)) {
          this.send(errorResponse(null, INVALID_REQUEST, 'Invalid Request: id must be a string or number.'));
          return;
        }
        expected.push(m.id);
      }
    }

    if (this.inFlight.size >= MAX_IN_FLIGHT) {
      for (const id of expected) this.send(errorResponse(id, TOO_BUSY, 'Too many requests in progress.'));
      if (expected.length === 0) this.log('warn', 'dropped a message: too many requests in progress.');
      return;
    }

    const initIds = items
      .filter((m) => m.method === 'initialize' && Object.prototype.hasOwnProperty.call(m, 'id'))
      .map((m) => m.id);
    const seen = new Set();
    const requestsById = new Map();
    for (const m of items) {
      if (typeof m.method === 'string' && Object.prototype.hasOwnProperty.call(m, 'id') && isValidId(m.id)) {
        requestsById.set(m.id, m);
      }
    }

    const onMessage = (reply) => {
      const replies = Array.isArray(reply) ? reply : [reply];
      for (const r of replies) {
        if (r.id !== undefined && r.id !== null && (r.result !== undefined || r.error !== undefined)) {
          seen.add(r.id);
          if (this.workspace && r.method === undefined && requestsById.has(r.id)) {
            try {
              this.workspace.onReply(requestsById.get(r.id), r);
            } catch (_e) {
              this.log('warn', 'could not process the workspace token in a reply.');
            }
          }
          if (initIds.includes(r.id) && r.result && typeof r.result.protocolVersion === 'string') {
            this.transport.setProtocolVersion(r.result.protocolVersion);
          }
        }
      }
      this.send(reply);
    };

    try {
      await this.transport.post(msg, onMessage, { isInitialize: initIds.length > 0 });
    } catch (err) {
      const code = err instanceof TransportError ? err.rpcCode : CODE_NETWORK;
      const message = err instanceof TransportError ? err.message : 'Unexpected proxy error.';
      this.log('warn', `request failed: ${message}`);
      for (const id of expected) {
        if (!seen.has(id)) {
          seen.add(id);
          this.send(errorResponse(id, code, message, err instanceof TransportError ? err.data : undefined));
        }
      }
      return;
    }

    for (const id of expected) {
      if (!seen.has(id)) {
        this.send(errorResponse(id, -32003, 'Upstream sent no reply for this request.'));
      }
    }
  }
}

function isValidId(id) {
  return typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
}

module.exports = { Proxy, errorResponse };
