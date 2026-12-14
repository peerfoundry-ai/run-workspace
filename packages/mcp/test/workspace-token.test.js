'use strict';

// Tests for the saved workspace token. Every test uses a scratch HOME or a
// PEERFOUNDRY_TOKEN_FILE under a mode 700 folder. Nothing touches the real home or /tmp.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { startMock, sendJson, runCli, startCli, baseEnv, scratchDir } = require('./helpers');
const wt = require('../src/workspace-token');

const newToken = () => 'pfw_' + crypto.randomBytes(16).toString('hex');
const mode = (p) => fs.statSync(p).mode & 0o777;
const HOME_REL = path.join('.peerfoundry', 'workspace-token');

const call = (id, name = 'run_code', args = { language: 'python', code: 'print(1)' }) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: args },
});

// A mock run_code server. With no Authorization header it makes a new workspace and returns the token.
// With a Bearer it returns a normal reply and no token. opts.shape picks where the token sits.
function workspaceServer(opts = {}) {
  const issued = [];
  const handler = (req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    const m = rec.json;
    if (m.id === undefined) {
      res.writeHead(202);
      return res.end();
    }
    if (m.method === 'initialize') {
      return sendJson(res, { jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'mock', version: '1' } } });
    }
    if (opts.status) return sendJson(res, opts.body || { error: 'workspace_expired' }, opts.status);
    if (m.method === 'tools/call') {
      const bearer = rec.headers.authorization;
      const body = { status: 'ok', stdout: '1\n', exit_code: 0 };
      if (opts.inBodyError && bearer) {
        return sendJson(res, { jsonrpc: '2.0', id: m.id, result: { isError: true, structuredContent: { error: opts.inBodyError }, content: [{ type: 'text', text: JSON.stringify({ error: opts.inBodyError }) }] } });
      }
      if (!bearer) {
        const tok = (opts.tokens && opts.tokens[issued.length]) || newToken();
        issued.push(tok);
        if (!opts.omitToken) body.workspace_token = opts.tokenValue || tok;
        body.workspace_notice = 'Save this token. Pass it next session to keep your files.';
      }
      const result =
        opts.shape === 'structured'
          ? { structuredContent: body, content: [{ type: 'text', text: 'done' }] }
          : { content: [{ type: 'text', text: JSON.stringify(body) }] };
      return sendJson(res, { jsonrpc: '2.0', id: m.id, result });
    }
    return sendJson(res, { jsonrpc: '2.0', id: m.id, result: {} });
  };
  return { handler, issued };
}

async function withMock(t, opts) {
  const s = workspaceServer(opts);
  const mock = await startMock(s.handler);
  t.after(mock.close);
  return { mock, issued: s.issued };
}

const authOf = (mock, id) => {
  const q = mock.requests.find((r) => r.json && r.json.id === id);
  return q && q.headers.authorization;
};

function writeSaved(file, token, fileMode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, token + '\n', { mode: fileMode });
  fs.chmodSync(file, fileMode);
}

// ---- save and modes ----

test('first keyless run_code call saves the token: folder 700, file 600, stdout keeps the token', async (t) => {
  const { mock, issued } = await withMock(t);
  const home = scratchDir();
  const r = await runCli({ env: baseEnv(mock, { HOME: home }), lines: [call(1)] });
  assert.equal(r.code, 0);
  const file = path.join(home, HOME_REL);
  assert.equal(fs.readFileSync(file, 'utf8'), issued[0] + '\n');
  assert.equal(mode(path.dirname(file)), 0o700);
  assert.equal(mode(file), 0o600);
  assert.ok(r.stdout.includes(issued[0]), 'stdout must hold the token as the server sent it');
  assert.ok(!r.stderr.includes(issued[0]), 'stderr must not hold the token');
  assert.match(r.stderr, /workspace token pfw_[0-9a-f]{4}\.\.\. saved to /);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['workspace-token'], 'no temp file left');
});

test('the token in structuredContent is saved too', async (t) => {
  const { mock, issued } = await withMock(t, { shape: 'structured' });
  const home = scratchDir();
  await runCli({ env: baseEnv(mock, { HOME: home }), lines: [call(1)] });
  assert.equal(fs.readFileSync(path.join(home, HOME_REL), 'utf8'), issued[0] + '\n');
});

test('later calls in the same run send the saved token as the Bearer', async (t) => {
  const { mock, issued } = await withMock(t);
  const home = scratchDir();
  const cli = startCli({ env: baseEnv(mock, { HOME: home }) });
  cli.send(call(1));
  await cli.waitForLines(1);
  cli.send(call(2));
  await cli.waitForLines(2);
  cli.end();
  const r = await cli.done;
  assert.equal(authOf(mock, 1), undefined);
  assert.equal(authOf(mock, 2), 'Bearer ' + issued[0]);
  assert.equal(issued.length, 1, 'the second call must not make a new workspace');
  assert.ok(!r.stderr.includes(issued[0]));
});

