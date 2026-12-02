import { describe, expect, it } from 'vitest';

import {
  readRecentTranscriptScrollWrites,
  writeTranscriptScroll,
} from '@/modules/chat/utils/transcriptScrollWrite';

function createContainer() {
  const element = document.createElement('div');
  let scrollTop = 0;
  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = value;
    },
  });
  return element;
}

describe('transcript scroll writes', () => {
  it('writes the target and records it', () => {
    const container = createContainer();

    writeTranscriptScroll(container, { source: 'follow', target: 120 });

    expect(container.scrollTop).toBe(120);
    expect(readRecentTranscriptScrollWrites(container)).toEqual([
      { source: 'follow', target: 120, sequence: expect.any(Number) },
    ]);
  });

  it('keeps the last eight writes in order', () => {
    const container = createContainer();

    for (let target = 0; target < 10; target += 1) {
      writeTranscriptScroll(container, { source: 'initialScroll', target });
    }

    const writes = readRecentTranscriptScrollWrites(container);
    expect(writes.map(write => write.target)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
    expect(
      writes.every((write, index) => index === 0 || write.sequence > writes[index - 1]!.sequence),
    ).toBe(true);
  });

  it('keeps containers apart', () => {
    const first = createContainer();
    const second = createContainer();

    writeTranscriptScroll(first, { source: 'follow', target: 1 });

    expect(readRecentTranscriptScrollWrites(first)).toHaveLength(1);
    expect(readRecentTranscriptScrollWrites(second)).toEqual([]);
  });
});
