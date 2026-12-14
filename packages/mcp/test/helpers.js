'use strict';

const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');

// Test folders live under PEERFOUNDRY_TEST_DIR, or ~/.scratch/packager. Never in the system temp folder.
// Each folder has mode 700. All folders are removed when the test process exits.
const scratchDirs = [];
function scratchDir() {
  const baseDir = process.env.PEERFOUNDRY_TEST_DIR || path.join(os.homedir(), '.scratch', 'packager');
  fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(baseDir, 'pf-test-'));
  fs.chmodSync(dir, 0o700);
  scratchDirs.push(dir);
  return dir;
}
function cleanScratch() {
  for (const d of scratchDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
}
process.on('exit', cleanScratch);

const BIN = path.join(__dirname, '..', 'bin', 'peerfoundry-mcp.js');

// Start a mock HTTP server. handler(req, body, res, record) runs for each request.
function startMock(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let json;
      try {
        json = raw ? JSON.parse(raw) : undefined;
      } catch (_e) {
        json = undefined;
      }
      const record = { method: req.method, url: req.url, headers: req.headers, raw, json };
      requests.push(record);
      handler(req, record, res, requests);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/mcp`,
        port,
        requests,
        close: () => {
          server.closeAllConnections?.();
          return new Promise((r) => server.close(r));
        },
      });
    });
  });
}

function sendJson(res, obj, status = 200, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(obj));
}

// Start the CLI and return a handle for step by step tests.
function startCli({ args = [], env = {}, timeoutMs = 15000 } = {}) {
  const child = spawn(process.execPath, [BIN, ...args], {
    // HOME points to a fresh scratch folder, so a test never touches the real saved token.
    env: { PATH: process.env.PATH, HOME: scratchDir(), ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  const waiters = [];
  const lineCount = () => stdout.split('\n').filter(Boolean).length;
  child.stdout.on('data', (d) => {
    stdout += d;
    for (const w of [...waiters]) if (lineCount() >= w.n) w.resolve();
  });
  child.stderr.on('data', (d) => (stderr += d));
  const done = new Promise((resolve, reject) => {
    const guard = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI did not exit in ${timeoutMs} ms. stdout=${stdout} stderr=${stderr}`));
    }, timeoutMs);
    child.on('close', (code, sig) => {
      clearTimeout(guard);
      const outLines = stdout.split('\n').filter(Boolean);
      resolve({ code, sig, stdout, stderr, outLines, get messages() {
          return outLines.map((l) => JSON.parse(l));
        },
      });
    });
  });
  return {
    child,
    done,
    send(l) {
      child.stdin.write(typeof l === 'string' ? `${l}\n` : `${JSON.stringify(l)}\n`);
    },
    waitForLines(n) {
      return new Promise((resolve) => {
        if (lineCount() >= n) return resolve();
        waiters.push({ n, resolve });
      });
    },
    end() {
      child.stdin.end();
    },
  };
}

// Run the CLI. lines are written to stdin. Returns stdout, stderr and exit code.
function runCli({ lines = [], endInput = true, killAfterMs, signal, ...rest } = {}) {
  const cli = startCli(rest);
  for (const l of lines) cli.send(l);
  if (endInput) cli.end();
  if (killAfterMs !== undefined) setTimeout(() => cli.child.kill(signal || 'SIGTERM'), killAfterMs);
  return cli.done;
}

const baseEnv = (mock, extra = {}) => ({
  PEERFOUNDRY_MCP_URL: mock.url,
  PEERFOUNDRY_ALLOW_INSECURE_LOCALHOST: '1',
  PEERFOUNDRY_TIMEOUT_MS: '5000',
  ...extra,
});

module.exports = { startMock, sendJson, startCli, runCli, baseEnv, BIN, scratchDir, cleanScratch };