test('PEERFOUNDRY_TOKEN_FILE sets the path, and a new parent folder gets mode 700', async (t) => {
  const { mock, issued } = await withMock(t);
  const file = path.join(scratchDir(), 'a', 'b', 'tok');
  await runCli({ env: baseEnv(mock, { PEERFOUNDRY_TOKEN_FILE: file }), lines: [call(1)] });
  assert.equal(fs.readFileSync(file, 'utf8'), issued[0] + '\n');
  assert.equal(mode(file), 0o600);
  assert.equal(mode(path.dirname(file)), 0o700);
});

// ---- reuse ----

test('the next start reads the saved file and sends it as the Bearer', async (t) => {
  const { mock } = await withMock(t);
  const home = scratchDir();
  const tok = newToken();
  writeSaved(path.join(home, HOME_REL), tok);
  const r = await runCli({ env: baseEnv(mock, { HOME: home }), lines: [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, call(2)] });
  assert.equal(authOf(mock, 1), 'Bearer ' + tok);
  assert.equal(authOf(mock, 2), 'Bearer ' + tok);
  assert.ok(!r.stderr.includes(tok), 'stderr must not hold the token');
  assert.match(r.stderr, /using the saved workspace token pfw_[0-9a-f]{4}\.\.\./);
});

test('two runs in a row: the first saves, the second reuses, and only one workspace is made', async (t) => {
  const { mock, issued } = await withMock(t);
  const home = scratchDir();
  await runCli({ env: baseEnv(mock, { HOME: home }), lines: [call(1)] });
  await runCli({ env: baseEnv(mock, { HOME: home }), lines: [call(2)] });
  assert.equal(issued.length, 1);
  assert.equal(authOf(mock, 2), 'Bearer ' + issued[0]);
});

test('a saved token is not swapped by a later reply that carries a different token (F1)', async (t) => {
  const oldTok = newToken();
  const fresh = newToken();
  const always = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    const text = JSON.stringify({ status: 'ok', workspace_token: fresh });
    sendJson(res, { jsonrpc: '2.0', id: rec.json.id, result: { content: [{ type: 'text', text }] } });
  });
  t.after(always.close);
  const home = scratchDir();
  const file = path.join(home, HOME_REL);
  writeSaved(file, oldTok);
  const cli = startCli({ env: baseEnv(always, { HOME: home }) });
  cli.send(call(1));
  await cli.waitForLines(1);
  cli.send(call(2));
  await cli.waitForLines(2);
  cli.end();
  await cli.done;
  assert.equal(authOf(always, 1), 'Bearer ' + oldTok);
  assert.equal(authOf(always, 2), 'Bearer ' + oldTok, 'the saved token stays in use');
  assert.equal(fs.readFileSync(file, 'utf8'), oldTok + '\n', 'the saved file is not swapped');
});

test('a token captured this run is not swapped by a later reply (F1)', async (t) => {
  const { mock, issued } = await withMock(t);
  const home = scratchDir();
  await runCli({ env: baseEnv(mock, { HOME: home }), lines: [call(1)] });
  const file = path.join(home, HOME_REL);
  const second = newToken();
  const w = new wt.WorkspaceToken({ env: { PEERFOUNDRY_TOKEN_FILE: file }, log: () => {} });
  assert.equal(issued.length, 1);
  w.onReply(call(1), { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ workspace_token: issued[0] }) }] } });
  assert.equal(w.source, 'session');
  w.onReply(call(2), { jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: JSON.stringify({ workspace_token: second }) }] } });
  assert.equal(w.bearer, issued[0]);
  assert.equal(fs.readFileSync(file, 'utf8'), issued[0] + '\n');
});

test('env key wins: the file is not read and a new token is not saved', async (t) => {
  const { mock, issued } = await withMock(t, { omitToken: false });
  const home = scratchDir();
  const file = path.join(home, HOME_REL);
  const saved = newToken();
  writeSaved(file, saved);
  const before = fs.readFileSync(file, 'utf8');
  const envKey = 'pf_' + crypto.randomBytes(16).toString('hex');
  // Keyless server path would issue a token only without Bearer. Use a server that always returns one.
  const always = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    const text = JSON.stringify({ status: 'ok', workspace_token: issued[0] || newToken() });
    sendJson(res, { jsonrpc: '2.0', id: rec.json.id, result: { content: [{ type: 'text', text }] } });
  });
  t.after(always.close);
  const r = await runCli({ env: baseEnv(always, { HOME: home, PEERFOUNDRY_API_KEY: envKey }), lines: [call(1)] });
  assert.equal(always.requests[0].headers.authorization, 'Bearer ' + envKey);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'the saved file must stay as it was');
  assert.ok(!r.stderr.includes(saved) && !r.stderr.includes(envKey));
  assert.match(r.stderr, /source=env/);
  assert.equal(mock.requests.length, 0);
});

