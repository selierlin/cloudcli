import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { resetChatDrafts } from '@/shared/chatDrafts';
import type { PermissionMode, Project, ProjectSession } from '@/shared/types';

/**
 * The composer grows with its draft. The live textarea must not be collapsed to
 * `auto` to measure it: that shrinks the composer for one layout pass, the
 * transcript pane behind it grows, and the browser clamps the pane's scrollTop —
 * which the scroll handler reads as the reader scrolling up, dropping the tail
 * while the reader is typing.
 */

const PROJECT: Project = {
  projectId: 'project-1',
  displayName: 'Project One',
  fullPath: '/tmp/project-one',
};

vi.mock('@/shared/api', () => {
  const okJson = (data: unknown) => Promise.resolve({ ok: true, json: async () => data });
  return {
    api: {
      user: {
        drafts: () => okJson({ success: true, drafts: [] }),
        saveDraft: () => okJson({ success: true }),
        deleteDraft: () => okJson({ success: true }),
        preferences: () => okJson({ success: true, preferences: {} }),
        savePreferences: () => okJson({ success: true, preferences: {} }),
      },
      commands: { list: () => okJson({ success: true, commands: [] }) },
      getFiles: () => okJson([]),
      files: { search: () => okJson({ success: true, files: [] }) },
      providers: { skills: () => okJson({ success: true, data: { skills: [] } }) },
    },
  };
});

const renderComposer = () => renderHook(
  ({ session }: { session: ProjectSession | null }) => useChatComposerState({
    selectedProject: PROJECT,
    selectedSession: session,
    currentSessionId: session?.id ?? null,
    provider: 'claude',
    permissionMode: 'default',
    cyclePermissionMode: () => undefined,
    resolvePermissionModeForProvider: () => 'default' as PermissionMode,
    currentProviderModel: 'test-model',
    currentProviderEffort: 'medium',
    isLoading: false,
    canAbortSession: false,
    tokenBudget: null,
    sendMessage: () => undefined,
    scrollToLatest: () => undefined,
    addMessage: () => undefined,
    setPendingPermissionRequests: () => undefined,
  }),
  { initialProps: { session: { id: 'session-a' } as ProjectSession | null } },
);

const originalScrollHeight = Object.getOwnPropertyDescriptor(
  HTMLTextAreaElement.prototype,
  'scrollHeight',
);

beforeEach(() => {
  localStorage.clear();
  resetChatDrafts();
  // jsdom has no layout; script the content height from the value length.
  Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLTextAreaElement) {
      return this.value.length > 50 ? 232 : 64;
    },
  });
});

afterEach(() => {
  if (originalScrollHeight) {
    Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', originalScrollHeight);
  }
});

test('resizes the live textarea without collapsing it to auto', () => {
  const view = renderComposer();
  const textarea = document.createElement('textarea');
  textarea.value = 'a long draft that wraps onto several lines in the composer';
  Object.defineProperty(textarea, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ width: 320 }) as DOMRect,
  });
  const heights: string[] = [];
  const realStyle = textarea.style;
  Object.defineProperty(textarea, 'style', {
    configurable: true,
    get: () => new Proxy(realStyle, {
      set(target, property, value) {
        if (property === 'height') heights.push(String(value));
        (target as unknown as Record<string | symbol, unknown>)[property] = value;
        return true;
      },
    }),
  });
  (view.result.current.textareaRef as { current: HTMLTextAreaElement | null }).current = textarea;

  act(() => {
    view.result.current.handleTextareaInput({
      currentTarget: textarea,
      selectionStart: 0,
    } as never);
  });

  assert.deepEqual(
    heights,
    ['232px'],
    'the live textarea must only be given the measured height, never reset to auto',
  );
  assert.equal(textarea.style.height, '232px');
});

test('does not mirror a hidden textarea at zero width', () => {
  const view = renderComposer();
  const textarea = document.createElement('textarea');
  textarea.value = 'a long draft that wraps onto several lines in the composer';
  // display:none gives both a zero-width box and a zero scrollHeight.
  Object.defineProperty(textarea, 'scrollHeight', { configurable: true, value: 0 });
  (view.result.current.textareaRef as { current: HTMLTextAreaElement | null }).current = textarea;

  act(() => {
    view.result.current.handleTextareaInput({
      currentTarget: textarea,
      selectionStart: 0,
    } as never);
  });

  assert.equal(textarea.style.height, '22px');
});
