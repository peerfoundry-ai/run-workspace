'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { keyPrefix } = require('./redact');

// A workspace token is pfw_ plus 32 lowercase hex characters (16 random bytes).
const TOKEN_RE = /^pfw_[0-9a-f]{32}$/;
const MAX_FILE_BYTES = 512;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
// Server error codes that mean the token is no longer good.
const DEAD_TOKEN_CODES = new Set(['workspace_expired', 'bad_caller_key']);
const DEAD_TOKEN_STATUSES = new Set([401, 410]);
const TOOL = 'run_code';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

function isValidToken(value) {
  return typeof value === 'string' && TOKEN_RE.test(value);
}

function codeOf(err) {
  return err && err.code ? err.code : 'error';
}

// Returns { file } or { problem } when PEERFOUNDRY_TOKEN_FILE is not usable.
// A leading ~/ means the home folder. A relative path is refused.
function resolveTokenFile(env, homedir = os.homedir) {
  const raw = typeof env.PEERFOUNDRY_TOKEN_FILE === 'string' ? env.PEERFOUNDRY_TOKEN_FILE.trim() : '';
  if (raw === '') return { file: path.join(homedir(), '.peerfoundry', 'workspace-token') };
  let p = raw;
  if (p === '~') return { problem: 'PEERFOUNDRY_TOKEN_FILE must name a file, not the home folder' };
  if (p.startsWith('~/') || p.startsWith('~\\')) p = path.join(homedir(), p.slice(2));
  if (!path.isAbsolute(p)) return { problem: 'PEERFOUNDRY_TOKEN_FILE must be an absolute path or start with ~/' };
  return { file: path.normalize(p) };
}

function unsafeDirError(message) {
  return Object.assign(new Error(message), { code: 'EUNSAFEDIR' });
}

// Check the folder: a real folder, owned by this user, not writable by group or others.
function checkDir(dir) {
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw unsafeDirError('the folder is a link or not a folder');
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw unsafeDirError('the folder belongs to another user');
  }
  if (process.platform !== 'win32' && (st.mode & 0o022) !== 0) {
    throw unsafeDirError(`the folder mode is ${(st.mode & 0o777).toString(8)}, so other users can write to it`);
  }
}

// Write the token to a temp file in the same folder, then link it to the target.
// The link fails if the target exists, so the proxy never replaces a file.
// The folder is created with mode 700. The file always has mode 600.
function writeTokenFile(file, token) {
  const dir = path.dirname(file);
  const created = fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  if (created !== undefined) fs.chmodSync(dir, DIR_MODE);
  checkDir(dir);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', FILE_MODE);
    fs.writeFileSync(fd, `${token}\n`);
    fs.fchmodSync(fd, FILE_MODE);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.linkSync(tmp, file);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (_e) {
        // Ignore.
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch (_e) {
      // Ignore. The temp file may not exist.
    }
  }
}

// Read a saved token. Returns { token }, or { problem, code }, or {} when no file exists.
// The file is opened with O_NOFOLLOW and checked with fstat on the open handle.
function readTokenFile(file) {
  let lst;
  try {
    lst = fs.lstatSync(file);
  } catch (err) {
    if (err && err.code === 'ENOENT') return {};
    return { problem: `cannot read (${codeOf(err)})`, code: 'unreadable' };
  }
  if (!lst.isFile()) return { problem: 'it is not a regular file', code: 'not-file' };
  let fd;
  try {
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW);
    } catch (err) {
      if (err && err.code === 'ENOENT') return {};
      if (err && err.code === 'ELOOP') return { problem: 'it is not a regular file', code: 'not-file' };
      return { problem: `cannot read (${codeOf(err)})`, code: 'unreadable' };
    }
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { problem: 'it is not a regular file', code: 'not-file' };
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      return { problem: 'it belongs to another user', code: 'owner' };
    }
    if (process.platform !== 'win32' && (st.mode & 0o777) !== FILE_MODE) {
      const mode = (st.mode & 0o777).toString(8).padStart(3, '0');
      return { problem: `its mode is ${mode}, not 600. Run: chmod 600 <file>`, code: 'mode' };
    }
    if (st.size > MAX_FILE_BYTES) return { problem: 'it has a bad format', code: 'format' };
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = fs.readSync(fd, buf, off, st.size - off, off);
      if (n === 0) break;
      off += n;
    }
    const token = buf.subarray(0, off).toString('utf8').replace(/\r?\n$/, '');
    if (!isValidToken(token)) return { problem: 'it has a bad format', code: 'format' };
    return { token };
  } catch (err) {
    return { problem: `cannot read (${codeOf(err)})`, code: 'unreadable' };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (_e) {
        // Ignore.
      }
    }
  }
}