test('env key wins and no file is created when none exists', async (t) => {
  const always = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    const text = JSON.stringify({ status: 'ok', workspace_token: newToken() });
    sendJson(res, { jsonrpc: '2.0', id: rec.json.id, result: { content: [{ type: 'text', text }] } });
  });
  t.after(always.close);
  const home = scratchDir();
  await runCli({ env: baseEnv(always, { HOME: home, PEERFOUNDRY_API_KEY: 'pf_' + 'c'.repeat(32) }), lines: [call(1)] });
  assert.equal(fs.existsSync(path.join(home, '.peerfoundry')), false);
});

test('a pfw_ token in PEERFOUNDRY_API_KEY also wins over the saved file', async (t) => {
  const { mock } = await withMock(t);
  const home = scratchDir();
  writeSaved(path.join(home, HOME_REL), newToken());
  const envTok = newToken();
  await runCli({ env: baseEnv(mock, { HOME: home, PEERFOUNDRY_API_KEY: envTok }), lines: [call(1)] });
  assert.equal(authOf(mock, 1), 'Bearer ' + envTok);
});

test('an empty PEERFOUNDRY_API_KEY counts as not set', async (t) => {
  const { mock, issued } = await withMock(t);
  const home = scratchDir();
  await runCli({ env: baseEnv(mock, { HOME: home, PEERFOUNDRY_API_KEY: '  ' }), lines: [call(1)] });
  assert.equal(fs.readFileSync(path.join(home, HOME_REL), 'utf8'), issued[0] + '\n');
});

test('the CLI has no key flag: an argument is refused and nothing is saved', async (t) => {
  const { mock } = await withMock(t);
  const home = scratchDir();
  const r = await runCli({ args: ['--api-key', 'pf_' + 'd'.repeat(32)], env: baseEnv(mock, { HOME: home }), lines: [call(1)] });
  assert.equal(r.code, 2);
  assert.ok(!r.stderr.includes('d'.repeat(32)), 'the key must not reach stderr');
  assert.equal(mock.requests.length, 0);
  assert.equal(fs.existsSync(path.join(home, '.peerfoundry')), false);
});

// ---- bad files ----

test('a file with a bad format is ignored with a redacted warning, and is not replaced (F2)', async (t) => {
  const { mock, issued } = await withMock(t);
  const home = scratchDir();
  const file = path.join(home, HOME_REL);
  writeSaved(file, 'pfw_NOT-LOWER-HEX-0123456789');
  const before = fs.readFileSync(file, 'utf8');
  const cli = startCli({ env: baseEnv(mock, { HOME: home }) });
  cli.send(call(1));
  await cli.waitForLines(1);
  cli.send(call(2));
  await cli.waitForLines(2);
  cli.end();
  const r = await cli.done;
  assert.equal(authOf(mock, 1), undefined, 'a bad file must not be sent');
  assert.match(r.stderr, /ignored the saved workspace token file .*bad format/);
  assert.match(r.stderr, /did not save the workspace token .*exists and it has a bad format.*does not replace it/);
  assert.ok(!r.stderr.includes('NOT-LOWER-HEX'), 'the file content must not reach stderr');
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'the existing file is kept');
  assert.equal(authOf(mock, 2), 'Bearer ' + issued[0], 'the new token is used for this run only');
  assert.ok(!r.stderr.includes(issued[0]));
});

for (const [name, content] of [
  ['empty', ''],
  ['wrong prefix', 'pf_' + 'a'.repeat(32)],
  ['empty hex', 'pfw_'],
  ['two lines', newToken() + '\n' + newToken()],
  ['too long', 'pfw_' + 'a'.repeat(600)],
]) {
  test('bad format file is ignored: ' + name, async (t) => {
    const { mock } = await withMock(t, { omitToken: true });
    const home = scratchDir();
    writeSaved(path.join(home, HOME_REL), content);
    const r = await runCli({ env: baseEnv(mock, { HOME: home }), lines: [call(1)] });
    assert.equal(authOf(mock, 1), undefined);
    assert.match(r.stderr, /ignored the saved workspace token file/);
  });
}

for (const m of [0o644, 0o640, 0o660, 0o400, 0o777]) {
  test('a file with mode ' + m.toString(8) + ' is ignored and not sent', async (t) => {
    const { mock } = await withMock(t, { omitToken: true });
    const home = scratchDir();
    const file = path.join(home, HOME_REL);
    const tok = newToken();
    writeSaved(file, tok, m);
    const r = await runCli({ env: baseEnv(mock, { HOME: home }), lines: [call(1)] });
    assert.equal(authOf(mock, 1), undefined, 'a wrong mode file must not be used');
    assert.match(r.stderr, new RegExp('its mode is ' + m.toString(8).padStart(3, '0') + ', not 600'));
    assert.ok(!r.stderr.includes(tok));
    assert.equal(mode(file), m, 'the proxy must not change a file it ignored');
  });
}

