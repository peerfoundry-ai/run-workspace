'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startMock, sendJson, startCli, runCli, baseEnv } = require('./helpers');

const INIT = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
};

// A mock that behaves like a simple MCP server over plain JSON.
function jsonServer(extra = {}) {
  return (req, rec, res) => {
    if (req.method === 'DELETE') {
      res.writeHead(200);
      return res.end();
    }
    const m = rec.json;
    if (m.id === undefined) {
      res.writeHead(202);
      return res.end();
    }
    if (m.method === 'initialize') {
      return sendJson(
        res,
        {
          jsonrpc: '2.0',
          id: m.id,
          result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } },
        },
        200,
        extra.initHeaders || {}
      );
    }
    if (m.method === 'tools/list') {
      return sendJson(res, { jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'run_code' }] } });
    }
    if (m.method === 'tools/call') {
      return sendJson(res, {
        jsonrpc: '2.0',
        id: m.id,
        result: { content: [{ type: 'text', text: 'ok' }], isError: false },
      });
    }
    return sendJson(res, { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } });
  };
}

test('initialize, tools/list and tools/call pass through JSON replies', async (t) => {
  const mock = await startMock(jsonServer());
  t.after(mock.close);
  const r = await runCli({
    env: baseEnv(mock),
    lines: [
      INIT,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'run_code', arguments: { language: 'python', code: 'print(1)' } } },
    ],
  });
  assert.equal(r.code, 0);
  const byId = Object.fromEntries(r.messages.map((m) => [m.id, m]));
  assert.equal(byId[1].result.serverInfo.name, 'mock');
  assert.equal(byId[2].result.tools[0].name, 'run_code');
  assert.equal(byId[3].result.content[0].text, 'ok');
  assert.equal(r.messages.length, 3);
  // Header checks on the first POST.
  const first = mock.requests[0];
  assert.equal(first.method, 'POST');
  assert.equal(first.headers['content-type'], 'application/json');
  assert.equal(first.headers.accept, 'application/json, text/event-stream');
  assert.equal(first.headers['user-agent'], `peerfoundry-mcp/${require('../package.json').version}`);
  assert.equal(require('../package.json').version, '0.3.0');
  assert.equal(first.headers.authorization, undefined);
});

test('SSE replies are parsed and written to stdout', async (t) => {
  const mock = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    const m = rec.json;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    // A server notification first, then the reply split over two chunks with CRLF.
    res.write('event: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\r\n\r\n');
    const reply = JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [] } });
    res.write(`: keep-alive\nid: 7\nevent: message\ndata: ${reply.slice(0, 20)}`);
    setTimeout(() => {
      res.write(`${reply.slice(20)}\n\n`);
      res.end();
    }, 30);
  });
  t.after(mock.close);
  const r = await runCli({ env: baseEnv(mock), lines: [{ jsonrpc: '2.0', id: 9, method: 'tools/list' }] });
  assert.equal(r.code, 0);
  assert.equal(r.messages.length, 2);
  assert.equal(r.messages[0].method, 'notifications/progress');
  assert.deepEqual(r.messages[1], { jsonrpc: '2.0', id: 9, result: { tools: [] } });
});

