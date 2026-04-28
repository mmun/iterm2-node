'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  ITerm2Client,
  auth,
  proto
} = require('..');
const { extractSessionsFromNode } = require('../src/client');

test('buildHeaders includes auth credentials when present', () => {
  const oldCookie = process.env.ITERM2_COOKIE;
  const oldKey = process.env.ITERM2_KEY;
  process.env.ITERM2_COOKIE = 'cookie';
  process.env.ITERM2_KEY = 'key';

  try {
    const client = new ITerm2Client({ checkAutomation: false });
    assert.deepEqual(client.buildHeaders(), {
      Origin: 'ws://localhost/',
      'x-iterm2-library-version': 'node 1.0',
      'x-iterm2-disable-auth-ui': 'true',
      'x-iterm2-cookie': 'cookie',
      'x-iterm2-key': 'key'
    });
  } finally {
    if (oldCookie === undefined) delete process.env.ITERM2_COOKIE;
    else process.env.ITERM2_COOKIE = oldCookie;
    if (oldKey === undefined) delete process.env.ITERM2_KEY;
    else process.env.ITERM2_KEY = oldKey;
  }
});

test('buildHeaders omits auth credentials when absent', () => {
  const oldCookie = process.env.ITERM2_COOKIE;
  const oldKey = process.env.ITERM2_KEY;
  delete process.env.ITERM2_COOKIE;
  delete process.env.ITERM2_KEY;

  try {
    const client = new ITerm2Client({ checkAutomation: false });
    assert.deepEqual(client.buildHeaders(), {
      Origin: 'ws://localhost/',
      'x-iterm2-library-version': 'node 1.0',
      'x-iterm2-disable-auth-ui': 'true'
    });
  } finally {
    if (oldCookie === undefined) delete process.env.ITERM2_COOKIE;
    else process.env.ITERM2_COOKIE = oldCookie;
    if (oldKey === undefined) delete process.env.ITERM2_KEY;
    else process.env.ITERM2_KEY = oldKey;
  }
});

test('sendRequest encodes requests and resolves matching responses', async () => {
  const client = new ITerm2Client({ checkAutomation: false });
  let sent;

  client.ws = {
    readyState: 1,
    send(data, _options, cb) {
      sent = proto.decodeClientMessage(data);
      cb();
      const response = proto.ServerOriginatedMessage.encode(
        proto.ServerOriginatedMessage.create({
          id: sent.id,
          sendTextResponse: {
            status: 0
          }
        })
      ).finish();
      setImmediate(() => client._handleMessage(response, true));
    }
  };

  const response = await client.sendRequest({
    sendTextRequest: {
      session: 'session-id',
      text: 'hello'
    }
  });

  assert.equal(sent.id, 1);
  assert.equal(sent.sendTextRequest.text, 'hello');
  assert.deepEqual(response.sendTextResponse, { status: 'OK' });
});

test('listSessions flattens window/tab split trees', async () => {
  const client = new ITerm2Client({ checkAutomation: false });
  client.sendRequest = async () => ({
    listSessionsResponse: {
      windows: [
        {
          windowId: 'window-1',
          number: 1,
          tabs: [
            {
              tabId: 'tab-1',
              root: {
                vertical: true,
                links: [
                  {
                    session: {
                      uniqueIdentifier: 'session-1',
                      title: 'First'
                    }
                  },
                  {
                    session: {
                      uniqueIdentifier: 'session-2',
                      title: 'Second'
                    }
                  }
                ]
              }
            }
          ]
        }
      ],
      buriedSessions: [
        {
          uniqueIdentifier: 'buried-1',
          title: 'Buried'
        }
      ]
    }
  });

  const sessions = await client.listSessions();
  assert.equal(sessions.length, 3);
  assert.equal(sessions[0].sessionId, 'session-1');
  assert.equal(sessions[1].parentSessionId, 'session-1');
  assert.equal(sessions[2].sessionName, 'Buried');
});

test('extractSessionsFromNode handles nil and empty nodes', () => {
  assert.deepEqual(extractSessionsFromNode(null, 'window-1', 1, 'tab-1'), []);
  assert.deepEqual(extractSessionsFromNode({}, 'window-1', 1, 'tab-1'), []);
});

test('extractSessionsFromNode handles a direct session', () => {
  const sessions = extractSessionsFromNode(
    {
      links: [
        {
          session: {
            uniqueIdentifier: 'session-123',
            title: 'Test Session'
          }
        }
      ]
    },
    'window-1',
    1,
    'tab-1'
  );

  assert.equal(sessions.length, 1);
  assert.deepEqual(sessions[0], {
    sessionId: 'session-123',
    shortId: 'session-',
    parentSessionId: '',
    splitVertical: undefined,
    windowId: 'window-1',
    windowNumber: 1,
    tabId: 'tab-1',
    sessionName: 'Test Session',
    frame: undefined,
    gridSize: undefined
  });
});

