'use strict';

const EventEmitter = require('node:events');
const net = require('node:net');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const WebSocket = require('ws');

const {
  GLOBAL_NOTIFICATION_TYPES,
  NOTIFICATION_TYPES,
  NOTIFICATION_TYPE_NAMES,
  SELECTION_MODES,
  SESSION_NOTIFICATION_TYPES,
  VARIABLE_SCOPES
} = require('./constants');
const {
  AuthenticationError,
  NotConnectedError,
  TimeoutError,
  UnexpectedResponseError
} = require('./errors');
const {
  checkAutomationEnabled,
  defaultSocketPath,
  hasAuthentication,
  requestAuthentication,
  socketExists
} = require('./auth');
const { decodeServerMessage, encodeClientMessage, root } = require('./proto');
const {
  abortError,
  bufferToText,
  createDeferred,
  expandLineText,
  jsonString,
  jsonValue,
  normalizeSessionId,
  parseJsonMaybe,
  unquoteJsonString,
  waitForEvent
} = require('./utils');

const execFileAsync = promisify(execFile);

const DEFAULT_URL = 'ws://localhost:1912';
const DEFAULT_TIMEOUT = 5000;
const CHUNK_SIZE = 4096;

function okStatus(status) {
  return status == null || status === 'OK' || status === 0;
}

function requireStatus(response, label) {
  if (!response) {
    throw new UnexpectedResponseError(`no ${label} response received`);
  }

  if ('status' in response && !okStatus(response.status)) {
    throw new Error(`${label} failed: ${response.status}`);
  }

  if (Array.isArray(response.statuses)) {
    const failed = response.statuses.find((status) => !okStatus(status));
    if (failed) {
      throw new Error(`${label} failed: ${failed}`);
    }
  }

  return response;
}

