import assert from 'node:assert/strict';

import { test, vi } from 'vitest';

import { setDiagnosticsEnabled } from '@/shared/debug/diagnosticsPreference';
import type { NormalizedMessage } from '@/shared/types';
import {
  removeOptimisticUserEchoes,
  reportDuplicateUserRows,
} from '@/modules/chat/utils/sessionMessageReconciliation';

const createUserMessage = (
  id: string,
  timestamp: string,
  overrides: Partial<NormalizedMessage> = {},
): NormalizedMessage => ({
  id,
  sessionId: 'session-1',
  timestamp,
  provider: 'claude',
  kind: 'text',
  role: 'user',
  content: '',
  ...overrides,
});

test('replaces an optimistic image-only turn with its persisted Claude copy', () => {
  const local = createUserMessage('local_image', '2026-07-28T20:30:21.000Z', {
    images: [{ path: 'C:/Users/test/.cloudcli/assets/upload.png', name: 'image.png' }],
  });
  const persisted = createUserMessage('claude_image', '2026-07-28T20:30:26.000Z', {
    images: [{ data: 'data:image/png;base64,AAAA' }],
  });

  assert.deepEqual(removeOptimisticUserEchoes([persisted], [local]), []);
});

test('does not collapse an attachment-only turn into a server row without attachments', () => {
  const local = createUserMessage('local_image', '2026-07-28T20:30:21.000Z', {
    images: [{ path: 'C:/Users/test/.cloudcli/assets/upload.png' }],
  });
  const persisted = createUserMessage('claude_empty', '2026-07-28T20:30:22.000Z');

  assert.deepEqual(removeOptimisticUserEchoes([persisted], [local]), [local]);
});

test('matches optimistic attachment turns to persisted turns one-to-one', () => {
  const firstLocal = createUserMessage('local_first', '2026-07-28T20:30:21.000Z', {
    images: [{ path: 'C:/Users/test/.cloudcli/assets/first.png' }],
  });
  const secondLocal = createUserMessage('local_second', '2026-07-28T20:30:25.000Z', {
    images: [{ path: 'C:/Users/test/.cloudcli/assets/second.png' }],
  });
  const firstPersisted = createUserMessage('claude_first', '2026-07-28T20:30:22.000Z', {
    images: [{ data: 'data:image/png;base64,AAAA' }],
  });

  const remainingRealtime = removeOptimisticUserEchoes(
    [firstPersisted],
    [firstLocal, secondLocal],
  );

  assert.deepEqual(remainingRealtime.map((message) => message.id), ['local_second']);
});

test('keeps the existing optimistic text reconciliation behavior', () => {
  const local = createUserMessage('local_text', '2026-07-28T20:30:21.000Z', {
    content: 'hello',
  });
  const persisted = createUserMessage('claude_text', '2026-07-28T20:30:26.000Z', {
    content: 'hello',
  });

  assert.deepEqual(removeOptimisticUserEchoes([persisted], [local]), []);
});

test('a replacement echo survives a kept turn that repeats its text', () => {
  // The exact shape a rewind that branches produces: the turn that survived
  // the cut is re-stamped to the moment of the copy, one second before the
  // replacement was typed, and happens to say the same thing the user just
  // corrected their message to.
  const userRow = (id: string, content: string, timestamp: string) => ({
    id,
    kind: 'text',
    role: 'user',
    provider: 'codex',
    sessionId: 's1',
    content,
    timestamp,
  }) as NormalizedMessage;

  const kept = [userRow('kept', 'continue', '2026-01-01T00:00:21.000Z')];
  const echo = {
    ...userRow('local_1', 'continue', '2026-01-01T00:00:20.000Z'),
    replacesAnchorId: 'turn-b',
    replacesKeptTailId: 'kept',
  } as NormalizedMessage;

  assert.deepEqual(removeOptimisticUserEchoes(kept, [echo]), [echo]);

  // Once the provider has written the replacement, it is a row the cut did not
  // keep, so it retires the echo.
  const persisted = [...kept, userRow('persisted', 'continue', '2026-01-01T00:00:25.000Z')];
  assert.deepEqual(removeOptimisticUserEchoes(persisted, [echo]), []);
});

