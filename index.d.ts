import { EventEmitter } from 'node:events';

export interface ClientOptions {
  url?: string;
  socketPath?: string;
  timeout?: number;
  handshakeTimeout?: number;
  autoRequestAuth?: boolean;
  checkAutomation?: boolean;
  debug?: boolean;
  headers?: Record<string, string>;
  WebSocketImpl?: unknown;
}

export interface RequestOptions {
  timeout?: number;
  signal?: AbortSignal;
  [key: string]: unknown;
}

export interface SessionInfo {
  sessionId: string;
  shortId?: string;
  parentSessionId?: string;
  splitVertical?: boolean;
  windowId?: string;
  windowNumber?: number;
  tabId?: string;
  sessionName?: string;
  frame?: unknown;
  gridSize?: unknown;
  currentCommand?: string;
  exitCode?: number;
  promptState?: string;
  commandCount?: number;
  shellPid?: number;
  jobPid?: number;
  processName?: string;
  workingDirectory?: string;
}

export interface WindowInfo {
  windowId: string;
  windowNumber: number;
  title?: string;
  frame?: unknown;
  fullscreen?: unknown;
  miniaturized?: unknown;
  tabCount: number;
  sessionCount?: number;
}

export type VariableScope = 'session' | 'tab' | 'window' | 'app';

export interface VariableInfo {
  name: string;
  value: string;
  scope: VariableScope;
  id: string;
}

export interface SplitPaneOptions extends RequestOptions {
  vertical?: boolean;
  before?: boolean;
  profileName?: string;
  customProfileProperties?: Record<string, unknown> | Array<{ key: string; jsonValue: string }>;
}

export interface ActivateSessionOptions extends RequestOptions {
  selectSession?: boolean;
  orderWindowFront?: boolean;
  selectTab?: boolean;
  raiseAllWindows?: boolean;
  ignoringOtherApps?: boolean;
}

export interface ListSessionsOptions extends RequestOptions {
  includeBuried?: boolean;
  includeJobInfo?: boolean;
  concurrency?: number;
}

export interface BufferOptions extends RequestOptions {
  lines?: number;
  includeStyles?: boolean;
}

export interface NotificationOptions extends RequestOptions {
  sessionId?: string;
  subscribe?: boolean;
  variable?: {
    name?: string;
    scope?: 'session' | 'tab' | 'window' | 'app';
    identifier?: string;
  };
  promptModes?: number[];
}

export interface ColorPreset {
  name: string;
  settings: Record<string, {
    red: number;
    green: number;
    blue: number;
    alpha: number;
    colorSpace: string;
  }>;
}

export class ITerm2Client extends EventEmitter {
  constructor(options?: ClientOptions);

  url: string;
  socketPath: string;
  timeout: number;
  debug: boolean;

  buildHeaders(): Record<string, string>;
  connect(options?: RequestOptions): Promise<this>;
  close(): Promise<void>;

  sendRequest(payload: Record<string, unknown>, options?: RequestOptions): Promise<Record<string, unknown>>;
  invokeFunction(invocation: string, options?: RequestOptions & {
    sessionId?: string;
    tabId?: string;
    windowId?: string;
  }): Promise<unknown>;

  showAlert(message: string, title?: string, options?: RequestOptions): Promise<unknown>;
  confirmAlert(message: string, title?: string, options?: RequestOptions): Promise<unknown>;
  inputAlert(prompt: string, title?: string, defaultText?: string, secure?: boolean, options?: RequestOptions): Promise<unknown>;
  postNotification(message: string, options?: RequestOptions): Promise<unknown>;
  openFilePanel(title?: string, directory?: string, types?: string[], multiple?: boolean, options?: RequestOptions): Promise<unknown>;
  saveFilePanel(title?: string, directory?: string, filename?: string, types?: string[], options?: RequestOptions): Promise<unknown>;