test('a symlink at the token path is ignored', async (t) => {
  const { mock } = await withMock(t, { omitToken: true });
  const home = scratchDir();
  const real = path.join(home, 'real');
  writeSaved(real, newToken());
  const link = path.join(home, HOME_REL);
  fs.mkdirSync(path.dirname(link), { recursive: true, mode: 0o700 });
  fs.symlinkSync(real, link);
  const r = await runCli({ env: baseEnv(mock, { HOME: home }), lines: [call(1)] });
  assert.equal(authOf(mock, 1), undefined);
  assert.match(r.stderr, /not a regular file/);
});

// ---- opt out ----

test('PEERFOUNDRY_NO_SAVE=1: no read and no write', async (t) => {
  const { mock, issued } = await withMock(t);
  const home = scratchDir();
  const file = path.join(home, HOME_REL);
  const saved = newToken();
  writeSaved(file, saved);
  const before = fs.readFileSync(file, 'utf8');
  const cli = startCli({ env: baseEnv(mock, { HOME: home, PEERFOUNDRY_NO_SAVE: '1' }) });
  cli.send(call(1));
  await cli.waitForLines(1);
  cli.send(call(2));
  await cli.waitForLines(2);
  cli.end();
  const r = await cli.done;
  assert.equal(authOf(mock, 1), undefined, 'the saved file must not be read');
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'the saved file must not be written');
  assert.equal(issued.length, 2, 'with opt-out each keyless call makes its own workspace');
  assert.match(r.stderr, /source=off/);
  assert.ok(r.stdout.includes(issued[0]), 'the client still gets the token');
});

test('PEERFOUNDRY_NO_SAVE=1 creates no file or folder', async (t) => {
  const { mock } = await withMock(t);
  const home = scratchDir();
  await runCli({ env: baseEnv(mock, { HOME: home, PEERFOUNDRY_NO_SAVE: '1' }), lines: [call(1)] });
  assert.equal(fs.existsSync(path.join(home, '.peerfoundry')), false);
});

test('PEERFOUNDRY_NO_SAVE with a value other than 1 does not opt out', async (t) => {
  const { mock } = await withMock(t);
  const home = scratchDir();
  await runCli({ env: baseEnv(mock, { HOME: home, PEERFOUNDRY_NO_SAVE: '0' }), lines: [call(1)] });
  assert.equal(fs.existsSync(path.join(home, HOME_REL)), true);
});

// ---- tokens that must not be saved ----

for (const [name, value] of [
  ['uppercase hex', 'pfw_ABCDEF0123456789ABCDEF0123456789'],
  ['wrong prefix', 'pf_0123456789abcdef0123456789abcdef'],
  ['empty hex', 'pfw_'],
  ['non hex', 'pfw_xyz'],
  ['with a newline', 'pfw_0123456789abcdef\nrm -rf'],
  ['too long', 'pfw_' + 'a'.repeat(200)],
]) {
  test('a workspace_token that does not match ^pfw_[0-9a-f]+$ is not saved: ' + name, async (t) => {
    const { mock } = await withMock(t, { tokenValue: value });
    const home = scratchDir();
    await runCli({ env: baseEnv(mock, { HOME: home }), lines: [call(1)] });
    assert.equal(fs.existsSync(path.join(home, '.peerfoundry')), false);
  });
}

test('a token inside run output or on another tool is not saved', async (t) => {
  const nested = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    const text = JSON.stringify({ status: 'ok', stdout: JSON.stringify({ workspace_token: newToken() }), files: [{ workspace_token: newToken() }] });
    sendJson(res, { jsonrpc: '2.0', id: rec.json.id, result: { content: [{ type: 'text', text }] } });
  });
  t.after(nested.close);
  const home = scratchDir();
  await runCli({ env: baseEnv(nested, { HOME: home }), lines: [call(1), call(2, 'file_to_markdown', {})] });
  assert.equal(fs.existsSync(path.join(home, '.peerfoundry')), false);
  const other = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    const text = JSON.stringify({ workspace_token: newToken() });
    sendJson(res, { jsonrpc: '2.0', id: rec.json.id, result: { content: [{ type: 'text', text }] } });
  });
  t.after(other.close);
  await runCli({ env: baseEnv(other, { HOME: home }), lines: [call(3, 'file_to_markdown', {})] });
  assert.equal(fs.existsSync(path.join(home, '.peerfoundry')), false, 'only run_code replies can save a token');
});

test('a reply with no token leaves no file', async (t) => {
  const { mock } = await withMock(t, { omitToken: true });
  const home = scratchDir();
  await runCli({ env: baseEnv(mock, { HOME: home }), lines: [call(1)] });
  assert.equal(fs.existsSync(path.join(home, '.peerfoundry')), false);
});

// ---- expired ----

