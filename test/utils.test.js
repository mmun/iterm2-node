'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  bufferToText,
  expandLineText,
  jsonValue,
  normalizeSessionId
} = require('../src/utils');
const proto = require('../src/proto');

test('normalizeSessionId strips the iTerm2 session prefix', () => {
  assert.equal(normalizeSessionId('w0t1p12:12345678-ABCD'), '12345678-ABCD');
  assert.equal(normalizeSessionId('12345678-ABCD'), '12345678-ABCD');
});

test('expandLineText preserves uninitialized cells as spaces', () => {
  assert.equal(expandLineText({ text: 'ab\0d' }), 'ab d');
  assert.equal(
    expandLineText({
      text: 'abc',
      codePointsPerCell: [
        { numCodePoints: 1, repeats: 1 },
        { numCodePoints: 0, repeats: 2 },
        { numCodePoints: 1, repeats: 2 }
      ]
    }),
    'a  bc'
  );
});

test('bufferToText joins decoded line contents', () => {
  assert.equal(
    bufferToText({
      contents: [{ text: 'one' }, { text: 'two' }]
    }),
    'one\ntwo'
  );
});

test('jsonValue preserves JSON strings and encodes plain strings', () => {
  assert.equal(jsonValue('plain'), '"plain"');
  assert.equal(jsonValue('"already-json"'), '"already-json"');
  assert.equal(jsonValue('true'), 'true');
  assert.equal(jsonValue({ ok: true }), '{"ok":true}');
});

test('protobuf wrappers encode and decode iTerm2 messages', () => {
  const payload = proto.encodeClientMessage({
    id: 7,
    sendTextRequest: {
      session: 'session-id',
      text: 'echo hello'
    }
  });
  const decoded = proto.decodeClientMessage(payload);
  assert.equal(decoded.id, 7);
  assert.deepEqual(decoded.sendTextRequest, {
    session: 'session-id',
    text: 'echo hello'
  });
});