function ensureArray(value) {
  if (value == null) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

function makeProfileProperties(properties = {}) {
  if (Array.isArray(properties)) {
    return properties;
  }
  return Object.entries(properties).map(([key, value]) => ({
    key,
    jsonValue: jsonValue(value)
  }));
}

function disposeOpeningWebSocket(ws, WebSocketImpl) {
  ws.on('error', () => {});
  if (ws.readyState === WebSocketImpl.CONNECTING) {
    ws.terminate();
    return;
  }
  if (ws.readyState !== WebSocketImpl.CLOSING && ws.readyState !== WebSocketImpl.CLOSED) {
    ws.close();
  }
}

function notificationTypeFromString(type) {
  if (typeof type === 'number') {
    return type;
  }
  const value = NOTIFICATION_TYPES[type];
  if (value == null) {
    throw new Error(`unsupported notification type: ${type}`);
  }
  return value;
}

function notificationTypeToString(type) {
  return NOTIFICATION_TYPE_NAMES[type] || 'unknown';
}

function formatVariableError(status) {
  switch (status) {
    case undefined:
    case null:
    case 'OK':
    case 0:
      return null;
    case 'SESSION_NOT_FOUND':
      return new Error('session not found');
    case 'INVALID_NAME':
      return new Error("invalid variable name (user-defined variables must begin with 'user.')");
    case 'MISSING_SCOPE':
      return new Error('missing scope in request');
    case 'TAB_NOT_FOUND':
      return new Error('tab not found');
    case 'MULTI_GET_DISALLOWED':
      return new Error('multiple variable get requests not allowed');
    case 'WINDOW_NOT_FOUND':
      return new Error('window not found');
    default:
      return new Error(`variable operation failed: ${status}`);
  }
}

function variableScope(scope, id) {
  switch (scope) {
    case 'session':
      return { sessionId: normalizeSessionId(id) };
    case 'tab':
      return { tabId: id };
    case 'window':
      return { windowId: id };
    case 'app':
      return { app: true };
    default:
      throw new Error(`invalid scope: ${scope} (must be session, tab, window, or app)`);
  }
}

function extractSessionsFromNode(node, windowId, windowNumber, tabId, parentSessionId = '') {
  if (!node) {
    return [];
  }

  const links = node.links || [];
  const splitVertical = Object.prototype.hasOwnProperty.call(node, 'vertical')
    ? Boolean(node.vertical)
    : undefined;

  const sessionInfo = (session, parentId = parentSessionId) => {
    if (!session) {
      return null;
    }
    const sessionId = session.uniqueIdentifier || '';
    return {
      sessionId,
      shortId: sessionId.length > 8 ? sessionId.slice(0, 8) : sessionId,
      parentSessionId: parentId || '',
      splitVertical,
      windowId,
      windowNumber,
      tabId,
      sessionName: session.title || '',
      frame: session.frame,
      gridSize: session.gridSize
    };
  };

  if (links.length > 1) {
    const directSessions = [];
    const childSessions = [];

    for (const link of links) {
      if (link.session) {
        const info = sessionInfo(link.session);
        if (info) directSessions.push(info);
      } else if (link.node) {
        childSessions.push(...extractSessionsFromNode(link.node, windowId, windowNumber, tabId, parentSessionId));
      }
    }

    const sessions = [];
    if (directSessions.length > 1) {
      const [parent, ...children] = directSessions;
      sessions.push(parent);
      for (const child of children) {
        child.parentSessionId = parent.sessionId;
        child.splitVertical = splitVertical;
        sessions.push(child);
      }
    } else {
      sessions.push(...directSessions);
    }
    sessions.push(...childSessions);
    return sessions;
  }

  const sessions = [];
  for (const link of links) {
    if (link.session) {
      const info = sessionInfo(link.session);
      if (info) sessions.push(info);
    } else if (link.node) {
      sessions.push(...extractSessionsFromNode(link.node, windowId, windowNumber, tabId, parentSessionId));
    }
  }
  return sessions;
}

class ITerm2Client extends EventEmitter {
  constructor(options = {}) {
    super();
    this.url = options.url || DEFAULT_URL;
    this.socketPath = options.socketPath || defaultSocketPath();
    this.timeout = options.timeout ?? DEFAULT_TIMEOUT;
    this.handshakeTimeout = options.handshakeTimeout ?? 10000;
    this.autoRequestAuth = options.autoRequestAuth !== false;
    this.checkAutomation = options.checkAutomation !== false;
    this.debug = options.debug ?? false;
    this.WebSocketImpl = options.WebSocketImpl || WebSocket;
    this.headers = options.headers || {};
    this.ws = null;
    this.nextRequestId = 0;
    this.pending = new Map();
    this.closed = false;
  }

  buildHeaders() {
    const headers = {
      Origin: 'ws://localhost/',
      'x-iterm2-library-version': 'node 1.0',
      'x-iterm2-disable-auth-ui': 'true',
      ...this.headers
    };

    if (process.env.ITERM2_COOKIE) {
      headers['x-iterm2-cookie'] = process.env.ITERM2_COOKIE;
    }
    if (process.env.ITERM2_KEY) {
      headers['x-iterm2-key'] = process.env.ITERM2_KEY;
    }

    return headers;
  }

  async connect(options = {}) {
    if (this.ws && this.ws.readyState === this.WebSocketImpl.OPEN) {
      return this;
    }

    this.closed = false;

    if (this.checkAutomation) {
      await checkAutomationEnabled();
    }

    if (this.url.startsWith('unix://')) {
      const socketPath = this.url.slice('unix://'.length);
      await this._ensureAuth();
      await this._connectUnixSocket(socketPath, options);
      return this;
    }

    if (this.url === DEFAULT_URL && socketExists(this.socketPath)) {
      await this._ensureAuth();
      try {
        await this._connectUnixSocket(this.socketPath, options);
        return this;
      } catch (err) {
        if (this.debug) {
          this.emit('debug', `Unix socket connection failed: ${err.message}`);
        }
      }
    }

    await this._ensureAuth();
    await this._connectWebSocket(this.url, {}, options);
    return this;
  }

  async _ensureAuth() {
    if (this.autoRequestAuth && !hasAuthentication()) {
      try {
        await requestAuthentication();
      } catch (err) {
        if (this.debug) {
          this.emit('debug', `Authentication request failed: ${err.message}`);
        }
      }
    }
  }

  async _connectUnixSocket(socketPath, options = {}) {
    await this._connectWebSocket(
      'ws://localhost/',
      {
        createConnection: () => net.createConnection(socketPath)
      },
      options
    );
  }

  async _connectWebSocket(url, socketOptions = {}, { signal } = {}) {
    const headers = this.buildHeaders();
    const ws = new this.WebSocketImpl(url, 'api.iterm2.com', {
      headers,
      handshakeTimeout: this.handshakeTimeout,
      perMessageDeflate: false,
      ...socketOptions
    });

    const cleanupOpening = () => {
      ws.off('open', onOpen);
      ws.off('error', onError);
      ws.off('unexpected-response', onUnexpectedResponse);
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    let rejectOpen;
    const opened = new Promise((resolve, reject) => {
      rejectOpen = reject;

      onOpen = () => {
        cleanupOpening();
        resolve();
      };

      onError = (err) => {
        cleanupOpening();
        reject(err);
      };

      onUnexpectedResponse = (_request, response) => {
        cleanupOpening();
        const message = response.statusCode === 401
          ? 'authentication required: set ITERM2_COOKIE and ITERM2_KEY or call requestAuthentication()'
          : `unexpected WebSocket response: HTTP ${response.statusCode}`;
        reject(new AuthenticationError(message));
      };

      onAbort = () => {
        cleanupOpening();
        disposeOpeningWebSocket(ws, this.WebSocketImpl);
        reject(signal.reason || abortError());
      };

      ws.once('open', onOpen);
      ws.once('error', onError);
      ws.once('unexpected-response', onUnexpectedResponse);
      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }
    });

    var onOpen;
    var onError;
    var onUnexpectedResponse;
    var onAbort;

    try {
      await opened;
    } catch (err) {
      disposeOpeningWebSocket(ws, this.WebSocketImpl);
      throw err;
    }

    this.ws = ws;
    ws.on('message', (data, isBinary) => this._handleMessage(data, isBinary));
    ws.on('error', (err) => this.emit('error', err));
    ws.on('close', (code, reason) => this._handleClose(code, reason));

    return ws;
  }

  _handleMessage(data, isBinary) {
    if (!isBinary) {
      return;
    }

    let message;
    try {
      message = decodeServerMessage(Buffer.from(data));
    } catch (err) {
      this.emit('error', err);
      return;
    }

    const id = Number(message.id || 0);
    if (id && this.pending.has(id)) {
      const pending = this.pending.get(id);
      this.pending.delete(id);
      pending.cleanup();
      pending.resolve(message);
      return;
    }

    this.emit('message', message);
    if (message.notification) {
      this.emit('notification', message.notification, message);
    }
  }

  _handleClose(code, reason) {
    this.closed = true;
    const reasonText = reason ? reason.toString() : '';
    const err = new NotConnectedError(`iTerm2 connection closed (${code}${reasonText ? `: ${reasonText}` : ''})`);
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      pending.cleanup();
      pending.reject(err);
    }
    this.emit('close', code, reasonText);
  }

  async close() {
    this.closed = true;
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      pending.cleanup();
      pending.reject(new NotConnectedError('iTerm2 connection closed'));
    }

    if (!this.ws) {
      return;
    }

    const ws = this.ws;
    this.ws = null;
    if (ws.readyState === this.WebSocketImpl.CLOSED) {
      return;
    }

    if (ws.readyState === this.WebSocketImpl.CLOSING) {
      await waitForEvent(ws, 'close', { timeout: 1000 }).catch(() => {});
      return;
    }

    ws.close();
    await waitForEvent(ws, 'close', { timeout: 1000 }).catch(() => {});
  }

  sendRequest(payload, options = {}) {
    if (!this.ws || this.ws.readyState !== this.WebSocketImpl.OPEN) {
      return Promise.reject(new NotConnectedError('not connected to iTerm2 - call connect() first'));
    }

    const id = ++this.nextRequestId;
    const message = { ...payload, id };
    let data;
    try {
      data = encodeClientMessage(message);
    } catch (err) {
      return Promise.reject(err);
    }
    const deferred = createDeferred();
    const timeout = options.timeout ?? this.timeout;
    let timer;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
      }
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
    };

    const reject = (err) => {
      if (this.pending.has(id)) {
        this.pending.delete(id);
      }
      cleanup();
      deferred.reject(err);
    };

    const onAbort = () => reject(options.signal.reason || abortError());

    this.pending.set(id, {
      cleanup,
      reject,
      resolve: deferred.resolve
    });

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return deferred.promise;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (timeout != null && timeout >= 0) {
      timer = setTimeout(() => {
        reject(new TimeoutError(`request ${id} timed out after ${timeout}ms`));
      }, timeout);
    }

    this.ws.send(data, { binary: true }, (err) => {
      if (err) {
        reject(err);
      }
    });

    return deferred.promise;
  }

  async _request(payload, responseField, options = {}) {
    const response = await this.sendRequest(payload, options);
    if (response.error) {
      throw new UnexpectedResponseError(response.error);
    }
    if (!response[responseField]) {
      throw new UnexpectedResponseError(`unexpected response type; expected ${responseField}`);
    }
    return response[responseField];
  }

  async invokeFunction(invocation, options = {}) {
    const { sessionId, tabId, windowId, timeout = -1 } = options;
    const request = { invocation, timeout };

    if (sessionId) {
      request.session = { sessionId: normalizeSessionId(sessionId) };
    } else if (tabId) {
      request.tab = { tabId };
    } else if (windowId) {
      request.window = { windowId };
    } else {
      request.app = {};
    }

    const response = await this._request(
      { invokeFunctionRequest: request },
      'invokeFunctionResponse',
      options
    );

    if (response.error) {
      throw new Error(
        `function invocation error: ${response.error.status || 'UNKNOWN'}: ${response.error.errorReason || ''}`.trim()
      );
    }

    if (response.success) {
      return parseJsonMaybe(response.success.jsonResult);
    }

    throw new UnexpectedResponseError('unexpected invoke function response');
  }

  async showAlert(message, title = 'Alert', options = {}) {
    return this.invokeFunction(`iterm2.alert(${jsonString(title)}, ${jsonString(message)})`, {
      ...options,
      timeout: options.timeout ?? 5
    });
  }

  async confirmAlert(message, title = 'Confirm', options = {}) {
    return this.invokeFunction(`iterm2.confirm(${jsonString(title)}, ${jsonString(message)})`, {
      ...options,
      timeout: options.timeout ?? 5
    });
  }

  async inputAlert(prompt, title = 'Input', defaultText = '', secure = false, options = {}) {
    return this.invokeFunction(
      `iterm2.get_string(${jsonString(title)}, ${jsonString(prompt)}, ${jsonString(defaultText)}, ${secure ? 'true' : 'false'})`,
      {
        ...options,
        timeout: options.timeout ?? 10
      }
    );
  }

  async postNotification(message, options = {}) {
    return this.invokeFunction(`iterm2.notify(${jsonString(message)})`, {
      ...options,
      timeout: options.timeout ?? 5
    });
  }

  async openFilePanel(title = 'Open', directory = '', types = [], multiple = false, options = {}) {
    const typeList = `[${types.map((type) => jsonString(type)).join(',')}]`;
    return this.invokeFunction(
      `iterm2.open_panel(${jsonString(title)}, ${jsonString(directory)}, ${typeList}, ${multiple ? 'true' : 'false'})`,
      {
        ...options,
        timeout: options.timeout ?? 30
      }
    );
  }

  async saveFilePanel(title = 'Save', directory = '', filename = '', types = [], options = {}) {
    const typeList = `[${types.map((type) => jsonString(type)).join(',')}]`;
    return this.invokeFunction(
      `iterm2.save_panel(${jsonString(title)}, ${jsonString(directory)}, ${jsonString(filename)}, ${typeList})`,
      {
        ...options,
        timeout: options.timeout ?? 30
      }
    );
  }

  async listSessionsRaw(options = {}) {
    return this._request({ listSessionsRequest: {} }, 'listSessionsResponse', options);
  }

  async listSessions(options = {}) {
    const includeBuried = options.includeBuried ?? true;
    const includeJobInfo = options.includeJobInfo ?? false;
    const response = await this.listSessionsRaw(options);
    const sessions = [];

    for (const window of response.windows || []) {
      const windowId = window.windowId || '';
      const windowNumber = window.number || 0;
      for (const tab of window.tabs || []) {
        sessions.push(...extractSessionsFromNode(tab.root, windowId, windowNumber, tab.tabId || ''));
      }
    }

    if (includeBuried) {
      for (const buried of response.buriedSessions || []) {
        const sessionId = buried.uniqueIdentifier || '';
        sessions.push({
          sessionId,
          shortId: sessionId.length > 8 ? sessionId.slice(0, 8) : sessionId,
          sessionName: buried.title || ''
        });
      }
    }

    if (includeJobInfo) {
      await this.populateJobInfo(sessions, options);
    }

    return sessions;
  }

  async populateJobInfo(sessions, options = {}) {
    const concurrency = options.concurrency ?? 10;
    let index = 0;

    const worker = async () => {
      while (index < sessions.length) {
        const session = sessions[index];
        index += 1;
        await this.populateSessionJobInfo(session, options).catch(() => {});
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, sessions.length) }, worker));
  }

  async populateSessionJobInfo(session, options = {}) {
    const [prompt, prompts, variables] = await Promise.all([
      this.getPrompt(session.sessionId, options).catch(() => null),
      this.listPrompts(session.sessionId, options).catch(() => null),
      this.getMultipleVariablesWithScope('session', session.sessionId, ['pid', 'jobPid', 'path', 'processTitle'], options).catch(() => ({}))
    ]);

    if (prompt) {
      session.currentCommand = prompt.command || '';
      session.exitCode = prompt.exitStatus || 0;
      session.promptState = prompt.promptState || '';
    }

    if (prompts) {
      session.commandCount = (prompts.uniquePromptId || []).length;
    }

    if (variables.pid) {
      session.shellPid = Number.parseInt(variables.pid, 10) || 0;
    }
    if (variables.jobPid) {
      session.jobPid = Number.parseInt(variables.jobPid, 10) || 0;
    }
    if (variables.path) {
      session.workingDirectory = unquoteJsonString(variables.path);
    }
    if (variables.processTitle) {
      session.processName = unquoteJsonString(variables.processTitle);
    }
  }

  async sendText(sessionId, text, options = {}) {
    const normalized = normalizeSessionId(sessionId);
    const value = String(text);

    for (let index = 0; index < value.length; index += CHUNK_SIZE) {
      const chunk = value.slice(index, index + CHUNK_SIZE);
      const response = await this._request(
        {
          sendTextRequest: {
            session: normalized,
            text: chunk,
            suppressBroadcast: options.suppressBroadcast
          }
        },
        'sendTextResponse',
        options
      );
      requireStatus(response, 'send text');
    }
  }

  async splitPane(sessionId, options = {}) {
    const request = {
      session: normalizeSessionId(sessionId),
      splitDirection: options.vertical ? 0 : 1,
      before: Boolean(options.before)
    };

    if (options.profileName) {
      request.profileName = options.profileName;
    }
    if (options.customProfileProperties) {
      request.customProfileProperties = makeProfileProperties(options.customProfileProperties);
    }

    const response = await this._request({ splitPaneRequest: request }, 'splitPaneResponse', options);
    return requireStatus(response, 'split pane');
  }

  async closeSessions(sessionIds, options = {}) {
    const response = await this._request(
      {
        closeRequest: {
          sessions: { sessionIds: ensureArray(sessionIds).map(normalizeSessionId) },
          force: Boolean(options.force)
        }
      },
      'closeResponse',
      options
    );
    return requireStatus(response, 'close sessions');
  }

  async activateSession(sessionId, options = {}) {
    const response = await this._request(
      {
        activateRequest: {
          sessionId: normalizeSessionId(sessionId),
          orderWindowFront: options.orderWindowFront ?? true,
          selectTab: options.selectTab ?? true,
          selectSession: options.selectSession ?? true,
          activateApp: {
            raiseAllWindows: Boolean(options.raiseAllWindows),
            ignoringOtherApps: options.ignoringOtherApps ?? true
          }
        }
      },
      'activateResponse',
      options
    );
    return requireStatus(response, 'activate session');
  }

  async restartSession(sessionId, options = {}) {
    const response = await this._request(
      {
        restartSessionRequest: {
          sessionId: normalizeSessionId(sessionId),
          onlyIfExited: Boolean(options.onlyIfExited)
        }
      },
      'restartSessionResponse',
      options
    );
    return requireStatus(response, 'restart session');
  }

  async getPrompt(sessionId, options = {}) {
    const request = { session: normalizeSessionId(sessionId) };
    if (options.uniquePromptId) {
      request.uniquePromptId = options.uniquePromptId;
    }
    return this._request({ getPromptRequest: request }, 'getPromptResponse', options);
  }

  async getPromptById(sessionId, uniquePromptId, options = {}) {
    return this.getPrompt(sessionId, { ...options, uniquePromptId });
  }

  async listPrompts(sessionId, options = {}) {
    const request = { session: normalizeSessionId(sessionId) };
    if (options.firstUniqueId) {
      request.firstUniqueId = options.firstUniqueId;
    }
    if (options.lastUniqueId) {
      request.lastUniqueId = options.lastUniqueId;
    }
    return this._request({ listPromptsRequest: request }, 'listPromptsResponse', options);
  }

  async getSessionProperty(sessionId, property, options = {}) {
    const response = await this._request(
      {
        getPropertyRequest: {
          sessionId: normalizeSessionId(sessionId),
          name: property
        }
      },
      'getPropertyResponse',
      options
    );
    requireStatus(response, 'get session property');
    return response.jsonValue || '';
  }

  async setSessionProperty(sessionId, property, value, options = {}) {
    const response = await this._request(
      {
        setPropertyRequest: {
          sessionId: normalizeSessionId(sessionId),
          name: property,
          jsonValue: jsonValue(value)
        }
      },
      'setPropertyResponse',
      options
    );
    return requireStatus(response, 'set session property');
  }

  async setSessionProfileProperty(sessionId, key, value, options = {}) {
    const response = await this._request(
      {
        setProfilePropertyRequest: {
          session: normalizeSessionId(sessionId),
          assignments: [{ key, jsonValue: jsonValue(value) }]
        }
      },
      'setProfilePropertyResponse',
      options
    );
    return requireStatus(response, 'set session profile property');
  }

  async getSessionProfileProperty(sessionId, key, options = {}) {
    const response = await this._request(
      {
        getProfilePropertyRequest: {
          session: normalizeSessionId(sessionId),
          keys: [key]
        }
      },
      'getProfilePropertyResponse',
      options
    );
    requireStatus(response, 'get session profile property');
    const property = (response.properties || [])[0];
    return property ? parseJsonMaybe(property.jsonValue) : '';
  }

  async setSessionName(sessionId, name, options = {}) {
    return this.setSessionProfileProperty(sessionId, 'Name', JSON.stringify(String(name)), options);
  }

  async setSessionBadge(sessionId, badge, options = {}) {
    return this.setSessionProfileProperty(sessionId, 'Badge Text', JSON.stringify(String(badge)), options);
  }

  async getSessionBadge(sessionId, options = {}) {
    const value = await this.getSessionProfileProperty(sessionId, 'Badge Text', options);
    return value == null ? '' : String(value);
  }

  async clearSessionBadge(sessionId, options = {}) {
    return this.setSessionProfileProperty(sessionId, 'Badge Text', '""', options);
  }

  async moveSession(sourceSessionId, destSessionId, options = {}) {
    const vertical = Boolean(options.vertical);
    const before = !Boolean(options.before);
    const invocation = `iterm2.move_session(session: ${jsonString(sourceSessionId)}, destination: ${jsonString(destSessionId)}, vertical: ${vertical ? 'true' : 'false'}, before: ${before ? 'true' : 'false'})`;
    await this.invokeFunction(invocation, { ...options, sessionId: sourceSessionId });
  }

  async getBufferWithStyles(sessionId, options = {}) {
    const lines = Number(options.lines || 0);
    const lineRange = lines > 0
      ? { trailingLines: lines }
      : { screenContentsOnly: true };

    return this._request(
      {
        getBufferRequest: {
          session: normalizeSessionId(sessionId),
          includeStyles: Boolean(options.includeStyles),
          lineRange
        }
      },
      'getBufferResponse',
      options
    );
  }

  async getBuffer(sessionId, options = {}) {
    return this.getBufferWithStyles(sessionId, { ...options, includeStyles: false });
  }

  async getScreenContents(sessionId, options = {}) {
    return this.getBufferWithStyles(sessionId, { ...options, lines: 0 });
  }

  async getScreenText(sessionId, options = {}) {
    return bufferToText(await this.getScreenContents(sessionId, options));
  }

  async getBufferText(sessionId, options = {}) {
    return bufferToText(await this.getBuffer(sessionId, options));
  }

  async getContents(sessionId, firstLine, numLines, options = {}) {
    return this.getBufferWithStyles(sessionId, {
      ...options,
      lines: numLines,
      firstLine
    });
  }

  async injectData(sessionIds, data, options = {}) {
    const response = await this._request(
      {
        injectRequest: {
          sessionId: ensureArray(sessionIds).map(normalizeSessionId),
          data: Buffer.isBuffer(data) ? data : Buffer.from(data)
        }
      },
      'injectResponse',
      options
    );
    return requireStatus(response, 'inject data');
  }

  async clearBuffer(sessionId, options = {}) {
    let sequence;
    if (options.screenOnly) {
      sequence = '\x1b[2J';
    } else if (options.scrollback) {
      sequence = '\x1b[3J';
    } else {
      sequence = '\x1b[2J\x1b[3J';
    }
    return this.sendText(sessionId, sequence, options);
  }

  async getCursor(sessionId, options = {}) {
    const response = await this.getScreenContents(sessionId, options);
    if (!response.cursor) {
      throw new UnexpectedResponseError('cursor information not available');
    }
    return response.cursor;
  }

  async setCursor(sessionId, x, y, options = {}) {
    return this.sendText(sessionId, `\x1b[${Number(y) + 1};${Number(x) + 1}H`, options);
  }

  async setGridSize(sessionId, width, height, options = {}) {
    return this.setSessionProperty(sessionId, 'grid_size', { width, height }, options);
  }

  async getVariableWithScope(scope, id, name, options = {}) {
    const response = await this._request(
      {
        variableRequest: {
          ...variableScope(scope, id),
          get: [name]
        }
      },
      'variableResponse',
      options
    );
    const err = formatVariableError(response.status);
    if (err) throw err;
    if (!response.values || response.values.length === 0) {
      throw new Error('variable not found');
    }
    return response.values[0];
  }

  async getMultipleVariablesWithScope(scope, id, names, options = {}) {
    const response = await this._request(
      {
        variableRequest: {
          ...variableScope(scope, id),
          get: names
        }
      },
      'variableResponse',
      options
    );
    const err = formatVariableError(response.status);
    if (err) throw err;
    const result = {};
    const values = response.values || [];
    names.forEach((name, index) => {
      if (values[index] !== undefined && values[index] !== '') {
        result[name] = values[index];
      }
    });
    return result;
  }

  async setVariableWithScope(scope, id, name, value, options = {}) {
    const response = await this._request(
      {
        variableRequest: {
          ...variableScope(scope, id),
          set: [{ name, value: jsonValue(value) }]
        }
      },
      'variableResponse',
      options
    );
    const err = formatVariableError(response.status);
    if (err) throw err;
  }

  async getVariable(sessionId, name, options = {}) {
    return sessionId
      ? this.getVariableWithScope('session', sessionId, name, options)
      : this.getVariableWithScope('app', '', name, options);
  }

  async setVariable(sessionId, name, value, options = {}) {
    return sessionId
      ? this.setVariableWithScope('session', sessionId, name, value, options)
      : this.setVariableWithScope('app', '', name, value, options);
  }

  async listVariablesWithScope(scope, id, options = {}) {
    const response = await this._request(
      {
        variableRequest: {
          ...variableScope(scope, id),
          get: ['*']
        }
      },
      'variableResponse',
      options
    );
    const err = formatVariableError(response.status);
    if (err) throw err;
    return response.values || [];
  }

  async deleteVariableWithScope(scope, id, name, options = {}) {
    return this.setVariableWithScope(scope, id, name, 'null', options);
  }

  async getAllVariables({ sessionId, tabId, windowId } = {}, options = {}) {
    const scopes = [{ scope: 'app', id: '' }];
    if (sessionId) scopes.push({ scope: 'session', id: sessionId });
    if (tabId) scopes.push({ scope: 'tab', id: tabId });
    if (windowId) scopes.push({ scope: 'window', id: windowId });

    const all = [];
    for (const entry of scopes) {
      const names = await this.listVariablesWithScope(entry.scope, entry.id, options).catch(() => []);
      for (const name of names) {
        const value = await this.getVariableWithScope(entry.scope, entry.id, name, options).catch(() => undefined);
        if (value !== undefined) {
          all.push({ name, value, scope: entry.scope, id: entry.id });
        }
      }
    }
    return all;
  }

  async createTab(options = {}) {
    const request = {};
    if (options.profileName) request.profileName = options.profileName;
    if (options.windowId) request.windowId = options.windowId;
    if (options.tabIndex != null) request.tabIndex = options.tabIndex;
    if (options.command) request.command = options.command;
    if (options.customProfileProperties) {
      request.customProfileProperties = makeProfileProperties(options.customProfileProperties);
    }
    const response = await this._request({ createTabRequest: request }, 'createTabResponse', options);
    return requireStatus(response, 'create tab');
  }

  async createWindow(profileName = '', options = {}) {
    return this.createTab({ ...options, profileName });
  }

  async closeTabs(tabIds, options = {}) {
    const response = await this._request(
      {
        closeRequest: {
          tabs: { tabIds: ensureArray(tabIds) },
          force: Boolean(options.force)
        }
      },
      'closeResponse',
      options
    );
    return requireStatus(response, 'close tabs');
  }

  async activateTab(tabId, options = {}) {
    const response = await this._request(
      {
        activateRequest: {
          tabId,
          orderWindowFront: options.orderWindowFront ?? true,
          selectTab: options.selectTab ?? true
        }
      },
      'activateResponse',
      options
    );
    return requireStatus(response, 'activate tab');
  }

  async reorderTabs(assignments, options = {}) {
    const response = await this._request(
      {
        reorderTabsRequest: {
          assignments: Object.entries(assignments).map(([windowId, tabIds]) => ({ windowId, tabIds }))
        }
      },
      'reorderTabsResponse',
      options
    );
    return requireStatus(response, 'reorder tabs');
  }

  async setTabTitle(tabId, title, options = {}) {
    return this.setVariableWithScope('tab', tabId, 'user.title', JSON.stringify(String(title)), options);
  }

  async getTabTitle(tabId, options = {}) {
    const title = await this.getVariableWithScope('tab', tabId, 'user.title', options);
    const parsed = parseJsonMaybe(title);
    return parsed == null ? '' : String(parsed);
  }

  async clearTabTitle(tabId, options = {}) {
    return this.deleteVariableWithScope('tab', tabId, 'user.title', options);
  }

  async setTabLayout(tabId, rootNode, options = {}) {
    const response = await this._request(
      {
        setTabLayoutRequest: {
          tabId,
          root: rootNode
        }
      },
      'setTabLayoutResponse',
      options
    );
    return requireStatus(response, 'set tab layout');
  }

  async setTabColor(tabId, red, green, blue, options = {}) {
    const sessionId = await this._sessionIdForTab(tabId, options);
    const colorValue = {
      'Red Component': red,
      'Green Component': green,
      'Blue Component': blue,
      'Alpha Component': 1.0,
      'Color Space': 'sRGB'
    };
    await this.setSessionProfileProperty(sessionId, 'Tab Color', JSON.stringify(colorValue), options);
    await this.setSessionProfileProperty(sessionId, 'Use Tab Color', 'true', options);
  }

  async getTabColor(tabId, options = {}) {
    const sessionId = await this._sessionIdForTab(tabId, options);
    const useTabColor = parseJsonMaybe(await this.getSessionProfileProperty(sessionId, 'Use Tab Color', options).catch(() => false));
    if (!useTabColor) {
      return { red: 0, green: 0, blue: 0, enabled: false };
    }
    const color = parseJsonMaybe(await this.getSessionProfileProperty(sessionId, 'Tab Color', options));
    return {
      red: Number(color['Red Component'] || 0),
      green: Number(color['Green Component'] || 0),
      blue: Number(color['Blue Component'] || 0),
      enabled: true
    };
  }

  async clearTabColor(tabId, options = {}) {
    const sessionId = await this._sessionIdForTab(tabId, options);
    return this.setSessionProfileProperty(sessionId, 'Use Tab Color', 'false', options);
  }

  async _sessionIdForTab(tabId, options = {}) {
    const sessions = await this.listSessions({ ...options, includeJobInfo: false });
    const session = sessions.find((item) => item.tabId === tabId);
    if (!session) {
      throw new Error(`no session found for tab ID: ${tabId}`);
    }
    return session.sessionId;
  }

  async closeWindows(windowIds, options = {}) {
    const response = await this._request(
      {
        closeRequest: {
          windows: { windowIds: ensureArray(windowIds) },
          force: Boolean(options.force)
        }
      },
      'closeResponse',
      options
    );
    return requireStatus(response, 'close windows');
  }

  async activateWindow(windowId, options = {}) {
    const response = await this._request(
      {
        activateRequest: {
          windowId,
          orderWindowFront: options.orderWindowFront ?? true
        }
      },
      'activateResponse',
      options
    );
    return requireStatus(response, 'activate window');
  }

  async getWindowProperty(windowId, property, options = {}) {
    const response = await this._request(
      {
        getPropertyRequest: {
          windowId,
          name: property
        }
      },
      'getPropertyResponse',
      options
    );
    requireStatus(response, 'get window property');
    return response.jsonValue || '';
  }

  async setWindowProperty(windowId, property, value, options = {}) {
    const response = await this._request(
      {
        setPropertyRequest: {
          windowId,
          name: property,
          jsonValue: jsonValue(value)
        }
      },
      'setPropertyResponse',
      options
    );
    return requireStatus(response, 'set window property');
  }

  async setWindowTitle(windowId, title, options = {}) {
    return this.setVariableWithScope('window', windowId, 'user.title', JSON.stringify(String(title)), options);
  }

  async getWindowTitle(windowId, options = {}) {
    const userTitle = await this.getVariableWithScope('window', windowId, 'user.title', options).catch(() => '');
    if (userTitle && userTitle !== 'null') {
      const parsed = parseJsonMaybe(userTitle);
      return parsed == null ? '' : String(parsed);
    }

    const title = await this.getVariableWithScope('window', windowId, 'titleOverride', options).catch(() => '');
    if (title && title !== 'null') {
      const parsed = parseJsonMaybe(title);
      return parsed == null ? '' : String(parsed);
    }
    return '';
  }

  async clearWindowTitle(windowId, options = {}) {
    return this.deleteVariableWithScope('window', windowId, 'user.title', options);
  }

  async listWindows(options = {}) {
    const response = await this.listSessionsRaw(options);
    const windows = [];
    for (const window of response.windows || []) {
      const info = {
        windowId: window.windowId || '',
        windowNumber: window.number || 0,
        tabCount: (window.tabs || []).length
      };
      if (!info.windowId) {
        continue;
      }
      info.sessionCount = (window.tabs || []).reduce(
        (count, tab) => count + extractSessionsFromNode(tab.root, info.windowId, info.windowNumber, tab.tabId || '').length,
        0
      );
      if (options.includeProperties) {
        info.title = parseJsonMaybe(await this.getWindowProperty(info.windowId, 'title', options).catch(() => '')) || '';
        info.fullscreen = await this.getWindowProperty(info.windowId, 'fullscreen', options).catch(() => '');
        info.miniaturized = await this.getWindowProperty(info.windowId, 'miniaturized', options).catch(() => '');
        info.frame = await this.getWindowProperty(info.windowId, 'frame', options).catch(() => '');
      }
      windows.push(info);
    }
    return windows;
  }

  async listProfilesDetailed(options = {}) {
    const response = await this._request({ listProfilesRequest: {} }, 'listProfilesResponse', options);
    return response.profiles || [];
  }

  async listProfiles(options = {}) {
    if (options.detailed) {
      return this.listProfilesDetailed(options);
    }
    const response = await this._request(
      {
        listProfilesRequest: {
          properties: ['Name']
        }
      },
      'listProfilesResponse',
      options
    );
    return (response.profiles || []).map((profile) => {
      const property = (profile.properties || []).find((prop) => prop.key === 'Name');
      return unquoteJsonString(property ? property.jsonValue : '');
    });
  }

  async getProfile(profileName, options = {}) {
    const profiles = await this.listProfilesDetailed(options);
    for (const profile of profiles) {
      const properties = {};
      for (const property of profile.properties || []) {
        properties[property.key] = parseJsonMaybe(property.jsonValue);
      }
      if (properties.Name === profileName) {
        return properties;
      }
    }
    throw new Error(`profile not found: ${profileName}`);
  }

  async getProfileProperty(profileName, key, options = {}) {
    const profile = await this.getProfile(profileName, options);
    if (!(key in profile)) {
      throw new Error(`property not found: ${key}`);
    }
    return profile[key];
  }

  async setProfileProperty(profileName, key, value, options = {}) {
    return this.setProfileProperties(profileName, { [key]: value }, options);
  }

  async setProfileProperties(profileName, properties, options = {}) {
    const profile = await this.getProfile(profileName, options);
    if (!profile.Guid) {
      throw new Error(`profile GUID not found for: ${profileName}`);
    }
    const assignments = Object.entries(properties)
      .filter(([key]) => key !== 'Guid')
      .map(([key, value]) => ({ key, jsonValue: jsonValue(value) }));

    if (assignments.length === 0) {
      return;
    }

    const response = await this._request(
      {
        setProfilePropertyRequest: {
          guidList: { guids: [profile.Guid] },
          assignments
        }
      },
      'setProfilePropertyResponse',
      options
    );
    return requireStatus(response, 'set profile properties');
  }

  async listColorPresets(options = {}) {
    const response = await this._request(
      {
        colorPresetRequest: {
          listPresets: {}
        }
      },
      'colorPresetResponse',
      options
    );
    requireStatus(response, 'list color presets');
    return response.listPresets ? response.listPresets.name || [] : [];
  }

  async getColorPreset(name, options = {}) {
    const response = await this._request(
      {
        colorPresetRequest: {
          getPreset: { name }
        }
      },
      'colorPresetResponse',
      options
    );
    requireStatus(response, 'get color preset');
    const settings = {};
    for (const setting of (response.getPreset && response.getPreset.colorSettings) || []) {
      settings[setting.key] = {
        red: setting.red,
        green: setting.green,
        blue: setting.blue,
        alpha: setting.alpha,
        colorSpace: setting.colorSpace
      };
    }
    return { name, settings };
  }

  async applyColorPreset(presetName, profileName, options = {}) {
    const preset = await this.getColorPreset(presetName, options);
    const properties = {};
    for (const [key, setting] of Object.entries(preset.settings)) {
      properties[key] = {
        'Red Component': setting.red,
        'Green Component': setting.green,
        'Blue Component': setting.blue,
        'Alpha Component': setting.alpha,
        'Color Space': setting.colorSpace
      };
    }
    await this.setProfileProperties(profileName, properties, options);
  }

  async saveArrangement(name, windowId = '', options = {}) {
    const request = { name, action: 1 };
    if (windowId) {
      request.windowId = windowId;
    }
    const response = await this._request({ savedArrangementRequest: request }, 'savedArrangementResponse', options);
    return requireStatus(response, 'save arrangement');
  }

  async restoreArrangement(name, options = {}) {
    const response = await this._request(
      {
        savedArrangementRequest: {
          name,
          action: 0
        }
      },
      'savedArrangementResponse',
      options
    );
    return requireStatus(response, 'restore arrangement');
  }

  async listArrangements(options = {}) {
    const response = await this._request(
      {
        savedArrangementRequest: {
          action: 2
        }
      },
      'savedArrangementResponse',
      options
    );
    return requireStatus(response, 'list arrangements');
  }

  async getBroadcastDomains(options = {}) {
    const response = await this._request(
      { getBroadcastDomainsRequest: {} },
      'getBroadcastDomainsResponse',
      options
    );
    return (response.broadcastDomains || []).map((domain) => ({
      sessionIds: domain.sessionIds || []
    }));
  }

  async setBroadcastDomains(domains, options = {}) {
    const response = await this._request(
      {
        setBroadcastDomainsRequest: {
          broadcastDomains: domains.map((domain) => ({
            sessionIds: domain.sessionIds || domain.session_ids || domain
          }))
        }
      },
      'setBroadcastDomainsResponse',
      options
    );
    return requireStatus(response, 'set broadcast domains');
  }

  async listTmuxConnections(options = {}) {
    const response = await this._request(
      {
        tmuxRequest: {
          listConnections: {}
        }
      },
      'tmuxResponse',
      options
    );
    requireStatus(response, 'list tmux connections');
    return ((response.listConnections && response.listConnections.connections) || []).map((connection) => ({
      connectionId: connection.connectionId || '',
      owningSessionId: connection.owningSessionId || ''
    }));
  }

  async sendTmuxCommand(connectionId, command, options = {}) {
    const response = await this._request(
      {
        tmuxRequest: {
          sendCommand: {
            connectionId,
            command
          }
        }
      },
      'tmuxResponse',
      options
    );
    requireStatus(response, 'send tmux command');
    return response.sendCommand ? response.sendCommand.output || '' : '';
  }

  async setTmuxWindowVisible(connectionId, windowId, visible, options = {}) {
    const response = await this._request(
      {
        tmuxRequest: {
          setWindowVisible: {
            connectionId,
            windowId,
            visible: Boolean(visible)
          }
        }
      },
      'tmuxResponse',
      options
    );
    return requireStatus(response, 'set tmux window visible');
  }

  async createTmuxWindow(connectionId, affinity = '', options = {}) {
    const response = await this._request(
      {
        tmuxRequest: {
          createWindow: {
            connectionId,
            affinity
          }
        }
      },
      'tmuxResponse',
      options
    );
    requireStatus(response, 'create tmux window');
    return response.createWindow ? response.createWindow.tabId || '' : '';
  }

  async getSelection(sessionId, options = {}) {
    const response = await this._request(
      {
        selectionRequest: {
          getSelectionRequest: {
            sessionId: normalizeSessionId(sessionId)
          }
        }
      },
      'selectionResponse',
      options
    );
    requireStatus(response, 'get selection');
    return response.getSelectionResponse ? response.getSelectionResponse.selection : null;
  }

  async setSelectionRange(sessionId, startX, startY, endX, endY, mode = 'character', options = {}) {
    const selectionMode = SELECTION_MODES[mode] ?? SELECTION_MODES.character;
    const response = await this._request(
      {
        selectionRequest: {
          setSelectionRequest: {
            sessionId: normalizeSessionId(sessionId),
            selection: {
              subSelections: [
                {
                  windowedCoordRange: {
                    coordRange: {
                      start: { x: startX, y: startY },
                      end: { x: endX, y: endY }
                    }
                  },
                  selectionMode,
                  connected: true
                }
              ]
            }
          }
        }
      },
      'selectionResponse',
      options
    );
    return requireStatus(response, 'set selection');
  }

  async setSelection(sessionId, start, end, options = {}) {
    const [startX, startY] = String(start).split(',').map(Number);
    const [endX, endY] = String(end).split(',').map(Number);
    if ([startX, startY, endX, endY].some(Number.isNaN)) {
      throw new Error("invalid coordinate format, expected 'x,y'");
    }
    return this.setSelectionRange(sessionId, startX, startY, endX, endY, 'character', options);
  }

  async clearSelection(sessionId, options = {}) {
    const response = await this._request(
      {
        selectionRequest: {
          setSelectionRequest: {
            sessionId: normalizeSessionId(sessionId),
            selection: { subSelections: [] }
          }
        }
      },
      'selectionResponse',
      options
    );
    return requireStatus(response, 'clear selection');
  }

  async copySelection(options = {}) {
    const response = await this._request(
      {
        menuItemRequest: {
          identifier: 'Copy'
        }
      },
      'menuItemResponse',
      options
    );
    return requireStatus(response, 'copy selection');
  }

  async pasteFromClipboard(sessionId, options = {}) {
    const { stdout } = await execFileAsync('pbpaste');
    if (!stdout) {
      throw new Error('clipboard is empty');
    }
    return this.sendText(sessionId, stdout, options);
  }

  async findText(sessionId, pattern, options = {}) {
    const response = await this.getBuffer(sessionId, {
      ...options,
      lines: options.lines ?? 1000
    });
    const results = [];
    const maxResults = options.maxResults ?? 100;
    const needle = options.caseSensitive ? pattern : pattern.toLowerCase();

    for (const [lineIndex, line] of (response.contents || []).entries()) {
      if (results.length >= maxResults) break;
      const lineText = expandLineText(line);
      const haystack = options.caseSensitive ? lineText : lineText.toLowerCase();
      let pos = 0;
      while (results.length < maxResults) {
        const index = haystack.indexOf(needle, pos);
        if (index === -1) break;
        if (!options.wholeWord || isWholeWordMatch(haystack, needle, index)) {
          results.push({
            line: lineIndex,
            column: index,
            text: pattern,
            context: contextAround(lineText, index, pattern.length),
            lineText
          });
        }
        pos = index + Math.max(needle.length, 1);
      }
    }

    return results;
  }

  async getFocus(options = {}) {
    const response = await this._request({ focusRequest: {} }, 'focusResponse', options);
    const info = {
      applicationFocused: false,
      windowId: '',
      tabId: '',
      sessionId: ''
    };

    for (const notification of response.notifications || []) {
      if ('applicationActive' in notification) {
        info.applicationFocused = Boolean(notification.applicationActive);
      }
      if (notification.window && notification.window.windowId) {
        info.windowId = notification.window.windowId;
      }
      if (notification.selectedTab) {
        info.tabId = notification.selectedTab;
      }
      if (notification.session) {
        info.sessionId = notification.session;
      }
    }

    return info;
  }

  async getPreference(key, options = {}) {
    const response = await this._request(
      {
        preferencesRequest: {
          requests: [
            {
              getPreferenceRequest: { key }
            }
          ]
        }
      },
      'preferencesResponse',
      options
    );
    const result = (response.results || [])[0];
    if (!result || !result.getPreferenceResult) {
      throw new UnexpectedResponseError('unexpected preference response');
    }
    return parseJsonMaybe(result.getPreferenceResult.jsonValue);
  }

  async setPreference(key, value, options = {}) {
    const response = await this._request(
      {
        preferencesRequest: {
          requests: [
            {
              setPreferenceRequest: {
                key,
                jsonValue: JSON.stringify(value)
              }
            }
          ]
        }
      },
      'preferencesResponse',
      options
    );
    for (const result of response.results || []) {
      if (result.setPreferenceResult && !okStatus(result.setPreferenceResult.status)) {
        throw new Error(`failed to set preference: ${result.setPreferenceResult.status}`);
      }
    }
  }

  async getPreferences(keys, options = {}) {
    const response = await this._request(
      {
        preferencesRequest: {
          requests: keys.map((key) => ({
            getPreferenceRequest: { key }
          }))
        }
      },
      'preferencesResponse',
      options
    );
    const result = {};
    (response.results || []).forEach((entry, index) => {
      const key = keys[index];
      result[key] = parseJsonMaybe(entry.getPreferenceResult && entry.getPreferenceResult.jsonValue);
    });
    return result;
  }

  async setPreferences(preferences, options = {}) {
    const response = await this._request(
      {
        preferencesRequest: {
          requests: Object.entries(preferences).map(([key, value]) => ({
            setPreferenceRequest: {
              key,
              jsonValue: JSON.stringify(value)
            }
          }))
        }
      },
      'preferencesResponse',
      options
    );
    for (const result of response.results || []) {
      if (result.setPreferenceResult && !okStatus(result.setPreferenceResult.status)) {
        throw new Error(`failed to set preference: ${result.setPreferenceResult.status}`);
      }
    }
  }

  async subscribeToNotification(type, options = {}) {
    const request = {
      subscribe: options.subscribe ?? true,
      notificationType: notificationTypeFromString(type)
    };

    if (options.sessionId) {
      request.session = normalizeSessionId(options.sessionId);
    }

    if (type === 'variable' || options.variable) {
      const variable = options.variable || {};
      request.variableMonitorRequest = {
        name: variable.name || '*',
        scope: VARIABLE_SCOPES[variable.scope || 'session'],
        identifier: variable.identifier || normalizeSessionId(options.sessionId || '')
      };
      delete request.session;
    }

    if (options.promptModes) {
      request.promptMonitorRequest = {
        modes: options.promptModes
      };
    }

    const response = await this._request(
      { notificationRequest: request },
      'notificationResponse',
      options
    );
    return requireStatus(response, 'notification subscription');
  }

  async unsubscribeFromNotification(type, options = {}) {
    return this.subscribeToNotification(type, { ...options, subscribe: false });
  }

  async readNotification(options = {}) {
    return waitForEvent(this, 'notification', options);
  }

  async *notifications(options = {}) {
    const queue = [];
    let wake;
    const onNotification = (notification) => {
      queue.push(notification);
      if (wake) {
        wake();
        wake = null;
      }
    };
    this.on('notification', onNotification);

    try {
      while (!options.signal || !options.signal.aborted) {
        if (queue.length === 0) {
          await new Promise((resolve) => {
            wake = resolve;
          });
        }
        while (queue.length) {
          yield queue.shift();
        }
      }
    } finally {
      this.off('notification', onNotification);
    }
  }

  async monitorSession(sessionId, events = ['prompt'], options = {}) {
    for (const event of events.length ? events : ['prompt']) {
      await this.subscribeToNotification(event, { ...options, sessionId });
    }
    return this.notifications(options);
  }

  async resolveSessionId(sessionId = '', options = {}) {
    let id = sessionId || process.env.ITERM_SESSION_ID;
    if (!id) {
      throw new Error('no session ID provided and ITERM_SESSION_ID is not set');
    }
    id = normalizeSessionId(id);
    if (id.length >= 32 && id.includes('-')) {
      return id;
    }
    if (id.length < 4) {
      throw new Error(`session ID prefix too short (minimum 4 characters): ${id}`);
    }
    const sessions = await this.listSessions({ ...options, includeJobInfo: false });
    const matches = sessions
      .map((session) => session.sessionId)
      .filter((candidate) => candidate.toUpperCase().startsWith(id.toUpperCase()));
    if (matches.length === 1) {
      return matches[0];
    }
    if (matches.length === 0) {
      throw new Error(`no session found matching ID or prefix '${id}'`);
    }
    throw new Error(`ambiguous session ID prefix '${id}' matches ${matches.length} sessions: ${matches.map((match) => match.slice(0, 8)).join(', ')}`);
  }

  async resolveTabId(tabId = '', options = {}) {
    if (!tabId) {
      const sessionId = await this.resolveSessionId('', options);
      const sessions = await this.listSessions({ ...options, includeJobInfo: false });
      const session = sessions.find((item) => item.sessionId === sessionId);
      if (!session) {
        throw new Error(`session ${sessionId} not found`);
      }
      return session.tabId;
    }
    return this._resolveIdFromList(tabId, 'tab', async () => {
      const sessions = await this.listSessions({ ...options, includeJobInfo: false });
      return [...new Set(sessions.map((session) => session.tabId).filter(Boolean))];
    });
  }

  async resolveWindowId(windowId = '', options = {}) {
    if (!windowId) {
      const sessionId = await this.resolveSessionId('', options);
      const sessions = await this.listSessions({ ...options, includeJobInfo: false });
      const session = sessions.find((item) => item.sessionId === sessionId);
      if (!session) {
        throw new Error(`session ${sessionId} not found`);
      }
      return session.windowId;
    }
    return this._resolveIdFromList(windowId, 'window', async () => {
      const windows = await this.listWindows(options);
      return windows.map((window) => window.windowId).filter(Boolean);
    });
  }

  async _resolveIdFromList(id, label, loadIds) {
    const ids = await loadIds();
    if (ids.includes(id)) {
      return id;
    }
    if (id.length < 4) {
      throw new Error(`${label} ID prefix too short (minimum 4 characters): ${id}`);
    }
    const matches = ids.filter((candidate) => candidate.toUpperCase().startsWith(id.toUpperCase()));
    if (matches.length === 1) {
      return matches[0];
    }
    if (matches.length === 0) {
      throw new Error(`no ${label} found matching ID or prefix: ${id}`);
    }
    throw new Error(`ambiguous ${label} ID prefix '${id}' matches ${matches.length} ${label}s: ${matches.join(', ')}`);
  }
}

function isWholeWordMatch(text, needle, index) {
  const before = index === 0 ? '' : text[index - 1];
  const after = index + needle.length >= text.length ? '' : text[index + needle.length];
  return !/\w/.test(before) && !/\w/.test(after);
}

function contextAround(text, pos, length) {
  const contextSize = 20;
  const start = Math.max(0, pos - contextSize);
  const end = Math.min(text.length, pos + length + contextSize);
  return `${start > 0 ? '...' : ''}${text.slice(start, end)}${end < text.length ? '...' : ''}`;
}

module.exports = {
  DEFAULT_URL,
  GLOBAL_NOTIFICATION_TYPES,
  ITerm2Client,
  NOTIFICATION_TYPES,
  SESSION_NOTIFICATION_TYPES,
  extractSessionsFromNode,
  notificationTypeFromString,
  notificationTypeToString,
  root
};