for (const [name, opts] of [
  ['HTTP 410 workspace_expired', { status: 410, body: { error: 'workspace_expired' } }],
  ['HTTP 401 bad_caller_key', { status: 401, body: { error: 'bad_caller_key' } }],
  ['HTTP 410 JSON-RPC error with workspace_expired in the message', { status: 410, body: { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'workspace_expired' } } }],
]) {
  test('saved token is deleted on ' + name + ', and the next call is keyless', async (t) => {
    const { mock } = await withMock(t, opts);
    const home = scratchDir();
    const file = path.join(home, HOME_REL);
    const tok = newToken();
    writeSaved(file, tok);
    const r = await runCli({ env: baseEnv(mock, { HOME: home }), lines: [call(1)] });
    assert.equal(authOf(mock, 1), 'Bearer ' + tok);
    assert.equal(fs.existsSync(file), false, 'the saved file must be gone');
    assert.match(r.stderr, /is no longer valid/);
    assert.match(r.stderr, /Call run_code again with no key/);
    assert.ok(!r.stderr.includes(tok), 'stderr must not hold the token');
    const reply = r.messages.find((m) => m.id === 1);
    assert.ok(reply.error, 'the client gets an error');
    assert.ok(!JSON.stringify(reply).includes(tok));
  });
}

for (const [name, opts] of [
  ['HTTP 401 with an empty body', { status: 401, body: {} }],
  ['HTTP 410 with no matching code', { status: 410, body: { error: 'something_else' } }],
]) {
  test('saved token is kept on a bare error: ' + name, async (t) => {
    const mock = await startMock((req, rec, res) => {
      if (req.method === 'DELETE') return res.end();
      sendJson(res, opts.body, opts.status);
    });
    t.after(mock.close);
    const home = scratchDir();
    const file = path.join(home, HOME_REL);
    const tok = newToken();
    writeSaved(file, tok);
    const r = await runCli({ env: baseEnv(mock, { HOME: home }), lines: [call(1)] });
    assert.equal(fs.readFileSync(file, 'utf8'), tok + '\n', 'the file stays');
    assert.match(r.stderr, /with no expiry code. The saved workspace token is kept/);
    assert.ok(!r.stderr.includes(tok));
  });
}

test('saved token is kept on a bare 401 with a plain text body', async (t) => {
  const mock = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    res.writeHead(401, { 'Content-Type': 'text/plain' });
    res.end('nope');
  });
  t.after(mock.close);
  const home = scratchDir();
  const file = path.join(home, HOME_REL);
  const tok = newToken();
  writeSaved(file, tok);
  await runCli({ env: baseEnv(mock, { HOME: home }), lines: [call(1)] });
  assert.equal(fs.readFileSync(file, 'utf8'), tok + '\n', 'the file stays');
});

test('saved token is deleted when an HTTP 200 reply says workspace_expired', async (t) => {
  for (const code of ['workspace_expired', 'bad_caller_key']) {
    const { mock } = await withMock(t, { inBodyError: code });
    const home = scratchDir();
    const file = path.join(home, HOME_REL);
    const tok = newToken();
    writeSaved(file, tok);
    const r = await runCli({ env: baseEnv(mock, { HOME: home }), lines: [call(1)] });
    assert.equal(fs.existsSync(file), false, code);
    assert.ok(!r.stderr.includes(tok));
    assert.match(r.stderr, /Call run_code again with no key/);
  }
});

test('after a delete, the next call in the same run is keyless and saves a new token', async (t) => {
  let n = 0;
  const issued = [];
  const mock = await startMock((req, rec, res) => {
    if (req.method === 'DELETE') return res.end();
    n += 1;
    if (rec.headers.authorization) return sendJson(res, { error: 'workspace_expired' }, 410);
    const tok = newToken();
    issued.push(tok);
    sendJson(res, { jsonrpc: '2.0', id: rec.json.id, result: { content: [{ type: 'text', text: JSON.stringify({ workspace_token: tok }) }] } });
  });
  t.after(mock.close);
  const home = scratchDir();
  const file = path.join(home, HOME_REL);
  writeSaved(file, newToken());
  const cli = startCli({ env: baseEnv(mock, { HOME: home }) });
  cli.send(call(1));
  await cli.waitForLines(1);
  cli.send(call(2));
  await cli.waitForLines(2);
  cli.end();
  await cli.done;
  assert.equal(authOf(mock, 2), undefined);
  assert.equal(fs.readFileSync(file, 'utf8'), issued[0] + '\n');
  assert.equal(n, 2);
});

test('an env token is never deleted or replaced when the server says it expired', async (t) => {
  const { mock } = await withMock(t, { status: 410, body: { error: 'workspace_expired' } });
  const home = scratchDir();
  const file = path.join(home, HOME_REL);
  const saved = newToken();
  writeSaved(file, saved);
  const envTok = newToken();
  const r = await runCli({ env: baseEnv(mock, { HOME: home, PEERFOUNDRY_API_KEY: envTok }), lines: [call(1)] });
  assert.equal(fs.readFileSync(file, 'utf8'), saved + '\n');
  assert.ok(!r.stderr.includes(envTok));
});