test('extractSessionsFromNode handles nested split nodes', () => {
  const sessions = extractSessionsFromNode(
    {
      links: [
        {
          node: {
            links: [
              {
                session: {
                  uniqueIdentifier: 'nested',
                  title: 'Nested'
                }
              }
            ]
          }
        }
      ]
    },
    'window',
    2,
    'tab'
  );

  assert.deepEqual(sessions.map((session) => session.sessionId), ['nested']);
});

test('extractSessionsFromNode skips nil sessions', () => {
  const sessions = extractSessionsFromNode(
    {
      links: [
        {
          session: null
        }
      ]
    },
    'window',
    2,
    'tab'
  );

  assert.deepEqual(sessions, []);
});

test('sendText chunks large input', async () => {
  const client = new ITerm2Client({ checkAutomation: false });
  const chunks = [];
  client.sendRequest = async (message) => {
    chunks.push(message.sendTextRequest.text);
    return { sendTextResponse: { status: 'OK' } };
  };

  await client.sendText('w0t1p1:session-id', 'x'.repeat(5000));
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].length, 4096);
  assert.equal(chunks[1].length, 904);
});

test('resolveSessionId uses env fallback, full UUID bypass, and prefix matching', async () => {
  const oldSession = process.env.ITERM_SESSION_ID;
  const client = new ITerm2Client({ checkAutomation: false });
  const sessions = [
    { sessionId: '7AA97682-C080-4D65-8C19-FDEF4669AA84' },
    { sessionId: '6B1A9D67-A196-4DA2-A783-B76F13C226F6' }
  ];
  client.listSessions = async () => sessions;

  try {
    process.env.ITERM_SESSION_ID = 'w0t1p0:7AA97682-C080-4D65-8C19-FDEF4669AA84';
    assert.equal(await client.resolveSessionId(), '7AA97682-C080-4D65-8C19-FDEF4669AA84');
    assert.equal(await client.resolveSessionId('6B1A9D67-A196-4DA2-A783-B76F13C226F6'), '6B1A9D67-A196-4DA2-A783-B76F13C226F6');
    assert.equal(await client.resolveSessionId('6b1a'), '6B1A9D67-A196-4DA2-A783-B76F13C226F6');
  } finally {
    if (oldSession === undefined) delete process.env.ITERM_SESSION_ID;
    else process.env.ITERM_SESSION_ID = oldSession;
  }
});

test('resolveSessionId reports short, missing, and ambiguous prefixes', async () => {
  const oldSession = process.env.ITERM_SESSION_ID;
  delete process.env.ITERM_SESSION_ID;
  const client = new ITerm2Client({ checkAutomation: false });
  client.listSessions = async () => [
    { sessionId: '7AA97682-C080-4D65-8C19-FDEF4669AA84' },
    { sessionId: '7AA91234-A196-4DA2-A783-B76F13C226F6' }
  ];

  try {
    await assert.rejects(() => client.resolveSessionId(), /no session ID provided/);
    await assert.rejects(() => client.resolveSessionId('7AA'), /prefix too short/);
    await assert.rejects(() => client.resolveSessionId('FFFF'), /no session found/);
    await assert.rejects(() => client.resolveSessionId('7AA9'), /ambiguous|7AA97682/);
  } finally {
    if (oldSession === undefined) delete process.env.ITERM_SESSION_ID;
    else process.env.ITERM_SESSION_ID = oldSession;
  }
});

test('resolveTabId and resolveWindowId support current-session fallback and prefixes', async () => {
  const oldSession = process.env.ITERM_SESSION_ID;
  const client = new ITerm2Client({ checkAutomation: false });
  client.listSessions = async () => [
    {
      sessionId: 'AAAA0000-C080-4D65-8C19-FDEF4669AA84',
      tabId: 'tab-one',
      windowId: 'window-one'
    },
    {
      sessionId: 'BBBB0000-C080-4D65-8C19-FDEF4669AA84',
      tabId: 'tab-two',
      windowId: 'window-two'
    }
  ];
  client.listWindows = async () => [
    { windowId: 'window-one' },
    { windowId: 'window-two' }
  ];

  try {
    process.env.ITERM_SESSION_ID = 'AAAA0000-C080-4D65-8C19-FDEF4669AA84';
    assert.equal(await client.resolveTabId(), 'tab-one');
    assert.equal(await client.resolveWindowId(), 'window-one');
    assert.equal(await client.resolveTabId('tab-t'), 'tab-two');
    assert.equal(await client.resolveWindowId('window-t'), 'window-two');
    await assert.rejects(() => client.resolveTabId('tab'), /prefix too short/);
    await assert.rejects(() => client.resolveWindowId('win'), /prefix too short/);
  } finally {
    if (oldSession === undefined) delete process.env.ITERM_SESSION_ID;
    else process.env.ITERM_SESSION_ID = oldSession;
  }
});

test('auth helpers parse osascript authentication output', () => {
  assert.deepEqual(auth.parseAuthOutput('cookie key\n'), {
    cookie: 'cookie',
    key: 'key'
  });
});
