'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const RECIPE = path.join(ROOT, 'examples', 'three-call-recipe.sh');
const TOKEN = 'pfw_0123456789abcdef0123456789abcdef';

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

test('required repo files exist', () => {
  for (const f of ['README.md', 'SKILL.md', 'LICENSE', '.gitignore', 'package.json', 'examples/three-call-recipe.sh',
    'packages/mcp/package.json', 'packages/mcp/README.md', 'packages/mcp/LICENSE', 'packages/mcp/.gitignore',
    'packages/mcp/bin/peerfoundry-mcp.js', 'packages/mcp/src/redact.js', 'packages/mcp/src/workspace-token.js']) {
    assert.ok(fs.existsSync(path.join(ROOT, f)), f);
  }
});

test('LICENSE is MIT for PeerFoundry only', () => {
  const t = fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8');
  assert.match(t, /MIT License/);
  assert.match(t, /Copyright \(c\) 2026 PeerFoundry/);
});

test('no banned brand words and no em dash in any file', () => {
  const w = (...c) => c.join('');
  const banned = new RegExp([w('z', 'u', 'h', 'a', 'i', 'r'), '\\b' + w('z', 'u') + '\\b', w('z', 'e', 's', 't'), w('l', 'i', 'm', 'i', 't', 'f', 'a', 'c', 't', 's')].join('|'), 'i');
  const dash = String.fromCharCode(0x2014);
  for (const f of walk(ROOT)) {
    const t = fs.readFileSync(f, 'utf8');
    assert.ok(!banned.test(t), 'brand word in ' + f);
    assert.ok(!t.includes(dash), 'em dash in ' + f);
  }
});

test('no real secret shapes outside test fixtures', () => {
  const bad = /ghp_[A-Za-z0-9]{20,}|github_pat_|npm_[A-Za-z0-9]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY/;
  for (const f of walk(ROOT)) {
    if (f.includes(path.sep + 'test' + path.sep)) continue;
    assert.ok(!bad.test(fs.readFileSync(f, 'utf8')), 'secret shape in ' + f);
  }
});

test('docs pin @peerfoundry/mcp to the package version and link the policies', () => {
  const pkg = require('../packages/mcp/package.json');
  assert.equal(pkg.version, '0.3.0');
  assert.equal(pkg.mcpName, 'ai.peerfoundry/run');
  for (const f of ['README.md', 'SKILL.md', 'packages/mcp/README.md']) {
    const t = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.ok(t.includes('@peerfoundry/mcp@' + pkg.version), f + ' pin');
    assert.ok(!t.includes('@peerfoundry/mcp@0.1.0'), f + ' stale pin');
  }
  for (const f of ['README.md', 'packages/mcp/README.md']) {
    const t = fs.readFileSync(path.join(ROOT, f), 'utf8');
    for (const l of ['/terms', '/privacy', '/aup']) assert.ok(t.includes('https://run.peerfoundry.ai' + l), f + ' ' + l);
  }
});