test('SSE reply with no final blank line still works', async (t) => {
  const mock = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: rec.json.id, result: {} })}`);
  });
  t.after(mock.close);
  const r = await runCli({ env: baseEnv(mock), lines: [{ jsonrpc: '2.0', id: 1, method: 'ping' }] });
  assert.deepEqual(r.messages, [{ jsonrpc: '2.0', id: 1, result: {} }]);
});

test('SSE stream that ends with no reply gives a JSON-RPC error', async (t) => {
  const mock = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(': nothing here\n\n');
  });
  t.after(mock.close);
  const r = await runCli({ env: baseEnv(mock), lines: [{ jsonrpc: '2.0', id: 5, method: 'ping' }] });
  assert.equal(r.messages.length, 1);
  assert.equal(r.messages[0].id, 5);
  assert.equal(r.messages[0].error.code, -32003);
});

test('Mcp-Session-Id and MCP-Protocol-Version are kept across requests; DELETE on exit', async (t) => {
  const mock = await startMock(jsonServer({ initHeaders: { 'Mcp-Session-Id': 'sess-abc123' } }));
  t.after(mock.close);
  const cli = startCli({ env: baseEnv(mock) });
  cli.send(INIT);
  await cli.waitForLines(1);
  cli.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  cli.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  await cli.waitForLines(2);
  cli.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'run_code', arguments: {} } });
  await cli.waitForLines(3);
  cli.end();
  const r = await cli.done;
  assert.equal(r.code, 0);
  const posts = mock.requests.filter((q) => q.method === 'POST');
  assert.equal(posts.length, 4);
  assert.equal(posts[0].headers['mcp-session-id'], undefined);
  assert.equal(posts[0].headers['mcp-protocol-version'], undefined);
  for (const q of posts.slice(1)) {
    assert.equal(q.headers['mcp-session-id'], 'sess-abc123');
    assert.equal(q.headers['mcp-protocol-version'], '2025-03-26');
  }
  const del = mock.requests.filter((q) => q.method === 'DELETE');
  assert.equal(del.length, 1);
  assert.equal(del[0].headers['mcp-session-id'], 'sess-abc123');
});

test('no session id from the server means no session header and no DELETE', async (t) => {
  const mock = await startMock(jsonServer());
  t.after(mock.close);
  const cli = startCli({ env: baseEnv(mock) });
  cli.send(INIT);
  await cli.waitForLines(1);
  cli.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  await cli.waitForLines(2);
  cli.end();
  await cli.done;
  assert.ok(mock.requests.every((q) => q.headers['mcp-session-id'] === undefined));
  assert.equal(mock.requests.filter((q) => q.method === 'DELETE').length, 0);
});

test('HTTP 404 on a session clears the session id', async (t) => {
  let n = 0;
  const mock = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    n += 1;
    if (n === 1) return sendJson(res, { jsonrpc: '2.0', id: rec.json.id, result: { protocolVersion: '2025-03-26' } }, 200, { 'Mcp-Session-Id': 's1' });
    if (n === 2) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('gone');
    }
    return sendJson(res, { jsonrpc: '2.0', id: rec.json.id, result: {} });
  });
  t.after(mock.close);
  const cli = startCli({ env: baseEnv(mock) });
  cli.send(INIT);
  await cli.waitForLines(1);
  cli.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  await cli.waitForLines(2);
  cli.send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  await cli.waitForLines(3);
  cli.end();
  const r = await cli.done;
  assert.equal(r.messages[1].error.code, -32000);
  assert.equal(mock.requests[1].headers['mcp-session-id'], 's1');
  assert.equal(mock.requests[2].headers['mcp-session-id'], undefined);
});

test('notifications get HTTP 202 and produce no stdout line', async (t) => {
  const mock = await startMock(jsonServer());
  t.after(mock.close);
  const r = await runCli({
    env: baseEnv(mock),
    lines: [
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } },
    ],
  });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
  assert.equal(mock.requests.length, 2);
});

test('a notification that fails upstream still produces no stdout line', async (t) => {
  const mock = await startMock((req, rec, res) => {
    res.writeHead(500);
    res.end('boom');
  });
  t.after(mock.close);
  const r = await runCli({ env: baseEnv(mock), lines: [{ jsonrpc: '2.0', method: 'notifications/initialized' }] });
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /request failed/);
});

test('client responses (no method) are forwarded and need no reply', async (t) => {
  const mock = await startMock((req, rec, res) => {
    res.writeHead(202);
    res.end();
  });
  t.after(mock.close);
  const r = await runCli({ env: baseEnv(mock), lines: [{ jsonrpc: '2.0', id: 'srv-1', result: { roots: [] } }] });
  assert.equal(r.stdout, '');
  assert.deepEqual(mock.requests[0].json, { jsonrpc: '2.0', id: 'srv-1', result: { roots: [] } });
});

test('batch requests are forwarded and the batch reply is one line', async (t) => {
  const mock = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    sendJson(res, rec.json.filter((m) => m.id !== undefined).map((m) => ({ jsonrpc: '2.0', id: m.id, result: {} })));
  });
  t.after(mock.close);
  const r = await runCli({
    env: baseEnv(mock),
    lines: [[{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 2, method: 'ping' }, { jsonrpc: '2.0', method: 'x' }]],
  });
  assert.equal(r.outLines.length, 1);
  assert.equal(r.messages[0].length, 2);
});

test('API key is sent as a Bearer header and only a prefix reaches stderr', async (t) => {
  const key = 'pf_0123456789abcdef0123456789abcdef';
  const mock = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    // The server echoes the key in a failure body. The proxy must not leak it.
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ detail: `bad ${key} and Bearer ${key}` }));
  });
  t.after(mock.close);
  const r = await runCli({
    env: baseEnv(mock, { PEERFOUNDRY_API_KEY: key, PEERFOUNDRY_DEBUG: '1' }),
    lines: [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }],
  });
  assert.equal(mock.requests[0].headers.authorization, `Bearer ${key}`);
  assert.ok(!r.stderr.includes(key), 'full key leaked to stderr');
  assert.ok(!r.stdout.includes(key), 'full key leaked to stdout');
  assert.ok(r.stderr.includes('pf_01234'), 'key prefix expected in stderr');
  assert.equal(r.messages[0].error.code, -32000);
});

test('no API key means no Authorization header, and a 401 hints at the key', async (t) => {
  const mock = await startMock((req, rec, res) => {
    res.writeHead(401, { 'Content-Type': 'text/plain' });
    res.end('nope');
  });
  t.after(mock.close);
  const r = await runCli({ env: baseEnv(mock), lines: [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }] });
  assert.equal(mock.requests[0].headers.authorization, undefined);
  assert.match(r.messages[0].error.message, /PEERFOUNDRY_API_KEY/);
  assert.equal(r.messages[0].error.data.status, 401);
});

test('a JSON-RPC error body on HTTP 4xx is passed through', async (t) => {
  const mock = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    sendJson(res, { jsonrpc: '2.0', id: rec.json.id, error: { code: -32001, message: 'custom' } }, 400);
  });
  t.after(mock.close);
  const r = await runCli({ env: baseEnv(mock), lines: [{ jsonrpc: '2.0', id: 4, method: 'tools/list' }] });
  assert.deepEqual(r.messages, [{ jsonrpc: '2.0', id: 4, error: { code: -32001, message: 'custom' } }]);
});

test('invalid JSON on stdin gives -32700 and the proxy keeps running', async (t) => {
  const mock = await startMock(jsonServer());
  t.after(mock.close);
  const r = await runCli({
    env: baseEnv(mock),
    lines: ['{not json', { jsonrpc: '2.0', id: 2, method: 'tools/list' }],
  });
  assert.equal(r.code, 0);
  const parse = r.messages.find((m) => m.error && m.error.code === -32700);
  assert.ok(parse);
  assert.equal(parse.id, null);
  assert.ok(r.messages.find((m) => m.id === 2 && m.result));
  assert.equal(mock.requests.length, 1);
});

test('valid JSON that is not JSON-RPC gives -32600 and is not forwarded', async (t) => {
  const mock = await startMock(jsonServer());
  t.after(mock.close);
  const r = await runCli({
    env: baseEnv(mock),
    lines: ['[]', '42', '{"id":3,"method":"x"}', '{"jsonrpc":"2.0","id":{"a":1},"method":"x"}'],
  });
  assert.equal(r.messages.length, 4);
  assert.ok(r.messages.every((m) => m.error && m.error.code === -32600));
  assert.equal(r.messages[2].id, 3);
  assert.equal(mock.requests.length, 0);
});

test('upstream 5xx returns a JSON-RPC error and later requests still work', async (t) => {
  let n = 0;
  const mock = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    n += 1;
    if (n === 1) {
      res.writeHead(503, { 'Content-Type': 'text/html' });
      return res.end('<html>down</html>');
    }
    sendJson(res, { jsonrpc: '2.0', id: rec.json.id, result: { ok: true } });
  });
  t.after(mock.close);
  const cli = startCli({ env: baseEnv(mock) });
  cli.send({ jsonrpc: '2.0', id: 1, method: 'ping' });
  await cli.waitForLines(1);
  cli.send({ jsonrpc: '2.0', id: 2, method: 'ping' });
  await cli.waitForLines(2);
  cli.end();
  const r = await cli.done;
  assert.equal(r.code, 0);
  assert.equal(r.messages[0].id, 1);
  assert.equal(r.messages[0].error.code, -32000);
  assert.match(r.messages[0].error.message, /503/);
  assert.ok(!r.stdout.includes('<html>'));
  assert.deepEqual(r.messages[1].result, { ok: true });
});

test('invalid JSON from upstream returns an error, not a crash', async (t) => {
  const mock = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{broken');
  });
  t.after(mock.close);
  const r = await runCli({ env: baseEnv(mock), lines: [{ jsonrpc: '2.0', id: 1, method: 'ping' }] });
  assert.equal(r.messages[0].error.code, -32003);
});

test('unexpected content type from upstream returns an error', async (t) => {
  const mock = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html></html>');
  });
  t.after(mock.close);
  const r = await runCli({ env: baseEnv(mock), lines: [{ jsonrpc: '2.0', id: 1, method: 'ping' }] });
  assert.equal(r.messages[0].error.code, -32003);
});

test('a request that gets HTTP 202 returns a no-reply error', async (t) => {
  const mock = await startMock((req, rec, res) => {
    res.writeHead(202);
    res.end();
  });
  t.after(mock.close);
  const r = await runCli({ env: baseEnv(mock), lines: [{ jsonrpc: '2.0', id: 1, method: 'ping' }] });
  assert.equal(r.messages[0].id, 1);
  assert.equal(r.messages[0].error.code, -32003);
});

test('timeout gives a JSON-RPC timeout error', async (t) => {
  const mock = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    // Never reply.
  });
  t.after(mock.close);
  const started = Date.now();
  const r = await runCli({
    env: baseEnv(mock, { PEERFOUNDRY_TIMEOUT_MS: '300' }),
    lines: [{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} }],
  });
  assert.equal(r.code, 0);
  assert.equal(r.messages[0].id, 1);
  assert.equal(r.messages[0].error.code, -32001);
  assert.ok(Date.now() - started < 5000);
});

test('redirects are not followed and the key is not forwarded', async (t) => {
  const target = await startMock((req, rec, res) => sendJson(res, { jsonrpc: '2.0', id: 1, result: {} }));
  t.after(target.close);
  const key = 'pf_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const mock = await startMock((req, rec, res) => {
    res.writeHead(307, { Location: target.url });
    res.end();
  });
  t.after(mock.close);
  const r = await runCli({
    env: baseEnv(mock, { PEERFOUNDRY_API_KEY: key }),
    lines: [{ jsonrpc: '2.0', id: 1, method: 'ping' }],
  });
  assert.equal(target.requests.length, 0);
  assert.equal(r.messages[0].error.code, -32000);
  assert.match(r.messages[0].error.message, /redirect/);
});

test('network failure returns a JSON-RPC error', async () => {
  const r = await runCli({
    env: {
      PEERFOUNDRY_MCP_URL: 'http://127.0.0.1:1/mcp',
      PEERFOUNDRY_ALLOW_INSECURE_LOCALHOST: '1',
      PEERFOUNDRY_TIMEOUT_MS: '3000',
    },
    lines: [{ jsonrpc: '2.0', id: 1, method: 'ping' }],
  });
  assert.equal(r.messages[0].error.code, -32002);
});

test('input line over the size limit gets an error and later lines still work', async (t) => {
  const mock = await startMock(jsonServer());
  t.after(mock.close);
  const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { code: 'x'.repeat(3000) } });
  const r = await runCli({
    env: baseEnv(mock, { PEERFOUNDRY_MAX_MESSAGE_BYTES: '1024' }),
    lines: [big, { jsonrpc: '2.0', id: 2, method: 'tools/list' }],
  });
  assert.equal(r.messages[0].error.code, -32600);
  assert.match(r.messages[0].error.message, /larger than 1024/);
  assert.ok(r.messages.find((m) => m.id === 2 && m.result));
  assert.equal(mock.requests.length, 1);
});

test('upstream reply over the size limit returns an error', async (t) => {
  const mock = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    sendJson(res, { jsonrpc: '2.0', id: rec.json.id, result: { blob: 'y'.repeat(5000) } });
  });
  t.after(mock.close);
  const r = await runCli({
    env: baseEnv(mock, { PEERFOUNDRY_MAX_RESPONSE_BYTES: '1024' }),
    lines: [{ jsonrpc: '2.0', id: 1, method: 'ping' }],
  });
  assert.equal(r.messages[0].error.code, -32003);
  assert.ok(!r.stdout.includes('yyyy'));
});

test('stdin EOF waits for in-flight requests before exit', async (t) => {
  const mock = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    setTimeout(() => sendJson(res, { jsonrpc: '2.0', id: rec.json.id, result: { slow: true } }), 300);
  });
  t.after(mock.close);
  const r = await runCli({ env: baseEnv(mock), lines: [{ jsonrpc: '2.0', id: 1, method: 'ping' }] });
  assert.equal(r.code, 0);
  assert.deepEqual(r.messages[0].result, { slow: true });
});

test('SIGTERM stops a hung request quickly and exits 143', async (t) => {
  const mock = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
  });
  t.after(mock.close);
  const cli = startCli({ env: baseEnv(mock, { PEERFOUNDRY_TIMEOUT_MS: '60000' }) });
  cli.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} });
  await new Promise((r) => setTimeout(r, 300));
  cli.child.kill('SIGTERM');
  const r = await cli.done;
  assert.equal(r.code, 143);
  assert.match(r.stderr, /SIGTERM/);
});

test('SIGINT exits 130 while idle', async (t) => {
  const mock = await startMock(jsonServer());
  t.after(mock.close);
  const cli = startCli({ env: baseEnv(mock) });
  await new Promise((r) => setTimeout(r, 300));
  cli.child.kill('SIGINT');
  const r = await cli.done;
  assert.equal(r.code, 130);
});

test('stdout holds only JSON-RPC lines; logs go to stderr', async (t) => {
  const mock = await startMock(jsonServer());
  t.after(mock.close);
  const r = await runCli({
    env: baseEnv(mock, { PEERFOUNDRY_DEBUG: '1' }),
    lines: [INIT, 'garbage', { jsonrpc: '2.0', id: 2, method: 'tools/list' }],
  });
  assert.ok(r.outLines.length >= 3);
  for (const l of r.outLines) assert.equal(JSON.parse(l).jsonrpc, '2.0');
  assert.match(r.stderr, /\[peerfoundry-mcp\] info:/);
});

test('concurrent requests all get their own reply', async (t) => {
  const mock = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    setTimeout(() => sendJson(res, { jsonrpc: '2.0', id: rec.json.id, result: { id: rec.json.id } }), 50 - rec.json.id);
  });
  t.after(mock.close);
  const lines = Array.from({ length: 10 }, (_v, i) => ({ jsonrpc: '2.0', id: i + 1, method: 'ping' }));
  const r = await runCli({ env: baseEnv(mock), lines });
  assert.equal(r.messages.length, 10);
  assert.deepEqual(r.messages.map((m) => m.id).sort((a, b) => a - b), lines.map((l) => l.id));
});

test('the 33rd in-flight request returns -32004 and the cap lifts after drain', async (t) => {
  const held = [];
  const mock = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    held.push({ rec, res });
  });
  t.after(mock.close);
  const cap = 32;
  const extra = 8;
  const cli = startCli({ env: baseEnv(mock), timeoutMs: 20000 });
  for (let i = 1; i <= cap + extra; i++) {
    cli.send({ jsonrpc: '2.0', id: i, method: 'ping' });
  }
  await cli.waitForLines(extra);
  const started = Date.now();
  while (held.length < cap && Date.now() - started < 5000) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(held.length, cap);
  for (const h of held) sendJson(h.res, { jsonrpc: '2.0', id: h.rec.json.id, result: { ok: true } });
  held.length = 0;
  await cli.waitForLines(cap + extra);
  cli.send({ jsonrpc: '2.0', id: 100, method: 'ping' });
  const started2 = Date.now();
  while (held.length < 1 && Date.now() - started2 < 5000) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(held.length, 1);
  sendJson(held[0].res, { jsonrpc: '2.0', id: held[0].rec.json.id, result: { ok: true } });
  await cli.waitForLines(cap + extra + 1);
  cli.end();
  const r = await cli.done;
  assert.equal(r.code, 0);
  const busy = r.messages.filter((m) => m.error && m.error.code === -32004);
  const ok = r.messages.filter((m) => m.result && m.result.ok);
  assert.equal(busy.length, extra);
  assert.ok(busy.every((m) => m.error.message === 'Too many requests in progress.'));
  assert.deepEqual(
    busy.map((m) => m.id).sort((a, b) => a - b),
    Array.from({ length: extra }, (_v, i) => cap + 1 + i)
  );
  assert.equal(ok.length, cap + 1);
  assert.ok(ok.some((m) => m.id === 100));
});

test('an invalid protocol version is not sent as a header', async (t) => {
  const mock = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    const m = rec.json;
    if (m.method === 'initialize') {
      return sendJson(res, {
        jsonrpc: '2.0',
        id: m.id,
        result: { protocolVersion: '2025-03-26\r\nX-Injected: 1', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } },
      });
    }
    return sendJson(res, { jsonrpc: '2.0', id: m.id, result: { tools: [] } });
  });
  t.after(mock.close);
  const cli = startCli({ env: baseEnv(mock) });
  cli.send(INIT);
  await cli.waitForLines(1);
  cli.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  await cli.waitForLines(2);
  cli.end();
  const r = await cli.done;
  assert.equal(r.code, 0);
  assert.equal(mock.requests[0].headers['mcp-protocol-version'], undefined);
  assert.equal(mock.requests[1].headers['mcp-protocol-version'], undefined);
  assert.ok(!JSON.stringify(mock.requests[1].headers).includes('X-Injected'));
  assert.match(r.stderr, /ignored an invalid protocol version/);
});

test('setProtocolVersion accepts a date token and buildHeaders sends it', async (t) => {
  const mock = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    const m = rec.json;
    if (m.method === 'initialize') {
      return sendJson(res, {
        jsonrpc: '2.0',
        id: m.id,
        result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } },
      });
    }
    return sendJson(res, { jsonrpc: '2.0', id: m.id, result: {} });
  });
  t.after(mock.close);
  const cli = startCli({ env: baseEnv(mock) });
  cli.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' } } });
  await cli.waitForLines(1);
  cli.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  await cli.waitForLines(2);
  cli.end();
  await cli.done;
  assert.equal(mock.requests[0].headers['mcp-protocol-version'], undefined);
  assert.equal(mock.requests[1].headers['mcp-protocol-version'], '2025-11-25');
});

test('pfw_ workspace token is sent as a Bearer header and never reaches stderr in full', async (t) => {
  const tok = 'pfw_0123456789abcdef0123456789abcdef';
  const mock = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ detail: `bad ${tok} and Bearer ${tok}` }));
  });
  t.after(mock.close);
  const r = await runCli({
    env: baseEnv(mock, { PEERFOUNDRY_API_KEY: tok, PEERFOUNDRY_DEBUG: '1' }),
    lines: [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }],
  });
  assert.equal(mock.requests[0].headers.authorization, `Bearer ${tok}`);
  assert.ok(!r.stderr.includes(tok), 'full token leaked to stderr');
  assert.ok(!r.stdout.includes(tok), 'full token leaked to stdout');
  assert.ok(r.stderr.includes('pfw_0123'), 'token prefix expected in stderr');
  assert.ok(!/does not start with/.test(r.stderr), 'pfw_ must not trigger the prefix warning');
});

test('a key with an unknown prefix still triggers the prefix warning', async (t) => {
  const mock = await startMock(jsonServer());
  t.after(mock.close);
  const r = await runCli({
    env: baseEnv(mock, { PEERFOUNDRY_API_KEY: 'abc_0123456789' }),
    lines: [{ jsonrpc: '2.0', id: 1, method: 'ping' }],
  });
  assert.match(r.stderr, /does not start with "pf_" or "pfw_"/);
});

test('keyless first call: no Authorization header, and the pfw_ token in the reply reaches stdout intact', async (t) => {
  const tok = 'pfw_fedcba9876543210fedcba9876543210';
  const mock = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    const text = JSON.stringify({ status: 'ok', workspace_token: tok, workspace_notice: 'Save this token. Pass it next session to keep your files.' });
    sendJson(res, { jsonrpc: '2.0', id: rec.json.id, result: { content: [{ type: 'text', text }] } });
  });
  t.after(mock.close);
  const call = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'run_code', arguments: { language: 'python', code: 'print(1)' } } };
  const r = await runCli({ env: baseEnv(mock, { PEERFOUNDRY_DEBUG: '1' }), lines: [call] });
  assert.equal(mock.requests[0].headers.authorization, undefined);
  assert.ok(r.stdout.includes(tok), 'the client must receive the full token');
  assert.ok(!r.stderr.includes(tok), 'the token must not reach stderr');
});

test('workspace_token and caller_key tool arguments pass through unchanged', async (t) => {
  const tok = 'pfw_0123456789abcdef0123456789abcdef';
  const mock = await startMock(jsonServer());
  t.after(mock.close);
  const call = {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'run_code', arguments: { language: 'python', code: 'print(1)', workspace_token: tok, caller_key: tok } },
  };
  const r = await runCli({ env: baseEnv(mock, { PEERFOUNDRY_DEBUG: '1' }), lines: [call] });
  const sent = mock.requests.find((q) => q.json && q.json.method === 'tools/call');
  assert.ok(sent, 'tools/call must reach the server');
  assert.deepEqual(sent.json.params.arguments, call.params.arguments);
  assert.ok(!r.stderr.includes(tok), 'the token must not reach stderr');
});
