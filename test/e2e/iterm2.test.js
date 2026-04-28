'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createClient } = require('../..');

async function eventually(fn, { timeout = 10000, interval = 250 } = {}) {
  const started = Date.now();
  let lastError;

  while (Date.now() - started < timeout) {
    try {
      const value = await fn();
      if (value) {
        return value;
      }
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }

  if (lastError) {
    throw lastError;
  }
  throw new Error(`condition was not met within ${timeout}ms`);
}

function uniqueMarker() {
  return `ITERM2_NODE_E2E_${Date.now()}_${Math.random().toString(16).slice(2)}`;
}

function ok(response, label) {
  if (Array.isArray(response.statuses)) {
    assert.deepEqual(response.statuses, response.statuses.map(() => 'OK'), `${label} should return OK statuses`);
  } else {
    assert.equal(response.status, 'OK', `${label} should return OK`);
  }
  return response;
}

function splitSessionIds(response) {
  if (Array.isArray(response.sessionId)) {
    return response.sessionId;
  }
  if (typeof response.sessionId === 'string') {
    return [response.sessionId];
  }
  return [];
}

async function findSession(client, sessionId) {
  return eventually(async () => {
    const sessions = await client.listSessions({ includeJobInfo: false });
    return sessions.find((session) => session.sessionId === sessionId) || false;
  });
}

async function sessionExists(client, sessionId) {
  const sessions = await client.listSessions({ includeJobInfo: false });
  return sessions.some((session) => session.sessionId === sessionId);
}

async function tabOrder(client, windowId) {
  const raw = await client.listSessionsRaw();
  const window = (raw.windows || []).find((item) => item.windowId === windowId);
  return window ? (window.tabs || []).map((tab) => tab.tabId) : [];
}

test('live iTerm2 orchestration', { timeout: 90000 }, async () => {
  const client = createClient({ timeout: 10000 });
  const knownSessionIds = new Set();
  let windowId;

  try {
    await client.connect();

    const initialSessions = await client.listSessions({ includeJobInfo: false });
    assert.ok(Array.isArray(initialSessions));
    assert.ok(initialSessions.length > 0, 'expected at least one iTerm2 session');
    assert.ok(initialSessions.some((session) => session.sessionId));

    const createdWindow = ok(await client.createWindow(), 'createWindow');
    windowId = createdWindow.windowId;
    const primarySessionId = createdWindow.sessionId;
    knownSessionIds.add(primarySessionId);
    assert.ok(windowId, 'createWindow should return a windowId');
    assert.ok(primarySessionId, 'createWindow should return a sessionId');

    const primary = await findSession(client, primarySessionId);
    const primaryTabId = primary.tabId;
    assert.ok(primaryTabId, 'primary session should have a tabId');

    const variableMarker = uniqueMarker();
    await client.setSessionName(primarySessionId, 'iterm2-node e2e');
    await client.setVariableWithScope('session', primarySessionId, 'user.it2NodeE2E', variableMarker);
    const variableValue = await client.getVariableWithScope('session', primarySessionId, 'user.it2NodeE2E');
    assert.equal(JSON.parse(variableValue), variableMarker);

    const windowTitle = uniqueMarker();
    await client.setWindowTitle(windowId, windowTitle);
    const readWindowTitle = await eventually(async () => {
      const title = await client.getWindowTitle(windowId);
      return title.includes(windowTitle) ? title : false;
    });
    assert.match(readWindowTitle, new RegExp(windowTitle));

    const tabTitle = uniqueMarker();
    await client.setTabTitle(primaryTabId, tabTitle);
    const readTabTitle = await eventually(async () => {
      const title = await client.getTabTitle(primaryTabId);
      return title.includes(tabTitle) ? title : false;
    });
    assert.match(readTabTitle, new RegExp(tabTitle));

    await client.clearWindowTitle(windowId);
    await eventually(async () => {
      const title = await client.getWindowTitle(windowId);
      return !title.includes(windowTitle);
    });

    await client.clearTabTitle(primaryTabId);
    await eventually(async () => {
      const title = await client.getTabTitle(primaryTabId);
      return !title.includes(tabTitle);
    });

    const secondTab = ok(await client.createTab({ windowId }), 'createTab');
    const secondSessionId = secondTab.sessionId;
    knownSessionIds.add(secondSessionId);
    assert.ok(secondSessionId, 'createTab should return a sessionId');

    const second = await findSession(client, secondSessionId);
    const secondTabId = second.tabId;
    assert.notEqual(secondTabId, primaryTabId);

    const throwawayTab = ok(await client.createTab({ windowId }), 'createTab throwaway');
    const throwawaySessionId = throwawayTab.sessionId;
    knownSessionIds.add(throwawaySessionId);
    const throwaway = await findSession(client, throwawaySessionId);

    ok(await client.closeTabs([throwaway.tabId], { force: true }), 'closeTabs');
    await eventually(async () => !(await sessionExists(client, throwawaySessionId)));

    const split = ok(await client.splitPane(primarySessionId, { vertical: true }), 'splitPane');
    const [splitSessionId] = splitSessionIds(split);
    knownSessionIds.add(splitSessionId);
    assert.ok(splitSessionId, 'splitPane should return a new sessionId');

    const splitInfo = await findSession(client, splitSessionId);
    assert.equal(splitInfo.tabId, primaryTabId);
    assert.equal(splitInfo.parentSessionId, primarySessionId);

    await client.moveSession(splitSessionId, secondSessionId, {
      vertical: false,
      before: false
    });

    const movedSplit = await eventually(async () => {
      const sessions = await client.listSessions({ includeJobInfo: false });
      const session = sessions.find((item) => item.sessionId === splitSessionId);
      return session && session.tabId === secondTabId ? session : false;
    });
    assert.equal(movedSplit.tabId, secondTabId);

    ok(await client.reorderTabs({ [windowId]: [secondTabId, primaryTabId] }), 'reorderTabs');
    await eventually(async () => {
      const order = await tabOrder(client, windowId);
      return order[0] === secondTabId && order[1] === primaryTabId ? order : false;
    });
  } finally {
    if (process.env.ITERM2_NODE_E2E_KEEP !== '1') {
      if (windowId) {
        await client.closeWindows([windowId], { force: true }).catch(() => {});
      }
      for (const sessionId of knownSessionIds) {
        if (sessionId) {
          await client.closeSessions([sessionId], { force: true }).catch(() => {});
        }
      }
    }
    await client.close();
  }
});
