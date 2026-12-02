import { describe, expect, it } from 'vitest';

import { alignWindowStartToTurn, tailWindowStart } from '@/modules/chat/utils/transcriptWindow';
import type { ChatMessage } from '@/shared/types';

const user = (content: string): ChatMessage => ({ type: 'user', content, timestamp: '2026-01-01' });
const assistant = (content: string): ChatMessage => ({ type: 'assistant', content, timestamp: '2026-01-01' });
const tool = (): ChatMessage => ({ type: 'assistant', content: '', isToolUse: true, timestamp: '2026-01-01' });

describe('transcript window alignment', () => {
  it('starts a tail window at whichever row the count reaches', () => {
    expect(tailWindowStart(300, 100)).toBe(200);
    expect(tailWindowStart(40, 100)).toBe(0);
  });

  it('leaves a window that already begins a turn alone', () => {
    const messages = [user('a'), assistant('a1'), user('b'), assistant('b1')];

    expect(alignWindowStartToTurn(messages, 2)).toBe(2);
  });

  it('walks back over an assistant and tool run to the turn that owns it', () => {
    const messages = [
      user('a'),
      assistant('a1'),
      user('b'),
      tool(),
      assistant('b2'),
      tool(),
    ];

    expect(alignWindowStartToTurn(messages, 4)).toBe(2);
  });

  it('does not walk past a turn that starts beyond the limit', () => {
    const messages = [
      user('a'),
      ...Array.from({ length: 10 }, () => tool()),
    ];

    expect(alignWindowStartToTurn(messages, 10, 5)).toBe(10);
    expect(alignWindowStartToTurn(messages, 10, 20)).toBe(0);
  });

  it('does not treat a local command echo as a turn start', () => {
    const command: ChatMessage = { ...user('/deploy'), isLocalCommand: true };
    const messages = [user('a'), command, tool()];

    expect(alignWindowStartToTurn(messages, 2)).toBe(0);
  });

  it('keeps the window at the session start', () => {
    expect(alignWindowStartToTurn([], 0)).toBe(0);
    expect(alignWindowStartToTurn([tool()], 0)).toBe(0);
  });
});