  listSessionsRaw(options?: RequestOptions): Promise<Record<string, unknown>>;
  listSessions(options?: ListSessionsOptions): Promise<SessionInfo[]>;
  populateJobInfo(sessions: SessionInfo[], options?: ListSessionsOptions): Promise<void>;
  populateSessionJobInfo(session: SessionInfo, options?: ListSessionsOptions): Promise<void>;
  sendText(sessionId: string, text: string, options?: RequestOptions & { suppressBroadcast?: boolean }): Promise<void>;
  splitPane(sessionId: string, options?: SplitPaneOptions): Promise<Record<string, unknown>>;
  closeSessions(sessionIds: string | string[], options?: RequestOptions & { force?: boolean }): Promise<Record<string, unknown>>;
  activateSession(sessionId: string, options?: ActivateSessionOptions): Promise<Record<string, unknown>>;
  restartSession(sessionId: string, options?: RequestOptions & { onlyIfExited?: boolean }): Promise<Record<string, unknown>>;
  getPrompt(sessionId: string, options?: RequestOptions & { uniquePromptId?: string }): Promise<Record<string, unknown>>;
  getPromptById(sessionId: string, uniquePromptId: string, options?: RequestOptions): Promise<Record<string, unknown>>;
  listPrompts(sessionId: string, options?: RequestOptions & { firstUniqueId?: string; lastUniqueId?: string }): Promise<Record<string, unknown>>;
  getSessionProperty(sessionId: string, property: string, options?: RequestOptions): Promise<string>;
  setSessionProperty(sessionId: string, property: string, value: unknown, options?: RequestOptions): Promise<Record<string, unknown>>;
  setSessionProfileProperty(sessionId: string, key: string, value: unknown, options?: RequestOptions): Promise<Record<string, unknown>>;
  getSessionProfileProperty(sessionId: string, key: string, options?: RequestOptions): Promise<unknown>;
  setSessionName(sessionId: string, name: string, options?: RequestOptions): Promise<Record<string, unknown>>;
  setSessionBadge(sessionId: string, badge: string, options?: RequestOptions): Promise<Record<string, unknown>>;
  getSessionBadge(sessionId: string, options?: RequestOptions): Promise<string>;
  clearSessionBadge(sessionId: string, options?: RequestOptions): Promise<Record<string, unknown>>;
  moveSession(sourceSessionId: string, destSessionId: string, options?: RequestOptions & { vertical?: boolean; before?: boolean }): Promise<void>;

  getBufferWithStyles(sessionId: string, options?: BufferOptions): Promise<Record<string, unknown>>;
  getBuffer(sessionId: string, options?: BufferOptions): Promise<Record<string, unknown>>;
  getScreenContents(sessionId: string, options?: RequestOptions): Promise<Record<string, unknown>>;
  getScreenText(sessionId: string, options?: RequestOptions): Promise<string>;
  getBufferText(sessionId: string, options?: BufferOptions): Promise<string>;
  getContents(sessionId: string, firstLine: number, numLines: number, options?: RequestOptions): Promise<Record<string, unknown>>;
  injectData(sessionIds: string | string[], data: Buffer | Uint8Array | string, options?: RequestOptions): Promise<Record<string, unknown>>;
  clearBuffer(sessionId: string, options?: RequestOptions & { scrollback?: boolean; screenOnly?: boolean }): Promise<void>;
  getCursor(sessionId: string, options?: RequestOptions): Promise<Record<string, unknown>>;
  setCursor(sessionId: string, x: number, y: number, options?: RequestOptions): Promise<void>;
  setGridSize(sessionId: string, width: number, height: number, options?: RequestOptions): Promise<Record<string, unknown>>;

  getVariableWithScope(scope: VariableScope, id: string, name: string, options?: RequestOptions): Promise<string>;
  getMultipleVariablesWithScope(scope: VariableScope, id: string, names: string[], options?: RequestOptions): Promise<Record<string, string>>;
  setVariableWithScope(scope: VariableScope, id: string, name: string, value: unknown, options?: RequestOptions): Promise<void>;
  getVariable(sessionId: string, name: string, options?: RequestOptions): Promise<string>;
  setVariable(sessionId: string, name: string, value: unknown, options?: RequestOptions): Promise<void>;
  listVariablesWithScope(scope: VariableScope, id: string, options?: RequestOptions): Promise<string[]>;
  deleteVariableWithScope(scope: VariableScope, id: string, name: string, options?: RequestOptions): Promise<void>;
  getAllVariables(ids?: { sessionId?: string; tabId?: string; windowId?: string }, options?: RequestOptions): Promise<VariableInfo[]>;

