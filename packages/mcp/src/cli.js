'use strict';

const pkg = require('../package.json');
const { loadConfig, ConfigError, DEFAULT_URL } = require('./config');
const { redact, keyPrefix } = require('./redact');
const { HttpTransport } = require('./transport');
const { Proxy } = require('./proxy');
const { WorkspaceToken } = require('./workspace-token');

const HELP = `peerfoundry-mcp ${pkg.version}

Stdio to HTTP proxy for the PeerFoundry MCP server.
Your MCP client starts this program. It reads JSON-RPC lines on stdin,
sends them to the server over HTTPS, and writes the replies to stdout.

Usage:
  npx -y @peerfoundry/mcp
  peerfoundry-mcp [--help] [--version]

Environment variables:
  PEERFOUNDRY_API_KEY                 A pf_ key or a pfw_ workspace token. Sent as "Authorization: Bearer <value>". Optional.
                                      When set, the proxy never reads or writes the saved token file.
  PEERFOUNDRY_NO_SAVE                 Set to 1 to turn off the saved workspace token (no read, no write).
  PEERFOUNDRY_TOKEN_FILE              Path of the saved token file. Absolute, or starting with ~/. Default: ~/.peerfoundry/workspace-token
  PEERFOUNDRY_MCP_URL                 Server URL. Default: ${DEFAULT_URL}
  PEERFOUNDRY_TIMEOUT_MS              Request timeout in ms (100 to 600000). Default: 60000
  PEERFOUNDRY_MAX_MESSAGE_BYTES       Largest input line. Default: 4194304
  PEERFOUNDRY_MAX_RESPONSE_BYTES      Largest server reply. Default: 16777216
  PEERFOUNDRY_ALLOWED_HOSTS           Extra allowed host names, comma separated.
  PEERFOUNDRY_ALLOW_INSECURE_LOCALHOST  Set to 1 to allow plain http to localhost. For tests only.
  PEERFOUNDRY_DEBUG                   Set to 1 for debug lines on stderr.

With no key set, the first run_code reply gives a pfw_ workspace token.
The proxy saves it to ~/.peerfoundry/workspace-token (folder mode 700, file mode 600)
and sends it on later calls. To delete it: rm ~/.peerfoundry/workspace-token

Logs go to stderr only. A key or token shows as an 8 character prefix.
More: https://peerfoundry.ai
`;

function makeLogger(stderr, getKey, debug) {
  return (level, message) => {
    if (level === 'debug' && !debug) return;
    stderr.write(`[peerfoundry-mcp] ${level}: ${redact(message, getKey())}\n`);
  };
}

// Returns a promise for the exit code. io lets tests inject streams.
async function main(argv, env, io = {}) {
  const stdin = io.stdin || process.stdin;
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const handleSignals = io.handleSignals !== false;

  if (argv.includes('--help') || argv.includes('-h')) {
    stdout.write(HELP);
    return 0;
  }
  if (argv.includes('--version') || argv.includes('-v')) {
    stdout.write(`${pkg.version}\n`);
    return 0;
  }
  if (argv.length > 0) {
    stderr.write(`[peerfoundry-mcp] error: unknown argument "${redact(argv[0])}". Use --help.\n`);
    return 2;
  }

  let config;
  try {
    config = loadConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) {
      stderr.write(`[peerfoundry-mcp] config error: ${redact(err.message, env.PEERFOUNDRY_API_KEY)}\n`);
      return 2;
    }
    throw err;
  }

  let workspace;
  const currentKey = () => (workspace ? workspace.bearer : config.apiKey);
  const log = makeLogger(stderr, currentKey, config.debug);
  workspace = new WorkspaceToken({ env, log });
  workspace.load();
  const transport = new HttpTransport({
    url: config.url.href,
    getApiKey: currentKey,
    onStatus: (status, payload, body) => workspace.onStatus(status, payload, body),
    timeoutMs: config.timeoutMs,
    maxResponseBytes: config.maxResponseBytes,
    userAgent: `peerfoundry-mcp/${pkg.version}`,
    log,
  });

  let stdoutBroken = false;
  stdout.on('error', () => {
    stdoutBroken = true;
    transport.abortAll();
  });
  const write = (line) => {
    if (!stdoutBroken) stdout.write(line);
  };

  const proxy = new Proxy({ transport, write, log, maxMessageBytes: config.maxMessageBytes, workspace });

  log(
    'info',
    `v${pkg.version} -> ${config.url.origin}${config.url.pathname} key=${keyPrefix(currentKey())} source=${workspace.source} timeout=${config.timeoutMs}ms`
  );
  if (config.apiKey && !config.apiKey.startsWith('pf_') && !config.apiKey.startsWith('pfw_')) {
    log('warn', 'PEERFOUNDRY_API_KEY does not start with "pf_" or "pfw_". Check the value.');
  }

  let signalCode = null;
  let stopInput;
  const inputGuard = new Promise((resolve) => {
    stopInput = resolve;
  });
  const onSignal = (name, code) => () => {
    if (signalCode !== null) return;
    signalCode = code;
    log('info', `received ${name}, shutting down.`);
    transport.abortAll();
    stopInput();
  };
  const handlers = [
    ['SIGINT', onSignal('SIGINT', 130)],
    ['SIGTERM', onSignal('SIGTERM', 143)],
  ];
  if (handleSignals) for (const [n, h] of handlers) process.on(n, h);

  try {
    const done = proxy.run(stdin);
    await Promise.race([done, inputGuard]);
    if (signalCode !== null) await proxy.drain();
  } finally {
    await transport.terminate();
    if (handleSignals) for (const [n, h] of handlers) process.removeListener(n, h);
  }
  return signalCode === null ? 0 : signalCode;
}

module.exports = { main, HELP };
