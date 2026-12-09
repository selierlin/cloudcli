import assert from 'node:assert/strict';

import { fireEvent, render } from '@testing-library/react';
import { test, vi } from 'vitest';

import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { ChatMessage, DiffLine } from '@/shared/types';

// The component tree now reaches the export renderer, which initializes i18n.
// Keep this file on translation keys so its selectors stay stable.
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}));

/**
 * MessageComponent used to render <StreamingMarkdown> while a reply was
 * streaming and <Markdown> once it finished. React treats a different element
 * type in the same position as a different component, so every reply threw away
 * its DOM and rebuilt it at the moment it completed — losing a text selection
 * the user had already started making inside it, and any in-block state such as
 * a code block's "Copied" tick.
 *
 * This asserts on the node identity because that is what the browser keys a
 * selection to; asserting on the HTML would pass either way.
 */

const CONTENT = 'First paragraph.\n\nSecond paragraph.\n';

const assistantMessage = (isStreaming: boolean): ChatMessage => ({
  type: 'assistant',
  content: CONTENT,
  timestamp: '2026-08-21T10:00:00.000Z',
  isStreaming,
});

const createDiff = (): DiffLine[] => [];

// MessageSpeakControl reads the voice preference, so the real provider is
// needed rather than a stub.
const renderMessage = (isStreaming: boolean) => (
  <UiPreferencesProvider>
    <MessageComponent
      message={assistantMessage(isStreaming)}
      prevMessage={null}
      createDiff={createDiff}
      provider="claude"
    />
  </UiPreferencesProvider>
);

test('a reply keeps its DOM when it stops streaming', () => {
  const { container, rerender } = render(renderMessage(true));

  const blocksWhileStreaming = [...container.querySelectorAll('[class*="mb-2"]')];
  assert.ok(blocksWhileStreaming.length > 0, 'expected the reply to have rendered blocks');

  rerender(renderMessage(false));

  const blocksAfter = [...container.querySelectorAll('[class*="mb-2"]')];
  assert.deepEqual(
    blocksAfter.map((node) => blocksWhileStreaming.indexOf(node) !== -1),
    blocksAfter.map(() => true),
    'the finished reply must reuse the nodes it was streaming into',
  );
});

test('the finished reply still shows its whole content', () => {
  const { container, rerender } = render(renderMessage(true));
  rerender(renderMessage(false));

  assert.match(container.textContent ?? '', /First paragraph\./);
  assert.match(container.textContent ?? '', /Second paragraph\./);
});

test('a grouped assistant reply keeps its own timestamp beside the copy controls', () => {
  const message = assistantMessage(false);
  const previousMessage: ChatMessage = {
    ...assistantMessage(false),
    content: 'Previous reply',
    timestamp: '2026-08-21T09:59:00.000Z',
  };
  const { container } = render(
    <UiPreferencesProvider>
      <MessageComponent
        message={message}
        prevMessage={previousMessage}
        createDiff={createDiff}
        provider="claude"
      />
    </UiPreferencesProvider>,
  );

  assert.match(container.textContent ?? '', new RegExp(new Date(message.timestamp).toLocaleTimeString()));
});

test('a thinking message does not render a second timestamp footer', () => {
  const message: ChatMessage = {
    ...assistantMessage(false),
    content: 'Internal reasoning',
    isThinking: true,
  };
  const { container } = render(
    <UiPreferencesProvider>
      <MessageComponent
        message={message}
        prevMessage={null}
        createDiff={createDiff}
        provider="claude"
        showThinking
      />
    </UiPreferencesProvider>,
  );

  assert.doesNotMatch(container.textContent ?? '', new RegExp(new Date(message.timestamp).toLocaleTimeString()));
});

test('an assistant message offers branching and side questions in one overflow menu', () => {
  const message: ChatMessage = {
    ...assistantMessage(false),
    forkAnchorId: 'assistant-anchor',
  };
  let forkedMessage: ChatMessage | null = null;
  let asideMessage: ChatMessage | null = null;
  const { container } = render(
    <UiPreferencesProvider>
      <MessageComponent
        message={message}
        prevMessage={null}
        createDiff={createDiff}
        provider="claude"
        onForkFromMessage={(selected) => {
          forkedMessage = selected;
        }}
        onAskAsideFromMessage={(selected) => {
          asideMessage = selected;
        }}
      />
    </UiPreferencesProvider>,
  );

  // Both actions are rare next to copy and speak, so neither gets a permanent
  // icon of its own on the answer's footer.
  assert.equal(container.querySelector('button[aria-label="message.forkFromHere"]'), null);
  assert.equal(container.querySelector('button[aria-label="message.askAsideFromHere"]'), null);

  const trigger = container.querySelector('button[aria-label="message.moreActions"]');
  assert.ok(trigger, 'expected the overflow menu trigger to be rendered');
  fireEvent.click(trigger);

  const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
  assert.deepEqual(
    items.map((item) => item.textContent?.trim()),
    ['message.forkFromHere', 'message.askAsideFromHere'],
  );

  fireEvent.click(items[0]);
  assert.equal(forkedMessage, message);

  // Selecting an item closes the menu, so the second one is reached through a
  // fresh open.
  fireEvent.click(trigger);
  const asideItem = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    .find((item) => item.textContent?.includes('message.askAsideFromHere'));
  assert.ok(asideItem, 'expected the side-question item to be rendered');
  fireEvent.click(asideItem);
  assert.equal(asideMessage, message);
});

test('a user message carries no branching or side-question actions', () => {
  const message: ChatMessage = {
    type: 'user',
    content: '请看图片',
    timestamp: '2026-08-21T10:00:00.000Z',
    forkAnchorId: 'user-anchor',
    transcriptAnchorId: 'user-transcript-anchor',
  };
  const { container } = render(
    <UiPreferencesProvider>
      <MessageComponent
        message={message}
        prevMessage={null}
        createDiff={createDiff}
        provider="claude"
        onForkFromMessage={() => {}}
        onAskAsideFromMessage={() => {}}
      />
    </UiPreferencesProvider>,
  );

  assert.equal(container.querySelector('button[aria-label="message.moreActions"]'), null);
  assert.equal(container.querySelector('button[aria-label="message.forkFromHere"]'), null);
  assert.equal(container.querySelector('button[aria-label="message.askAsideFromHere"]'), null);
});

test('a user message with attachments does not expose edit-and-resend', () => {
  const message: ChatMessage = {
    type: 'user',
    content: '请看图片',
    timestamp: '2026-08-21T10:00:00.000Z',
    transcriptAnchorId: 'user-anchor',
    images: [{ data: 'data:image/png;base64,AA==', mimeType: 'image/png' }],
  };
  const { container } = render(
    <UiPreferencesProvider>
      <MessageComponent
        message={message}
        prevMessage={null}
        createDiff={createDiff}
        provider="workbuddy"
        onEditMessage={() => {}}
      />
    </UiPreferencesProvider>,
  );

  assert.equal(container.querySelector('button[aria-label="message.editAndResend"]'), null);
});