function parseJsonObject(text) {
  if (typeof text !== 'string' || text.length === 0 || text.charCodeAt(0) !== 123) return undefined;
  try {
    const v = JSON.parse(text);
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? v : undefined;
  } catch (_e) {
    return undefined;
  }
}

// The run_code reply holds the run fields as JSON. They may sit in structuredContent
// or in the text of a content item. Return every top level object found.
function replyBodies(result) {
  const out = [];
  if (!result || typeof result !== 'object') return out;
  const sc = result.structuredContent;
  if (sc !== null && typeof sc === 'object' && !Array.isArray(sc)) out.push(sc);
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (item && item.type === 'text') {
        const obj = parseJsonObject(item.text);
        if (obj) out.push(obj);
      }
    }
  }
  return out;
}

function isRunCodeCall(request) {
  return Boolean(
    request && request.method === 'tools/call' && request.params && request.params.name === TOOL
  );
}

function rpcErrorHasCode(error) {
  if (!error || typeof error !== 'object') return false;
  const d = error.data;
  if (d && typeof d === 'object' && typeof d.error === 'string' && DEAD_TOKEN_CODES.has(d.error)) return true;
  return typeof error.message === 'string' && [...DEAD_TOKEN_CODES].some((c) => error.message.includes(c));
}

// True when a parsed HTTP error body names a dead token code:
// {"error": "workspace_expired"}, or a JSON-RPC error with the code in data.error or the message.
function bodyHasDeadCode(body) {
  if (!body || typeof body !== 'object') return false;
  if (typeof body.error === 'string') return DEAD_TOKEN_CODES.has(body.error);
  return rpcErrorHasCode(body.error);
}

// Keeps the saved workspace token. One object per proxy run.
class WorkspaceToken {
  constructor({ env, log, homedir }) {
    this.log = log;
    const raw = typeof env.PEERFOUNDRY_API_KEY === 'string' ? env.PEERFOUNDRY_API_KEY.trim() : '';
    this.envKey = raw === '' ? undefined : raw;
    this.noSave = env.PEERFOUNDRY_NO_SAVE === '1';
    const r = resolveTokenFile(env, homedir);
    this.file = r.file;
    this.fileProblem = r.problem;
    this.token = undefined;
    // env: a key is set, off: opt-out, file: read from disk, session: captured this run, none: keyless.
    this.source = this.envKey ? 'env' : this.noSave ? 'off' : 'none';
  }

  // The value to send as the Bearer, or undefined for a keyless call.
  get bearer() {
    return this.envKey || this.token;
  }

  // Read the saved file once at start. Only when no key is set and saving is on.
  load() {
    if (this.source !== 'none') return;
    if (!this.file) {
      this.log('warn', `${this.fileProblem}. A new workspace token is kept for this run only.`);
      return;
    }
    const r = readTokenFile(this.file);
    if (r.problem) {
      this.log('warn', `ignored the saved workspace token file ${this.file}: ${r.problem}.`);
      return;
    }
    if (r.token) {
      this.token = r.token;
      this.source = 'file';
      this.log('info', `using the saved workspace token ${keyPrefix(r.token)} from ${this.file}`);
    }
  }

  // Capture only on a keyless run: no env key, no token in use, saving on.
  // A later reply can never swap a token that is in use.
  canCapture() {
    return this.source === 'none';
  }

