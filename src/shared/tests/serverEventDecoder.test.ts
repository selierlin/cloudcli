import assert from 'node:assert/strict';

import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import {
  decodeServerEvent,
  getUnknownServerEventCounts,
  resetServerEventDecoderForTests,
} from '@/shared/serverEventDecoder';

/**
 * The decoder is the only thing between the socket and the transcript. These
 * cases pin the three outcomes that matter: a contract kind passes, a legacy
 * `type` frame passes, and anything else is dropped rather than dispatched.
 */

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  resetServerEventDecoderForTests();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  warn.mockRestore();
  resetServerEventDecoderForTests();
});

describe('decodeServerEvent', () => {
  test('passes every provider message kind', () => {
    for (const kind of ['text', 'tool_use', 'stream_delta', 'task_status']) {
      const frame = { kind, sessionId: 's1', text: 'hi' };
      assert.equal(decodeServerEvent(frame), frame);
    }
  });

  test('passes gateway kinds, including the two added late', () => {
    for (const kind of ['chat_subscribed', 'session_deleted', 'chat_steer_accepted', 'protocol_error']) {
      const frame = { kind, sessionId: 's1' };
      assert.equal(decodeServerEvent(frame), frame);
    }
  });

  test('passes the client-injected reconnect event', () => {
    const frame = { kind: 'websocket_reconnected', timestamp: 1 };
    assert.equal(decodeServerEvent(frame), frame);
  });

  test('passes legacy frames that carry no kind', () => {
    const frame = { type: 'taskmaster-project-updated', projectId: 'p1' };
    assert.equal(decodeServerEvent(frame), frame);
    assert.equal(warn.mock.calls.length, 0);
  });

  test('drops an unknown kind and counts it', () => {
    assert.equal(decodeServerEvent({ kind: 'future_kind', sessionId: 's1' }), null);
    assert.deepEqual(getUnknownServerEventCounts(), [{ kind: 'future_kind', count: 1 }]);
  });

  test('warns once per kind but keeps counting repeats', () => {
    decodeServerEvent({ kind: 'future_kind' });
    decodeServerEvent({ kind: 'future_kind' });
    decodeServerEvent({ kind: 'other_future' });

    assert.equal(warn.mock.calls.length, 2);
    assert.deepEqual(getUnknownServerEventCounts(), [
      { kind: 'future_kind', count: 2 },
      { kind: 'other_future', count: 1 },
    ]);
  });

  test('drops a non-string kind without calling it a kind', () => {
    assert.equal(decodeServerEvent({ kind: 42 }), null);
    assert.deepEqual(getUnknownServerEventCounts(), [{ kind: '42', count: 1 }]);
  });

  test('drops payloads that are not objects', () => {
    for (const payload of [null, undefined, 'text frame', 7, [1, 2]]) {
      assert.equal(decodeServerEvent(payload), null);
    }
    assert.deepEqual(getUnknownServerEventCounts(), []);
  });
});