  createTab(options?: RequestOptions & {
    profileName?: string;
    windowId?: string;
    tabIndex?: number;
    command?: string;
    customProfileProperties?: Record<string, unknown> | Array<{ key: string; jsonValue: string }>;
  }): Promise<Record<string, unknown>>;
  createWindow(profileName?: string, options?: RequestOptions): Promise<Record<string, unknown>>;
  closeTabs(tabIds: string | string[], options?: RequestOptions & { force?: boolean }): Promise<Record<string, unknown>>;
  activateTab(tabId: string, options?: RequestOptions & { orderWindowFront?: boolean; selectTab?: boolean }): Promise<Record<string, unknown>>;
  reorderTabs(assignments: Record<string, string[]>, options?: RequestOptions): Promise<Record<string, unknown>>;
  setTabTitle(tabId: string, title: string, options?: RequestOptions): Promise<void>;
  getTabTitle(tabId: string, options?: RequestOptions): Promise<string>;
  clearTabTitle(tabId: string, options?: RequestOptions): Promise<void>;
  setTabLayout(tabId: string, rootNode: unknown, options?: RequestOptions): Promise<Record<string, unknown>>;
  setTabColor(tabId: string, red: number, green: number, blue: number, options?: RequestOptions): Promise<void>;
  getTabColor(tabId: string, options?: RequestOptions): Promise<{ red: number; green: number; blue: number; enabled: boolean }>;
  clearTabColor(tabId: string, options?: RequestOptions): Promise<Record<string, unknown>>;

  closeWindows(windowIds: string | string[], options?: RequestOptions & { force?: boolean }): Promise<Record<string, unknown>>;
  activateWindow(windowId: string, options?: RequestOptions & { orderWindowFront?: boolean }): Promise<Record<string, unknown>>;
  getWindowProperty(windowId: string, property: string, options?: RequestOptions): Promise<string>;
  setWindowProperty(windowId: string, property: string, value: unknown, options?: RequestOptions): Promise<Record<string, unknown>>;
  setWindowTitle(windowId: string, title: string, options?: RequestOptions): Promise<void>;
  getWindowTitle(windowId: string, options?: RequestOptions): Promise<string>;
  clearWindowTitle(windowId: string, options?: RequestOptions): Promise<void>;
  listWindows(options?: RequestOptions & { includeProperties?: boolean }): Promise<WindowInfo[]>;

  listProfiles(options?: RequestOptions & { detailed?: boolean }): Promise<string[] | unknown[]>;
  listProfilesDetailed(options?: RequestOptions): Promise<unknown[]>;
  getProfile(profileName: string, options?: RequestOptions): Promise<Record<string, unknown>>;
  getProfileProperty(profileName: string, key: string, options?: RequestOptions): Promise<unknown>;
  setProfileProperty(profileName: string, key: string, value: unknown, options?: RequestOptions): Promise<Record<string, unknown> | void>;
  setProfileProperties(profileName: string, properties: Record<string, unknown>, options?: RequestOptions): Promise<Record<string, unknown> | void>;

  listColorPresets(options?: RequestOptions): Promise<string[]>;
  getColorPreset(name: string, options?: RequestOptions): Promise<ColorPreset>;
  applyColorPreset(presetName: string, profileName: string, options?: RequestOptions): Promise<void>;

  saveArrangement(name: string, windowId?: string, options?: RequestOptions): Promise<Record<string, unknown>>;
  restoreArrangement(name: string, options?: RequestOptions): Promise<Record<string, unknown>>;
  listArrangements(options?: RequestOptions): Promise<Record<string, unknown>>;
  getBroadcastDomains(options?: RequestOptions): Promise<Array<{ sessionIds: string[] }>>;
  setBroadcastDomains(domains: Array<{ sessionIds: string[] } | string[]>, options?: RequestOptions): Promise<Record<string, unknown>>;
  listTmuxConnections(options?: RequestOptions): Promise<Array<{ connectionId: string; owningSessionId: string }>>;
  sendTmuxCommand(connectionId: string, command: string, options?: RequestOptions): Promise<string>;
  setTmuxWindowVisible(connectionId: string, windowId: string, visible: boolean, options?: RequestOptions): Promise<Record<string, unknown>>;
  createTmuxWindow(connectionId: string, affinity?: string, options?: RequestOptions): Promise<string>;