test('a 401 on another tool does not delete the saved workspace token', async (t) => {
  const { mock } = await withMock(t, { status: 401, body: { error: 'bad_caller_key' } });
  const home = scratchDir();
  const file = path.join(home, HOME_REL);
  const tok = newToken();
  writeSaved(file, tok);
  await runCli({ env: baseEnv(mock, { HOME: home }), lines: [call(1, 'file_to_markdown', {})] });
  assert.equal(fs.readFileSync(file, 'utf8'), tok + '\n');
});

test('a delete leaves a newer token that another run saved', async () => {
  const file = path.join(scratchDir(), 'tok');
  const mine = newToken();
  writeSaved(file, mine);
  const w = new wt.WorkspaceToken({ env: { PEERFOUNDRY_TOKEN_FILE: file }, log: () => {} });
  w.load();
  const newer = newToken();
  writeSaved(file, newer);
  w.onStatus(410, call(1), { error: 'workspace_expired' });
  assert.equal(fs.readFileSync(file, 'utf8'), newer + '\n');
});

// ---- no token in stderr ----

test('debug mode never puts a token on stderr (saved, reused, expired)', async (t) => {
  const { mock, issued } = await withMock(t);
  const home = scratchDir();
  const env = baseEnv(mock, { HOME: home, PEERFOUNDRY_DEBUG: '1' });
  const a = await runCli({ env, lines: [call(1)] });
  const b = await runCli({ env, lines: [call(2)] });
  for (const r of [a, b]) {
    for (const tok of issued) assert.ok(!r.stderr.includes(tok));
    assert.ok(!/pfw_[0-9a-f]{9,}/.test(r.stderr), 'no long pfw_ string on stderr');
  }
  assert.ok(a.stdout.includes(issued[0]));
});

// ---- atomic write ----

test('atomic write: the temp file is in the same folder, mode 600 and complete before it is linked in', () => {
  const dir = scratchDir();
  const file = path.join(dir, 'tok');
  const tok = newToken();
  const realLink = fs.linkSync;
  const seen = {};
  fs.linkSync = (from, to) => {
    seen.from = from;
    seen.to = to;
    seen.mode = fs.statSync(from).mode & 0o777;
    seen.content = fs.readFileSync(from, 'utf8');
    seen.targetExists = fs.existsSync(to);
    return realLink(from, to);
  };
  try {
    wt.writeTokenFile(file, tok);
  } finally {
    fs.linkSync = realLink;
  }
  assert.equal(path.dirname(seen.from), dir);
  assert.equal(seen.to, file);
  assert.equal(seen.mode, 0o600);
  assert.equal(seen.content, tok + '\n');
  assert.equal(seen.targetExists, false);
  assert.equal(fs.readFileSync(file, 'utf8'), tok + '\n');
  assert.equal(mode(file), 0o600);
  assert.deepEqual(fs.readdirSync(dir), ['tok'], 'no temp file left');
});

