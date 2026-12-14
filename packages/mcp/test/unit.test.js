'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validateUrl, loadConfig, ConfigError, DEFAULT_URL } = require('../src/config');
const { redact, keyPrefix } = require('../src/redact');
const { isSafeProtocolVersion } = require('../src/transport');
const { SseParser } = require('../src/sse');
const { runCli, BIN } = require('./helpers');
const pkg = require('../package.json');

test('default URL is the PeerFoundry HTTPS endpoint', () => {
  assert.equal(DEFAULT_URL, 'https://run.peerfoundry.ai/mcp');
  assert.equal(loadConfig({}).url.href, DEFAULT_URL);
});

test('validateUrl accepts allowed targets', () => {
  assert.ok(validateUrl('https://run.peerfoundry.ai/mcp'));
  assert.ok(validateUrl('https://peerfoundry.ai/mcp'));
  assert.ok(validateUrl('https://staging.run.peerfoundry.ai/mcp'));
  assert.ok(validateUrl('https://localhost:8443/mcp'));
  assert.ok(validateUrl('http://localhost:8787/mcp', { allowInsecureLocalhost: true }));
  assert.ok(validateUrl('http://127.0.0.1:8787/mcp', { allowInsecureLocalhost: true }));
  assert.ok(validateUrl('http://[::1]:8787/mcp', { allowInsecureLocalhost: true }));
  assert.ok(validateUrl('https://mcp.example.com/mcp', { extraHosts: ['mcp.example.com'] }));
});

test('validateUrl rejects non-HTTPS and non-localhost http', () => {
  for (const u of [
    'http://run.peerfoundry.ai/mcp',
    'http://example.com/mcp',
    'http://localhost:8787/mcp', // no test-mode flag
    'ftp://run.peerfoundry.ai/mcp',
    'file:///etc/passwd',
    'ws://run.peerfoundry.ai/mcp',
  ]) {
    assert.throws(() => validateUrl(u), ConfigError, u);
  }
  assert.throws(() => validateUrl('http://example.com/mcp', { allowInsecureLocalhost: true }), ConfigError);
});

test('validateUrl rejects other hosts, look-alike hosts and embedded credentials', () => {
  for (const u of [
    'https://example.com/mcp',
    'https://evilpeerfoundry.ai/mcp',
    'https://peerfoundry.ai.evil.com/mcp',
    'https://169.254.169.254/latest',
    'https://10.0.0.5/mcp',
    'https://user:pass@run.peerfoundry.ai/mcp',
    'https://run.peerfoundry.ai@evil.com/mcp',
    'not a url',
  ]) {
    assert.throws(() => validateUrl(u), ConfigError, u);
  }
});

test('loadConfig checks the timeout and the key', () => {
  assert.equal(loadConfig({ PEERFOUNDRY_TIMEOUT_MS: '2500' }).timeoutMs, 2500);
  assert.throws(() => loadConfig({ PEERFOUNDRY_TIMEOUT_MS: 'abc' }), ConfigError);
  assert.throws(() => loadConfig({ PEERFOUNDRY_TIMEOUT_MS: '5' }), ConfigError);
  assert.throws(() => loadConfig({ PEERFOUNDRY_TIMEOUT_MS: '9999999' }), ConfigError);
  assert.throws(() => loadConfig({ PEERFOUNDRY_API_KEY: 'pf_a\r\nX-Evil: 1' }), ConfigError);
  assert.equal(loadConfig({ PEERFOUNDRY_API_KEY: '  ' }).apiKey, undefined);
  assert.equal(loadConfig({ PEERFOUNDRY_API_KEY: ' pf_abc ' }).apiKey, 'pf_abc');
});

test('redact keeps an 8 character prefix only', () => {
  const key = 'pf_0123456789abcdef0123456789abcdef';
  assert.equal(keyPrefix(key), 'pf_01234...');
  assert.equal(keyPrefix(undefined), '(none)');
  assert.equal(redact(`key=${key}`, key), 'key=pf_01234...');
  assert.equal(redact(`other pf_ffffffffffffffffffffffffffffffff`), 'other pf_fffff...');
  assert.equal(redact('Authorization: Bearer secrettokenvalue123'), 'Authorization: Bearer secretto...');
  assert.ok(!redact(`a ${key} b ${key}`, key).includes(key));
});

test('redact hides pfw_ workspace tokens in every form', () => {
  const tok = 'pfw_0123456789abcdef0123456789abcdef';
  assert.equal(keyPrefix(tok), 'pfw_0123...');
  assert.equal(redact(`token=${tok}`, tok), 'token=pfw_0123...');
  assert.equal(redact('other pfw_ffffffffffffffffffffffffffffffff'), 'other pfw_ffff...');
  assert.equal(redact('{"workspace_token":"pfw_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}'), '{"workspace_token":"pfw_aaaa..."}');
  assert.equal(redact(`Authorization: Bearer ${tok}`), 'Authorization: Bearer pfw_0123...');
  const mixed = redact(`a ${tok} b pf_0123456789abcdef0123456789abcdef`);
  assert.ok(!mixed.includes(tok) && !mixed.includes('pf_0123456789abcdef0123456789abcdef'));
});