test('recipe is executable and has valid bash syntax', () => {
  assert.ok(fs.statSync(RECIPE).mode & 0o111, 'not executable');
  const r = spawnSync('bash', ['-n', RECIPE], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

function startMock() {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      seen.push({ url: req.url, auth: req.headers.authorization, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      const n = seen.length;
      if (req.url === '/v1/feedback') return res.end('{"ok":true}');
      if (n === 1) {
        return res.end(JSON.stringify({ status: 'ok', exit_code: 0, workspace_token: TOKEN,
          workspace_notice: 'Save this token. Pass it next session to keep your files.',
          workspace_files: [{ path: 'notes.txt', size: 18, content_untrusted: true }],
          workspace_expires_at: { dubai: '2026-12-20T09:30:00+04:00', utc: '2026-12-20T05:30:00Z' } }));
      }
      return res.end(JSON.stringify({ status: 'ok', exit_code: 0, stdout: 'x',
        workspace_files: [{ path: 'notes.txt', size: 36, content_untrusted: true }] }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    seen, url: 'http://127.0.0.1:' + server.address().port,
    close: () => { server.closeAllConnections && server.closeAllConnections(); return new Promise((r) => server.close(r)); },
  })));
}

function runRecipe(env) {
  return new Promise((resolve) => {
    const child = spawn('bash', [RECIPE], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('recipe: call 1 has no Authorization, calls 2 and 3 send the saved token', async (t) => {
  const mock = await startMock();
  t.after(mock.close);
  const r = await runRecipe({ PEERFOUNDRY_RUN_URL: mock.url });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(mock.seen.length, 3);
  assert.ok(mock.seen.every((q) => q.url === '/v1/run'));
  assert.equal(mock.seen[0].auth, undefined);
  assert.equal(mock.seen[1].auth, 'Bearer ' + TOKEN);
  assert.equal(mock.seen[2].auth, 'Bearer ' + TOKEN);
  assert.match(mock.seen[0].body, /"language":"python"/);
  assert.ok(!r.stdout.includes(TOKEN + 'x'));
  assert.match(r.stdout, /Token prefix: pfw_0123\.\.\./);
});

test('recipe: resume mode skips call 1', async (t) => {
  const mock = await startMock();
  t.after(mock.close);
  const r = await runRecipe({ PEERFOUNDRY_RUN_URL: mock.url, PEERFOUNDRY_WORKSPACE_TOKEN: TOKEN });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(mock.seen.length, 2);
  assert.equal(mock.seen[0].auth, 'Bearer ' + TOKEN);
});

test('recipe: feedback is sent only when asked, and without any token', async (t) => {
  const mock = await startMock();
  t.after(mock.close);
  const none = await runRecipe({ PEERFOUNDRY_RUN_URL: mock.url, PEERFOUNDRY_WORKSPACE_TOKEN: TOKEN });
  assert.equal(none.code, 0);
  assert.ok(!mock.seen.some((q) => q.url === '/v1/feedback'));
  const mock2 = await startMock();
  t.after(mock2.close);
  const fb = await runRecipe({ PEERFOUNDRY_RUN_URL: mock2.url, PEERFOUNDRY_WORKSPACE_TOKEN: TOKEN, PEERFOUNDRY_FEEDBACK: 'I keep a "CSV" between sessions.' });
  assert.equal(fb.code, 0, fb.stderr);
  const q = mock2.seen.find((x) => x.url === '/v1/feedback');
  assert.ok(q, 'feedback call expected');
  assert.equal(q.auth, undefined);
  assert.equal(JSON.parse(q.body).message, 'I keep a "CSV" between sessions.');
});

test('recipe refuses a host that is not peerfoundry.ai and a bad token', async () => {
  const host = await runRecipe({ PEERFOUNDRY_RUN_URL: 'https://example.com', PEERFOUNDRY_WORKSPACE_TOKEN: TOKEN });
  assert.notEqual(host.code, 0);
  assert.match(host.stderr, /Refusing non-PeerFoundry host/);
  const bad = await runRecipe({ PEERFOUNDRY_RUN_URL: 'http://127.0.0.1:1', PEERFOUNDRY_WORKSPACE_TOKEN: 'pf_nope' });
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /No pfw_ workspace token/);
});

test('recipe rejects look-alike hosts and sends no request', async () => {
  const bad = [
    'https://evil.example/x.peerfoundry.ai',
    'https://evil.example#.peerfoundry.ai',
    'http://127.0.0.1:80@evil.example',
    'http://evil.example',
    'https://peerfoundry.ai.evil.example',
    'http://127.0.0.1',
  ];
  for (const url of bad) {
    const r = await runRecipe({ PEERFOUNDRY_RUN_URL: url, PEERFOUNDRY_WORKSPACE_TOKEN: TOKEN });
    assert.notEqual(r.code, 0, url);
    assert.match(r.stderr, /Refusing non-PeerFoundry host/, url);
  }
});

test('recipe host check source uses the exact regex', () => {
  const src = fs.readFileSync(RECIPE, 'utf8');
  assert.ok(src.includes('^https://([a-z0-9-]+\\.)*peerfoundry\\.ai(:443)?$'), 'https regex');
  assert.ok(src.includes('^http://127\\.0\\.0\\.1:[0-9]+$'), 'localhost regex');
  assert.ok(!/case "\$BASE"/.test(src), 'no case glob');
});

test('recipe keeps the token out of curl argv', () => {
  const src = fs.readFileSync(RECIPE, 'utf8');
  assert.ok(!/-H "Authorization/.test(src), 'no Authorization header in argv');
  assert.ok(src.includes('curl -sS --fail-with-body -m 60 -K -'), 'curl reads its config from stdin');
});

test('README and SKILL describe the saved token: path, modes, precedence, opt-out, delete', () => {
  for (const f of ['README.md', 'SKILL.md', 'packages/mcp/README.md']) {
    const t = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.ok(t.includes('~/.peerfoundry/workspace-token'), f + ' path');
    assert.ok(t.includes('PEERFOUNDRY_NO_SAVE=1'), f + ' opt-out');
    assert.ok(t.includes('PEERFOUNDRY_API_KEY'), f + ' precedence');
    assert.ok(/mode 700/.test(t) && /mode 600/.test(t), f + ' modes');
  }
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.ok(readme.includes('rm ~/.peerfoundry/workspace-token'), 'delete command');
});

test('README links to the Glama listing near the top', () => {
  const lines = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8').split('\n');
  const i = lines.findIndex((l) => l.includes('https://glama.ai/mcp/connectors/ai.peerfoundry/run'));
  assert.ok(i >= 0 && i < 10, 'Glama link in the first 10 lines');
  assert.ok(!lines.join('\n').includes('/badge'), 'the badge URL returns 404, so no badge');
});

test('the proxy copy holds the saved token code and no real token file path leaks into tests', () => {
  const t = fs.readFileSync(path.join(ROOT, 'packages/mcp/src/workspace-token.js'), 'utf8');
  assert.ok(t.includes('^pfw_[0-9a-f]{32}' + String.fromCharCode(36)), 'token regex');
  assert.ok(t.includes('PEERFOUNDRY_TOKEN_FILE'), 'test override');
  for (const f of walk(path.join(ROOT, 'packages/mcp/test'))) {
    assert.ok(!/['"]\/tmp\b/.test(fs.readFileSync(f, 'utf8')), 'no /tmp in ' + f);
  }
});

test('recipe check_token uses the 32 hex token regex', () => {
  const src = fs.readFileSync(RECIPE, 'utf8');
  assert.ok(src.includes('^pfw_[0-9a-f]{32}' + String.fromCharCode(36)), 'check_token regex');
  assert.ok(!src.includes('^pfw_[0-9a-f]+' + String.fromCharCode(36)), 'no open length regex');
});

test('SKILL.md does not quote the old workspace notice text', () => {
  const t = fs.readFileSync(path.join(ROOT, 'SKILL.md'), 'utf8');
  assert.ok(!t.includes('Pass it next session'), 'old notice text');
  assert.ok(t.includes('Read `workspace_notice` in each reply and follow it.'), 'points to workspace_notice');
});