  // Look at one reply. request is the JSON-RPC request it answers.
  onReply(request, reply) {
    if (!isRunCodeCall(request) || !reply || reply.method !== undefined) return;
    if (reply.result === undefined && reply.error === undefined) return;
    const bodies = replyBodies(reply.result);
    if (this.canCapture()) {
      for (const b of bodies) {
        if (isValidToken(b.workspace_token)) {
          this.capture(b.workspace_token);
          return;
        }
      }
      return;
    }
    if (this.source === 'file' || this.source === 'session') {
      const dead =
        bodies.some((b) => typeof b.error === 'string' && DEAD_TOKEN_CODES.has(b.error)) ||
        rpcErrorHasCode(reply.error);
      if (dead) this.forget('the server says it is expired or unknown');
    }
  }

  // Called for an HTTP error reply. body is the parsed JSON body, or undefined.
  // The proxy drops the token only when the body names workspace_expired or bad_caller_key.
  // A bare 401 or 410 keeps the token and the file.
  // Returns a message for the client when the token was dropped, else undefined.
  onStatus(status, payload, body) {
    if (!DEAD_TOKEN_STATUSES.has(status)) return undefined;
    if (this.source !== 'file' && this.source !== 'session') return undefined;
    const items = Array.isArray(payload) ? payload : [payload];
    // An error on another tool does not prove the workspace token is bad.
    if (items.some((m) => m && m.method === 'tools/call' && !isRunCodeCall(m))) return undefined;
    if (!bodyHasDeadCode(body)) {
      this.log('warn', `upstream sent HTTP ${status} with no expiry code. The saved workspace token is kept.`);
      return undefined;
    }
    this.forget(`upstream sent HTTP ${status}`);
    return `Upstream refused the saved workspace token (HTTP ${status}). The proxy dropped it. Call run_code again with no key to start a new workspace.`;
  }

  capture(token) {
    this.token = token;
    this.source = 'session';
    const memoryOnly = (why) =>
      this.log('warn', `did not save the workspace token ${keyPrefix(token)}: ${why}. It is used for this run only.`);
    if (!this.file) return memoryOnly(this.fileProblem);
    const existing = readTokenFile(this.file);
    if (existing.token === token) return;
    if (existing.problem) return memoryOnly(`${this.file} exists and ${existing.problem}. The proxy does not replace it`);
    if (existing.token) return memoryOnly(`${this.file} holds another token. The proxy does not replace it`);
    try {
      writeTokenFile(this.file, token);
      this.log('info', `workspace token ${keyPrefix(token)} saved to ${this.file} (mode 600). It is sent on later calls.`);
    } catch (err) {
      if (err && err.code === 'EUNSAFEDIR') return memoryOnly(`${err.message} (${path.dirname(this.file)})`);
      if (err && err.code === 'EEXIST') return memoryOnly(`${this.file} appeared during the save. The proxy does not replace it`);
      memoryOnly(`could not write ${this.file} (${codeOf(err)})`);
    }
  }

  // Drop the token. Delete the saved file only when it holds the token this run used.
  forget(reason) {
    const gone = this.token;
    this.token = undefined;
    this.source = 'none';
    let deleted = false;
    try {
      const r = this.file ? readTokenFile(this.file) : {};
      if (r.token === gone) {
        fs.unlinkSync(this.file);
        deleted = true;
      }
    } catch (_e) {
      // Ignore. The log line below tells the user.
    }
    const what = deleted ? `Deleted ${this.file}.` : 'No saved file was deleted.';
    this.log(
      'warn',
      `the workspace token ${keyPrefix(gone)} is no longer valid (${reason}). ${what} Call run_code again with no key to start a new workspace.`
    );
    return deleted;
  }
}

module.exports = {
  WorkspaceToken,
  TOKEN_RE,
  isValidToken,
  resolveTokenFile,
  readTokenFile,
  writeTokenFile,
  replyBodies,
};