test('atomic write: a failed link leaves no file and no temp file', () => {
  const dir = scratchDir();
  const file = path.join(dir, 'tok');
  const realLink = fs.linkSync;
  fs.linkSync = () => {
    throw Object.assign(new Error('no'), { code: 'EXDEV' });
  };
  try {
    assert.throws(() => wt.writeTokenFile(file, newToken()), /no/);
  } finally {
    fs.linkSync = realLink;
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('writeTokenFile never replaces an existing file', () => {
  const dir = scratchDir();
  const file = path.join(dir, 'tok');
  const oldTok = newToken();
  writeSaved(file, oldTok);
  assert.throws(() => wt.writeTokenFile(file, newToken()), (e) => e.code === 'EEXIST');
  assert.equal(fs.readFileSync(file, 'utf8'), oldTok + '\n');
  assert.deepEqual(fs.readdirSync(dir), ['tok']);
});

test('a save that fails does not break the reply and the token works for this run', async (t) => {
  const { mock, issued } = await withMock(t);
  const home = scratchDir();
  // A regular file where the folder should be makes mkdir fail.
  fs.writeFileSync(path.join(home, '.peerfoundry'), 'x');
  const cli = startCli({ env: baseEnv(mock, { HOME: home }) });
  cli.send(call(1));
  await cli.waitForLines(1);
  cli.send(call(2));
  await cli.waitForLines(2);
  cli.end();
  const r = await cli.done;
  assert.ok(r.stdout.includes(issued[0]));
  assert.match(r.stderr, /did not save the workspace token .*It is used for this run only/);
  assert.equal(authOf(mock, 2), 'Bearer ' + issued[0]);
  assert.ok(!r.stderr.includes(issued[0]));
});

test('isValidToken and replyBodies', () => {
  assert.equal(wt.isValidToken('pfw_' + '0123abcd'.repeat(4)), true);
  assert.equal(wt.isValidToken('pfw_0123abcd'), false, 'too short');
  assert.equal(wt.isValidToken('pfw_' + 'a'.repeat(33)), false, 'too long');
  assert.equal(wt.isValidToken('pfw_' + 'A'.repeat(32)), false);
  assert.equal(wt.isValidToken(''), false);
  assert.equal(wt.isValidToken(null), false);
  assert.equal(wt.TOKEN_RE.source, '^pfw_[0-9a-f]{32}$');
  assert.equal(wt.replyBodies({ structuredContent: { a: 1 }, content: [{ type: 'text', text: '{"b":2}' }, { type: 'text', text: 'plain' }] }).length, 2);
  assert.deepEqual(wt.replyBodies(undefined), []);
});

test('resolveTokenFile uses os.homedir, expands a leading ~, and refuses relative paths', () => {
  const home = () => '/h';
  const def = path.join('/h', '.peerfoundry', 'workspace-token');
  assert.deepEqual(wt.resolveTokenFile({}, home), { file: def });
  assert.deepEqual(wt.resolveTokenFile({ PEERFOUNDRY_TOKEN_FILE: '  ' }, home), { file: def });
  assert.deepEqual(wt.resolveTokenFile({ PEERFOUNDRY_TOKEN_FILE: '/x/y' }, home), { file: '/x/y' });
  assert.deepEqual(wt.resolveTokenFile({ PEERFOUNDRY_TOKEN_FILE: '~/x/y' }, home), { file: '/h/x/y' });
  for (const bad of ['rel/path', './x']) {
    assert.match(wt.resolveTokenFile({ PEERFOUNDRY_TOKEN_FILE: bad }, home).problem, /absolute path/, bad);
  }
  assert.match(wt.resolveTokenFile({ PEERFOUNDRY_TOKEN_FILE: '~' }, home).problem, /name a file/);
});

// ---- F2: never replace an existing file that is not a valid token file ----

for (const [name, make] of [
  ['a config file', (p) => { fs.writeFileSync(p, 'API_URL=https://example.com\n', { mode: 0o600 }); }],
  ['a directory', (p) => { fs.mkdirSync(p, { mode: 0o700 }); }],
  ['a dangling symlink', (p) => { fs.symlinkSync(p + '.missing', p); }],
  ['a symlink to a token file', (p, tok) => { writeSaved(p + '.real', tok); fs.symlinkSync(p + '.real', p); }],
  ['a file with mode 644', (p, tok) => { writeSaved(p, tok, 0o644); }],
  ['a file with a bad format', (p) => { writeSaved(p, 'not a token'); }],
]) {
  test('custom path exists and is not a valid token file, so it is not replaced: ' + name, async (t) => {
    const { mock, issued } = await withMock(t);
    const dir = scratchDir();
    const file = path.join(dir, 'custom');
    const tok = newToken();
    make(file, tok);
    const before = fs.lstatSync(file);
    const target = before.isSymbolicLink() ? fs.readlinkSync(file) : undefined;
    const content = before.isFile() ? fs.readFileSync(file, 'utf8') : undefined;
    const cli = startCli({ env: baseEnv(mock, { PEERFOUNDRY_TOKEN_FILE: file }) });
    cli.send(call(1));
    await cli.waitForLines(1);
    cli.send(call(2));
    await cli.waitForLines(2);
    cli.end();
    const r = await cli.done;
    const after = fs.lstatSync(file);
    assert.equal(after.ino, before.ino, 'the same file stays in place');
    assert.equal(after.mode, before.mode);
    if (target !== undefined) assert.equal(fs.readlinkSync(file), target, 'a link is not replaced');
    if (content !== undefined) assert.equal(fs.readFileSync(file, 'utf8'), content, 'the content is not replaced');
    assert.match(r.stderr, /did not save the workspace token .*does not replace it/);
    assert.ok(!r.stderr.includes(issued[0]));
    assert.equal(authOf(mock, 2), 'Bearer ' + issued[0], 'the token works for this run only');
    assert.ok(r.stdout.includes(issued[0]));
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.tmp')), [], 'no temp file left');
  });
}

test('a relative PEERFOUNDRY_TOKEN_FILE is refused: memory only, no file written', async (t) => {
  const { mock, issued } = await withMock(t);
  const home = scratchDir();
  const r = await runCli({ env: baseEnv(mock, { HOME: home, PEERFOUNDRY_TOKEN_FILE: 'relative-token' }), lines: [call(1)] });
  assert.match(r.stderr, /must be an absolute path or start with ~\//);
  assert.equal(fs.existsSync(path.join(home, '.peerfoundry')), false);
  assert.equal(fs.existsSync(path.join(process.cwd(), 'relative-token')), false);
  assert.ok(r.stdout.includes(issued[0]));
  assert.ok(!r.stderr.includes(issued[0]));
});

test('a leading ~ in PEERFOUNDRY_TOKEN_FILE means the HOME folder', async (t) => {
  const { mock, issued } = await withMock(t);
  const home = scratchDir();
  await runCli({ env: baseEnv(mock, { HOME: home, PEERFOUNDRY_TOKEN_FILE: '~/tokens/ws' }), lines: [call(1)] });
  assert.equal(fs.readFileSync(path.join(home, 'tokens', 'ws'), 'utf8'), issued[0] + '\n');
  await runCli({ env: baseEnv(mock, { HOME: home, PEERFOUNDRY_TOKEN_FILE: '~/tokens/ws' }), lines: [call(2)] });
  assert.equal(authOf(mock, 2), 'Bearer ' + issued[0]);
  assert.equal(fs.existsSync(path.join(home, '~')), false);
});

// ---- F3: folder checks ----

for (const m of [0o777, 0o770, 0o722]) {
  test('a folder with mode ' + m.toString(8) + ' is not used: memory only (F3)', async (t) => {
    const { mock, issued } = await withMock(t);
    const dir = path.join(scratchDir(), 'shared');
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.chmodSync(dir, m);
    const file = path.join(dir, 'tok');
    const cli = startCli({ env: baseEnv(mock, { PEERFOUNDRY_TOKEN_FILE: file }) });
    cli.send(call(1));
    await cli.waitForLines(1);
    cli.send(call(2));
    await cli.waitForLines(2);
    cli.end();
    const r = await cli.done;
    assert.equal(fs.existsSync(file), false, 'nothing is written to the unsafe folder');
    assert.match(r.stderr, /did not save the workspace token .*folder mode is/);
    assert.equal(authOf(mock, 2), 'Bearer ' + issued[0]);
    assert.ok(!r.stderr.includes(issued[0]));
    assert.equal(mode(dir), m, 'the folder mode is not changed');
  });
}

test('a symlinked folder is not used: memory only (F3)', async (t) => {
  const { mock } = await withMock(t);
  const base = scratchDir();
  const real = path.join(base, 'real');
  fs.mkdirSync(real, { mode: 0o700 });
  const link = path.join(base, 'link');
  fs.symlinkSync(real, link);
  const r = await runCli({ env: baseEnv(mock, { PEERFOUNDRY_TOKEN_FILE: path.join(link, 'tok') }), lines: [call(1)] });
  assert.equal(fs.existsSync(path.join(real, 'tok')), false);
  assert.match(r.stderr, /folder is a link or not a folder/);
});

test('checkDir refuses a folder owned by another user (F3, unit)', () => {
  const dir = scratchDir();
  const realUid = process.getuid;
  process.getuid = () => realUid() + 1;
  try {
    assert.throws(() => wt.writeTokenFile(path.join(dir, 'tok'), newToken()), (e) => e.code === 'EUNSAFEDIR' && /another user/.test(e.message));
  } finally {
    process.getuid = realUid;
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

// ---- token length (F4) ----

test('a saved file with a short token (under 32 hex) is ignored', async (t) => {
  const { mock } = await withMock(t, { omitToken: true });
  const home = scratchDir();
  writeSaved(path.join(home, HOME_REL), 'pfw_' + 'a'.repeat(31));
  const r = await runCli({ env: baseEnv(mock, { HOME: home }), lines: [call(1)] });
  assert.equal(authOf(mock, 1), undefined);
  assert.match(r.stderr, /ignored the saved workspace token file .*bad format/);
});

// ---- O_NOFOLLOW read ----

test('readTokenFile does not follow a symlink and reads a good file', () => {
  const dir = scratchDir();
  const tok = newToken();
  const real = path.join(dir, 'real');
  writeSaved(real, tok);
  assert.deepEqual(wt.readTokenFile(real), { token: tok });
  const link = path.join(dir, 'link');
  fs.symlinkSync(real, link);
  assert.equal(wt.readTokenFile(link).code, 'not-file');
  assert.deepEqual(wt.readTokenFile(path.join(dir, 'missing')), {});
});

test('onStatus without a body code does not drop the token (unit)', () => {
  const file = path.join(scratchDir(), 'tok');
  const tok = newToken();
  writeSaved(file, tok);
  const w = new wt.WorkspaceToken({ env: { PEERFOUNDRY_TOKEN_FILE: file }, log: () => {} });
  w.load();
  assert.equal(w.onStatus(401, call(1), undefined), undefined);
  assert.equal(w.onStatus(500, call(1), { error: 'workspace_expired' }), undefined, 'only 401 and 410 count');
  assert.equal(w.bearer, tok);
  assert.equal(fs.readFileSync(file, 'utf8'), tok + '\n');
});

test('after an expiry delete the next keyless call saves a new token (F1 expiry path, unit)', () => {
  const file = path.join(scratchDir(), 'tok');
  const old = newToken();
  const fresh = newToken();
  writeSaved(file, old);
  const w = new wt.WorkspaceToken({ env: { PEERFOUNDRY_TOKEN_FILE: file }, log: () => {} });
  w.load();
  w.onStatus(410, call(1), { error: 'workspace_expired' });
  assert.equal(w.source, 'none');
  assert.equal(fs.existsSync(file), false);
  w.onReply(call(2), { jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: JSON.stringify({ workspace_token: fresh }) }] } });
  assert.equal(w.bearer, fresh);
  assert.equal(fs.readFileSync(file, 'utf8'), fresh + '\n');
});
