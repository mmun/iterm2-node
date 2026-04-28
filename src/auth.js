'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const { AutomationNotEnabledError } = require('./errors');

const execFileAsync = promisify(execFile);

const AUTH_DISABLED_MAGIC = '61DF88DC-3423-4823-B725-22570E01C027';

function defaultSocketPath() {
  return path.join(os.homedir(), 'Library', 'Application Support', 'iTerm2', 'private', 'socket');
}

function authDisabledPath() {
  return path.join(os.homedir(), 'Library', 'Application Support', 'iTerm2', 'disable-automation-auth');
}

function hasAuthentication(env = process.env) {
  return Boolean(env.ITERM2_COOKIE);
}

function clearAuthentication(env = process.env) {
  delete env.ITERM2_COOKIE;
  delete env.ITERM2_KEY;
}

function authDisabled() {
  const filename = authDisabledPath();
  let stat;

  try {
    stat = fs.statSync(filename);
  } catch {
    return false;
  }

  if (stat.uid !== 0) {
    return false;
  }

  const expected = `${Buffer.from(filename).toString('hex')} ${AUTH_DISABLED_MAGIC}`;
  if (stat.size !== Buffer.byteLength(expected)) {
    return false;
  }

  try {
    return fs.readFileSync(filename, 'utf8') === expected;
  } catch {
    return false;
  }
}

async function checkAutomationEnabled({ env = process.env } = {}) {
  if (authDisabled() || hasAuthentication(env)) {
    return true;
  }

  if (process.platform !== 'darwin') {
    throw new AutomationNotEnabledError('iTerm2 API automation is only available on macOS.');
  }

  try {
    const { stdout } = await execFileAsync('defaults', [
      'read',
      'com.googlecode.iterm2',
      'EnableAPIServer'
    ]);
    if (stdout.trim() === '1') {
      return true;
    }
  } catch {
    // Fall through to the actionable error below.
  }

  throw new AutomationNotEnabledError(
    [
      'iTerm2 API automation is not enabled.',
      '',
      'Enable it in iTerm2 Settings > General > Magic > Enable Python API,',
      'or call enableAutomation() from this package.'
    ].join('\n')
  );
}

async function enableAutomation() {
  await execFileAsync('defaults', ['write', 'com.googlecode.iterm2', 'EnableAPIServer', '-bool', 'true']);
}

async function disableAutomation() {
  await execFileAsync('defaults', ['write', 'com.googlecode.iterm2', 'EnableAPIServer', '-bool', 'false']);
}

function parseAuthOutput(value) {
  const result = String(value || '').trim();
  if (!result) {
    return {};
  }

  const parts = result.split(/\s+/, 2);
  return {
    cookie: parts[0],
    key: parts[1]
  };
}

async function requestAuthentication({ appName = 'iterm2-node', env = process.env } = {}) {
  if (authDisabled() || hasAuthentication(env)) {
    return {
      cookie: env.ITERM2_COOKIE,
      key: env.ITERM2_KEY
    };
  }

  const script = `tell application "iTerm2" to request cookie and key for app named "${appName.replace(/"/g, '\\"')}"`;

  let output = '';
  try {
    const result = await execFileAsync('osascript', ['-e', script]);
    output = result.stdout;
  } catch (err) {
    const stderr = String(err.stderr || '');
    const match = stderr.match(/"([^"]+)"/);
    if (!match) {
      throw err;
    }
    output = match[1];
  }

  const auth = parseAuthOutput(output);
  if (!auth.cookie) {
    throw new Error('no authentication received from iTerm2');
  }

  env.ITERM2_COOKIE = auth.cookie;
  if (auth.key) {
    env.ITERM2_KEY = auth.key;
  }

  return auth;
}

function socketExists(socketPath = defaultSocketPath()) {
  try {
    return fs.statSync(socketPath).isSocket();
  } catch {
    return false;
  }
}

module.exports = {
  authDisabled,
  authDisabledPath,
  checkAutomationEnabled,
  clearAuthentication,
  defaultSocketPath,
  disableAutomation,
  enableAutomation,
  hasAuthentication,
  parseAuthOutput,
  requestAuthentication,
  socketExists
};
