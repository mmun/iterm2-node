'use strict';

function normalizeSessionId(sessionId) {
  const id = String(sessionId || '');
  const index = id.lastIndexOf(':');
  return index === -1 ? id : id.slice(index + 1);
}

function jsonValue(value) {
  if (typeof value === 'string') {
    try {
      JSON.parse(value);
      return value;
    } catch {
      return JSON.stringify(value);
    }
  }
  return JSON.stringify(value);
}

function jsonString(value) {
  return JSON.stringify(String(value));
}

function parseJsonMaybe(value) {
  if (value === undefined || value === null || value === '') {
    return value;
  }
  if (typeof value !== 'string') {
    return value;
  }
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function unquoteJsonString(value) {
  const parsed = parseJsonMaybe(value);
  return typeof parsed === 'string' ? parsed : value;
}

function expandLineText(line = {}) {
  const text = line.text || '';
  const cells = line.codePointsPerCell || [];

  if (cells.length === 0) {
    return text.replace(/\0/g, ' ');
  }

  const codePoints = Array.from(text);
  let index = 0;
  let out = '';

  for (const cell of cells) {
    const count = Number(cell.numCodePoints ?? 1);
    const repeats = Number(cell.repeats || 1);

    for (let i = 0; i < repeats; i += 1) {
      if (count === 0) {
        out += ' ';
        continue;
      }

      for (let j = 0; j < count && index < codePoints.length; j += 1) {
        const value = codePoints[index];
        out += value === '\0' ? ' ' : value;
        index += 1;
      }
    }
  }

  while (index < codePoints.length) {
    const value = codePoints[index];
    out += value === '\0' ? ' ' : value;
    index += 1;
  }

  return out;
}

function bufferToText(bufferResponse = {}) {
  return (bufferResponse.contents || []).map(expandLineText).join('\n');
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function abortError() {
  const err = new Error('operation aborted');
  err.name = 'AbortError';
  return err;
}

function waitForEvent(emitter, eventName, { signal, timeout } = {}) {
  const deferred = createDeferred();
  let timer;

  const cleanup = () => {
    emitter.off(eventName, onEvent);
    emitter.off('error', onError);
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
    if (timer) {
      clearTimeout(timer);
    }
  };

  const onEvent = (value) => {
    cleanup();
    deferred.resolve(value);
  };

  const onError = (err) => {
    cleanup();
    deferred.reject(err);
  };

  const onAbort = () => {
    cleanup();
    deferred.reject(signal.reason || abortError());
  };

  emitter.on(eventName, onEvent);
  emitter.on('error', onError);

  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  if (timeout != null && timeout >= 0) {
    timer = setTimeout(() => {
      cleanup();
      deferred.reject(new Error(`timed out waiting for ${eventName}`));
    }, timeout);
  }

  return deferred.promise;
}

module.exports = {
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
};