test('a shifted window still retires the replacement echo', () => {
  // The cut was made against a window of 29 rows, but the refresh that follows
  // loads a different slice: the persisted echo now sits well below that count.
  // An index floor skipped it and the echo stayed at the bottom of the
  // transcript, so the boundary has to be resolved from the kept row's id.
  const userRow = (id: string, content: string, timestamp: string) => ({
    id,
    kind: 'text',
    role: 'user',
    provider: 'claude',
    sessionId: 's1',
    content,
    timestamp,
  }) as NormalizedMessage;

  const echo = {
    ...userRow('local_1', 'ship it', '2026-11-25T02:42:10.179Z'),
    replacesAnchorId: 'turn-b',
    replacesKeptTailId: 'kept-tail',
  } as NormalizedMessage;

  const window = [
    userRow('kept-old', 'ship it', '2026-11-25T02:30:00.000Z'),
    userRow('kept-tail', 'continue', '2026-11-25T02:39:41.681Z'),
    userRow('persisted', 'ship it', '2026-11-25T02:42:10.764Z'),
    userRow('later', 'ok', '2026-11-25T02:43:08.000Z'),
  ];

  assert.deepEqual(removeOptimisticUserEchoes(window, [echo]), []);
});

test('a replacement echo retires when the kept boundary row is not loaded', () => {
  // The refresh landed on a page that starts after the cut, so no surviving
  // row is in the window and every row present is newer than the cut.
  const userRow = (id: string, content: string, timestamp: string) => ({
    id,
    kind: 'text',
    role: 'user',
    provider: 'claude',
    sessionId: 's1',
    content,
    timestamp,
  }) as NormalizedMessage;

  const echo = {
    ...userRow('local_1', 'ship it', '2026-11-25T02:42:10.179Z'),
    replacesAnchorId: 'turn-b',
    replacesKeptTailId: 'kept-tail',
  } as NormalizedMessage;

  const window = [
    userRow('persisted', 'ship it', '2026-11-25T02:42:10.764Z'),
    userRow('later', 'ok', '2026-11-25T02:43:08.000Z'),
  ];

  assert.deepEqual(removeOptimisticUserEchoes(window, [echo]), []);
});

test('a steered echo on the live stream retires once the transcript holds it', () => {
  // Providers echo a steered message under the app's message id, while their
  // transcript gives that row its own id (Pi writes `pi-<entryId>`). Matching by
  // id alone never retires it, so the steered text rendered twice.
  const serverRow = (id: string, content: string, timestamp: string) => ({
    id,
    kind: 'text',
    role: 'user',
    provider: 'pi',
    sessionId: 's1',
    content,
    timestamp,
  }) as NormalizedMessage;

  const echo = serverRow('11111111-2222-3333-4444-555555555555', 'STEER-CHECK-55', '2026-11-25T02:42:10.179Z');
  const window = [
    serverRow('pi-entry-1', 'run the command', '2026-11-25T02:41:50.000Z'),
    serverRow('pi-entry-2', 'STEER-CHECK-55', '2026-11-25T02:42:10.764Z'),
  ];

  assert.deepEqual(removeOptimisticUserEchoes(window, [echo]), []);

  // Before the transcript has written it, the echo stays so the turn is not
  // rendered without the message the agent read.
  assert.deepEqual(removeOptimisticUserEchoes([window[0]], [echo]), [echo]);
});

/** Runs with Settings → Diagnostics on, collecting the duplicate-user-row reports. */
const collectDuplicateUserRowReports = (run: () => void): unknown[] => {
  setDiagnosticsEnabled(true);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    run();
    return warn.mock.calls
      .map(([, entry]) => entry as { event?: string } | undefined)
      .filter((entry) => entry?.event === 'duplicate-user-rows');
  } finally {
    warn.mockRestore();
    setDiagnosticsEnabled(false);
  }
};

test('reports the same words rendered as two user rows moments apart', () => {
  const first = createUserMessage('local_dup_close_a', '2026-11-25T02:42:10.000Z', {
    content: 'ship it',
  });
  const second = createUserMessage('dup_close_a', '2026-11-25T02:42:12.000Z', {
    content: 'ship it  ',
  });

  const reports = collectDuplicateUserRowReports(() => {
    reportDuplicateUserRows([first, second]);
  });

  assert.equal(reports.length, 1);
});

test('does not report the same words re-sent long after the first turn', () => {
  const first = createUserMessage('local_dup_far_b', '2026-11-25T02:00:00.000Z', {
    content: '继续',
  });
  const second = createUserMessage('dup_far_b', '2026-11-25T03:30:00.000Z', {
    content: '继续',
  });

  const reports = collectDuplicateUserRowReports(() => {
    reportDuplicateUserRows([first, second]);
  });

  assert.equal(reports.length, 0);
});

test('stays quiet while Settings → Diagnostics is off', () => {
  setDiagnosticsEnabled(false);
  const first = createUserMessage('local_dup_off_c', '2026-11-25T02:42:10.000Z', {
    content: 'ship it',
  });
  const second = createUserMessage('dup_off_c', '2026-11-25T02:42:11.000Z', {
    content: 'ship it',
  });

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    reportDuplicateUserRows([first, second]);
    assert.equal(warn.mock.calls.length, 0);
  } finally {
    warn.mockRestore();
  }
});