  getSelection(sessionId: string, options?: RequestOptions): Promise<unknown>;
  setSelectionRange(sessionId: string, startX: number, startY: number, endX: number, endY: number, mode?: string, options?: RequestOptions): Promise<Record<string, unknown>>;
  setSelection(sessionId: string, start: string, end: string, options?: RequestOptions): Promise<Record<string, unknown>>;
  clearSelection(sessionId: string, options?: RequestOptions): Promise<Record<string, unknown>>;
  copySelection(options?: RequestOptions): Promise<Record<string, unknown>>;
  pasteFromClipboard(sessionId: string, options?: RequestOptions): Promise<void>;
  findText(sessionId: string, pattern: string, options?: RequestOptions & { lines?: number; caseSensitive?: boolean; wholeWord?: boolean; maxResults?: number }): Promise<Array<Record<string, unknown>>>;

  getFocus(options?: RequestOptions): Promise<{ applicationFocused: boolean; windowId: string; tabId: string; sessionId: string }>;
  getPreference(key: string, options?: RequestOptions): Promise<unknown>;
  setPreference(key: string, value: unknown, options?: RequestOptions): Promise<void>;
  getPreferences(keys: string[], options?: RequestOptions): Promise<Record<string, unknown>>;
  setPreferences(preferences: Record<string, unknown>, options?: RequestOptions): Promise<void>;

  subscribeToNotification(type: string | number, options?: NotificationOptions): Promise<Record<string, unknown>>;
  unsubscribeFromNotification(type: string | number, options?: NotificationOptions): Promise<Record<string, unknown>>;
  readNotification(options?: RequestOptions): Promise<unknown>;
  notifications(options?: RequestOptions): AsyncIterable<unknown>;
  monitorSession(sessionId: string, events?: string[], options?: RequestOptions): Promise<AsyncIterable<unknown>>;
  resolveSessionId(sessionId?: string, options?: RequestOptions): Promise<string>;
  resolveTabId(tabId?: string, options?: RequestOptions): Promise<string>;
  resolveWindowId(windowId?: string, options?: RequestOptions): Promise<string>;
}

export function createClient(options?: ClientOptions): ITerm2Client;

export const auth: {
  authDisabled(): boolean;
  authDisabledPath(): string;
  checkAutomationEnabled(): Promise<boolean>;
  clearAuthentication(env?: NodeJS.ProcessEnv): void;
  defaultSocketPath(): string;
  disableAutomation(): Promise<void>;
  enableAutomation(): Promise<void>;
  hasAuthentication(env?: NodeJS.ProcessEnv): boolean;
  parseAuthOutput(value: string): { cookie?: string; key?: string };
  requestAuthentication(options?: { appName?: string; env?: NodeJS.ProcessEnv }): Promise<{ cookie?: string; key?: string }>;
  socketExists(socketPath?: string): boolean;
};

export const proto: {
  protoPath: string;
  root: unknown;
  ClientOriginatedMessage: unknown;
  ServerOriginatedMessage: unknown;
  encodeClientMessage(payload: Record<string, unknown>): Uint8Array;
  decodeClientMessage(buffer: Uint8Array | Buffer): Record<string, unknown>;
  decodeServerMessage(buffer: Uint8Array | Buffer): Record<string, unknown>;
};

export class ITerm2Error extends Error {}
export class AuthenticationError extends ITerm2Error {}
export class AutomationNotEnabledError extends ITerm2Error {}
export class NotConnectedError extends ITerm2Error {}
export class ProtocolError extends ITerm2Error {}
export class TimeoutError extends ITerm2Error {}
export class UnexpectedResponseError extends ProtocolError {}