test('loadConfig accepts a pfw_ workspace token as the key', () => {
  const tok = 'pfw_0123456789abcdef0123456789abcdef';
  assert.equal(loadConfig({ PEERFOUNDRY_API_KEY: tok }).apiKey, tok);
});

test('SseParser handles split chunks, CRLF, comments and multi-line data', () => {
  const p = new SseParser();
  assert.deepEqual(p.push('data: {"a"'), []);
  assert.deepEqual(p.push(':1}\r\n\r'), []);
  assert.deepEqual(p.push('\n: comment\n\nevent: ping\ndata: x\ndata: y\nid: 3\n\n'), [
    { event: 'message', data: '{"a":1}', id: undefined },
    { event: 'ping', data: 'x\ny', id: '3' },
  ]);
  assert.deepEqual(p.push('data: tail'), []);
  assert.deepEqual(p.flush(), [{ event: 'message', data: 'tail', id: undefined }]);
});

test('SseParser ignores events without data', () => {
  const p = new SseParser();
  assert.deepEqual(p.push('event: x\n\nretry: 100\n\n'), []);
});

test('CLI --version prints the package version', async () => {
  const r = await runCli({ args: ['--version'] });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), pkg.version);
  assert.equal(r.stderr, '');
  const short = await runCli({ args: ['-v'] });
  assert.equal(short.stdout.trim(), pkg.version);
});

test('CLI --help lists the variables and the default URL', async () => {
  const r = await runCli({ args: ['--help'] });
  assert.equal(r.code, 0);
  for (const name of ['PEERFOUNDRY_API_KEY', 'PEERFOUNDRY_MCP_URL', 'PEERFOUNDRY_TIMEOUT_MS', DEFAULT_URL]) {
    assert.ok(r.stdout.includes(name), name);
  }
});

test('CLI rejects an unknown argument with exit 2', async () => {
  const r = await runCli({ args: ['--nope'] });
  assert.equal(r.code, 2);
  assert.equal(r.stdout, '');
});

test('CLI exits 2 for a bad URL and prints nothing on stdout', async () => {
  for (const url of ['http://example.com/mcp', 'https://example.com/mcp', 'http://run.peerfoundry.ai/mcp']) {
    const r = await runCli({ env: { PEERFOUNDRY_MCP_URL: url }, lines: [] });
    assert.equal(r.code, 2, url);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /config error/);
  }
});

test('CLI never prints the key when the config is bad', async () => {
  const key = 'pf_0123456789abcdef0123456789abcdef';
  const r = await runCli({ env: { PEERFOUNDRY_API_KEY: key, PEERFOUNDRY_MCP_URL: 'http://example.com' } });
  assert.equal(r.code, 2);
  assert.ok(!r.stderr.includes(key));
});

test('the bin file is executable and has a node shebang', () => {
  const fs = require('node:fs');
  const first = fs.readFileSync(BIN, 'utf8').split('\n')[0];
  assert.equal(first, '#!/usr/bin/env node');
  assert.ok(fs.statSync(BIN).mode & 0o111);
});

test('package has no runtime dependencies and sets the expected fields', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  assert.equal(pkg.name, '@peerfoundry/mcp');
  assert.equal(pkg.version, '0.3.0');
  assert.equal(pkg.mcpName, 'ai.peerfoundry/run');
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.engines.node, '>=20.0.0');
  assert.deepEqual(pkg.bin, { 'peerfoundry-mcp': './bin/peerfoundry-mcp.js' });
  assert.equal(pkg.scripts.test, 'node --test');
  const license = fs.readFileSync(path.join(__dirname, '..', 'LICENSE'), 'utf8');
  assert.match(license, /MIT License/);
  assert.match(license, /Copyright \(c\) 2026 PeerFoundry/);
});

test('isSafeProtocolVersion accepts MCP date tokens only', () => {
  for (const v of ['2024-11-05', '2025-03-26', '2025-11-25']) {
    assert.equal(isSafeProtocolVersion(v), true, v);
  }
  for (const v of [
    '',
    '2025-3-26',
    '2025-03-26 ',
    ' 2025-03-26',
    '2025/03/26',
    'v2025-03-26',
    '2025-03-26\r\nX-Injected: 1',
    '2025-03-26\nX-Injected: 1',
    '2025-03-26\0',
    'not-a-date',
    'http://evil.example',
    'x'.repeat(33),
    20250326,
    null,
    undefined,
  ]) {
    assert.equal(isSafeProtocolVersion(v), false, String(v));
  }
});
