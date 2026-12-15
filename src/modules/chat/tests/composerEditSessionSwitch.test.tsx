import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { readDraftText, resetChatDrafts } from '@/shared/chatDrafts';
import type { ChatMessage, PermissionMode, Project, ProjectSession } from '@/shared/types';

/**
 * An edit of a sent message is state of the chat it was started in, not of the
 * composer as a whole. Two things follow, and both were broken:
 *
 * - Switching chat must end the edit. Kept across the switch, `editingAnchorId`
 *   made the new chat's first send a `chat.edit-send` for an anchor that chat
 *   does not have, which the server refused after the composer had already let
 *   go of the text.
 * - The prefill of an edit is not a draft. Persisted as one, a reload restored
 *   the text of a message the user may never resend next to an empty-looking
 *   composer, ready to be sent again as a brand new message.
 */

const PROJECT: Project = {
  projectId: 'project-1',
  displayName: 'Project One',
  fullPath: '/tmp/project-one',
};

type Frame = { type: string; sessionId?: string; anchorId?: string; content?: string };

const EDITED_MESSAGE: ChatMessage = {
  type: 'user',
  content: 'the original message',
  timestamp: Date.now(),
  transcriptAnchorId: 'anchor-1',
};

const renderComposer = (selectedSession: ProjectSession | null, sent: Frame[] = []) => renderHook(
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
    sendMessage: (message) => { sent.push(message as Frame); },
    isConnected: true,
    scrollToLatest: () => undefined,
    addMessage: () => undefined,
    setPendingPermissionRequests: () => undefined,
  }),
  { initialProps: { session: selectedSession } },
);

beforeEach(() => {
  localStorage.clear();
  resetChatDrafts();
});

test('switching chats ends an edit started in the previous chat', async () => {
  const sent: Frame[] = [];
  const view = renderComposer({ id: 'session-a' }, sent);

  await act(async () => { view.result.current.beginEditMessage(EDITED_MESSAGE); });
  assert.equal(view.result.current.editingAnchorId, 'anchor-1', 'editing started');

  await act(async () => { view.rerender({ session: { id: 'session-b' } }); });

  assert.equal(view.result.current.editingAnchorId, null, 'the edit does not follow into the next chat');

  await act(async () => { view.result.current.setInput('a message for session b'); });
  await act(async () => {
    await view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });

  assert.equal(sent.filter((frame) => frame.type === 'chat.send').length, 1, 'the send is a plain send');
  assert.equal(sent.filter((frame) => frame.type === 'chat.edit-send').length, 0, 'not an edit-send for the previous chat');
  assert.equal(sent[0]?.anchorId, undefined, 'no anchor is carried over');
});

test('an edit prefill is not persisted as the chat draft', async () => {
  const view = renderComposer({ id: 'session-a' });

  await act(async () => { view.result.current.beginEditMessage(EDITED_MESSAGE); });

  assert.equal(view.result.current.input, 'the original message', 'the composer shows the message being replaced');
  assert.equal(readDraftText('session-a'), '', 'but the prefill is not written as a draft');
});

test('reloading during an edit does not restore the edited text', async () => {
  const first = renderComposer({ id: 'session-a' });
  await act(async () => { first.result.current.beginEditMessage(EDITED_MESSAGE); });
  first.unmount();

  const second = renderComposer({ id: 'session-a' });

  assert.equal(second.result.current.input, '', 'the edited text is not waiting in the composer');
  assert.equal(second.result.current.editingAnchorId, null);
});

test('text typed outside an edit is still persisted as the draft', async () => {
  const view = renderComposer({ id: 'session-a' });

  await act(async () => { view.result.current.setInput('typed normally'); });

  assert.equal(readDraftText('session-a'), 'typed normally');
});
