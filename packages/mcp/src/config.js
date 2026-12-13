'use strict';

const DEFAULT_URL = 'https://run.peerfoundry.ai/mcp';
const DEFAULT_TIMEOUT_MS = 60000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 600000;
const DEFAULT_MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

class ConfigError extends Error {}

function isLoopback(hostname) {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

function isPeerFoundryHost(hostname) {
  const h = hostname.toLowerCase();
  return h === 'peerfoundry.ai' || h.endsWith('.peerfoundry.ai');
}

function parseIntEnv(name, raw, fallback, min, max) {
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw new ConfigError(`${name} must be a whole number.`);
  const n = Number(raw);
  if (n < min || n > max) throw new ConfigError(`${name} must be between ${min} and ${max}.`);
  return n;
}

function parseList(raw) {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

// Check the target URL. Returns a URL object or throws ConfigError.
function validateUrl(rawUrl, opts = {}) {
  const allowInsecureLocalhost = Boolean(opts.allowInsecureLocalhost);
  const extraHosts = opts.extraHosts || [];
  let url;
  try {
    url = new URL(rawUrl);
  } catch (_e) {
    throw new ConfigError('PEERFOUNDRY_MCP_URL is not a valid URL.');
  }
  if (url.username || url.password) {
    throw new ConfigError('PEERFOUNDRY_MCP_URL must not hold a user name or password.');
  }
  const loopback = isLoopback(url.hostname);
  if (url.protocol === 'http:') {
    if (!(loopback && allowInsecureLocalhost)) {
      throw new ConfigError(
        'PEERFOUNDRY_MCP_URL must use https. Plain http works only for localhost when PEERFOUNDRY_ALLOW_INSECURE_LOCALHOST=1.'
      );
    }
  } else if (url.protocol !== 'https:') {
    throw new ConfigError('PEERFOUNDRY_MCP_URL must use https.');
  }
  const hostAllowed =
    isPeerFoundryHost(url.hostname) || loopback || extraHosts.includes(url.hostname.toLowerCase());
  if (!hostAllowed) {
    throw new ConfigError(
      `Host "${url.hostname}" is not allowed. Use peerfoundry.ai, a subdomain, localhost, or add the host to PEERFOUNDRY_ALLOWED_HOSTS.`
    );
  }
  return url;
}

function loadConfig(env) {
  const allowInsecureLocalhost = env.PEERFOUNDRY_ALLOW_INSECURE_LOCALHOST === '1';
  const url = validateUrl(env.PEERFOUNDRY_MCP_URL || DEFAULT_URL, {
    allowInsecureLocalhost,
    extraHosts: parseList(env.PEERFOUNDRY_ALLOWED_HOSTS),
  });
  let apiKey = env.PEERFOUNDRY_API_KEY;
  if (apiKey !== undefined) {
    apiKey = apiKey.trim();
    if (apiKey === '') apiKey = undefined;
  }
  if (apiKey !== undefined && !/^[\x21-\x7e]+$/.test(apiKey)) {
    throw new ConfigError('PEERFOUNDRY_API_KEY holds spaces or control characters.');
  }
  return {
    url,
    apiKey,
    timeoutMs: parseIntEnv(
      'PEERFOUNDRY_TIMEOUT_MS',
      env.PEERFOUNDRY_TIMEOUT_MS,
      DEFAULT_TIMEOUT_MS,
      MIN_TIMEOUT_MS,
      MAX_TIMEOUT_MS
    ),
    maxMessageBytes: parseIntEnv(
      'PEERFOUNDRY_MAX_MESSAGE_BYTES',
      env.PEERFOUNDRY_MAX_MESSAGE_BYTES,
      DEFAULT_MAX_MESSAGE_BYTES,
      1024,
      64 * 1024 * 1024
    ),
    maxResponseBytes: parseIntEnv(
      'PEERFOUNDRY_MAX_RESPONSE_BYTES',
      env.PEERFOUNDRY_MAX_RESPONSE_BYTES,
      DEFAULT_MAX_RESPONSE_BYTES,
      1024,
      256 * 1024 * 1024
    ),
    debug: env.PEERFOUNDRY_DEBUG === '1',
  };
}

module.exports = {
  ConfigError,
  DEFAULT_URL,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_MESSAGE_BYTES,
  DEFAULT_MAX_RESPONSE_BYTES,
  validateUrl,
  loadConfig,
};
