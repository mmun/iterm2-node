'use strict';

const NOTIFICATION_TYPES = Object.freeze({
  keystroke: 1,
  screen: 2,
  prompt: 3,
  location: 4,
  escape: 5,
  'new-session': 6,
  'terminate-session': 7,
  'layout-change': 8,
  'focus-change': 9,
  'server-rpc': 10,
  'broadcast-change': 11,
  variable: 12,
  'profile-change': 13,
  filter: 14
});

const NOTIFICATION_TYPE_NAMES = Object.freeze(
  Object.fromEntries(Object.entries(NOTIFICATION_TYPES).map(([name, value]) => [value, name]))
);

const SESSION_NOTIFICATION_TYPES = Object.freeze([
  'prompt',
  'keystroke',
  'screen',
  'variable',
  'escape'
]);

const GLOBAL_NOTIFICATION_TYPES = Object.freeze([
  'new-session',
  'terminate-session',
  'layout-change',
  'focus-change',
  'server-rpc',
  'broadcast-change',
  'profile-change'
]);

const SELECTION_MODES = Object.freeze({
  character: 0,
  word: 1,
  line: 2,
  smart: 3,
  box: 4,
  'whole-line': 5,
  wholeLine: 5
});

const VARIABLE_SCOPES = Object.freeze({
  session: 1,
  tab: 2,
  window: 3,
  app: 4
});

module.exports = {
  GLOBAL_NOTIFICATION_TYPES,
  NOTIFICATION_TYPES,
  NOTIFICATION_TYPE_NAMES,
  SELECTION_MODES,
  SESSION_NOTIFICATION_TYPES,
  VARIABLE_SCOPES
};
