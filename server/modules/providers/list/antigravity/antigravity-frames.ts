import type { AnyRecord, NormalizedMessage } from '@/shared/types.js';
import { createNormalizedMessage, readObjectRecord, readOptionalString } from '@/shared/utils.js';

const PROVIDER = 'antigravity' as const;

/**
 * Renders one ACP tool output for a transcript card.
 *
 * Antigravity reports the result twice: `rawOutput` is the structured object
 * (`{ output, exit_code }` for a command, the file body for a read) and
 * `content` is the same text wrapped in ACP content blocks. The blocks are
 * preferred because they are what the model was shown; `rawOutput` is the
 * fallback for a frame that carries only one of the two.
 */
export function renderAntigravityToolOutput(update: AnyRecord): string {
  const blocks = Array.isArray(update.content) ? update.content : [];
  const fromBlocks = blocks
    .map((raw) => {
      const block = readObjectRecord(raw);
      const inner = readObjectRecord(block?.content);
      return readOptionalString(inner?.text) ?? readOptionalString(block?.text) ?? '';
    })
    .join('');
  if (fromBlocks) {
    return fromBlocks;
  }

  const rawOutput = update.rawOutput;
  if (typeof rawOutput === 'string') {
    return rawOutput;
  }
  if (rawOutput === undefined || rawOutput === null) {
    return '';
  }
  const record = readObjectRecord(rawOutput);
  const text = readOptionalString(record?.output);
  if (text !== undefined) {
    return text;
  }
  try {
    return JSON.stringify(rawOutput, null, 2);
  } catch {
    return String(rawOutput);
  }
}

/**
 * Normalizes one ACP `session/update` payload into CloudCLI's transcript rows.
 *
 * The same frames arrive live during a turn and replayed during `session/load`,
 * so both paths go through here: a replayed conversation then renders exactly
 * as it did while it streamed.
 *
 * `content` on a text/thinking row is the whole accumulated segment rather than
 * a delta — the runtime appends before calling this, the way the other ACP
 * adapters do, so a replayed frame that carries a whole message and a live
 * frame that carries three tokens are both "the segment so far".
 *
 * Returns an empty list for frames with nothing to show (usage, mode and config
 * receipts, command lists); the runtime reads those fields directly.
 */
export function normalizeAntigravityUpdate(
  raw: unknown,
  sessionId: string | null,
): NormalizedMessage[] {
  const update = readObjectRecord(raw);
  if (!update) {
    return [];
  }

  switch (update.sessionUpdate) {
    case 'user_message_chunk': {
      // Only a `session/load` replay emits this; a live turn never echoes the
      // user's own message. The chunk is the whole stored prompt.
      const content = readOptionalString(readObjectRecord(update.content)?.text);
      if (!content) {
        return [];
      }
      return [createNormalizedMessage({
        kind: 'text',
        role: 'user',
        content,
        sessionId,
        provider: PROVIDER,
      })];
    }

    case 'agent_message_chunk': {
      const content = readOptionalString(readObjectRecord(update.content)?.text);
      if (!content) {
        return [];
      }
      const messageId = readOptionalString(update.messageId);
      return [createNormalizedMessage({
        kind: 'text',
        role: 'assistant',
        content,
        sessionId,
        provider: PROVIDER,
        ...(messageId ? { id: messageId } : {}),
      })];
    }

    case 'agent_thought_chunk': {
      const content = readOptionalString(readObjectRecord(update.content)?.text);
      if (!content) {
        return [];
      }
      const messageId = readOptionalString(update.messageId);
      return [createNormalizedMessage({
        kind: 'thinking',
        role: 'assistant',
        content,
        sessionId,
        provider: PROVIDER,
        ...(messageId ? { id: `${messageId}-thinking` } : {}),
      })];
    }

    case 'tool_call': {
      const toolCallId = readOptionalString(update.toolCallId);
      if (!toolCallId) {
        return [];
      }
      // `name` is the harness tool id (`run_command`, `read_file`); `title` is
      // the human line the CLI renders ("echo acp-tool-ok"). The card shows the
      // id and the input, which is what the other ACP adapters do.
      const toolName = readOptionalString(update.name) ?? readOptionalString(update.title) ?? 'tool';
      const messages: NormalizedMessage[] = [createNormalizedMessage({
        kind: 'tool_use',
        role: 'assistant',
        toolName,
        toolInput: update.rawInput ?? update.args,
        toolId: toolCallId,
        id: `antigravity-tool-${toolCallId}`,
        sessionId,
        provider: PROVIDER,
      })];

      // A replayed call arrives already finished: the CLI folds the result into
      // the call frame rather than sending a separate update, so the result row
      // has to be emitted here or the card would stay open forever.
      if (update.status === 'completed' || update.status === 'failed') {
        messages.push(createNormalizedMessage({
          kind: 'tool_result',
          role: 'user',
          content: renderAntigravityToolOutput(update),
          isError: update.status === 'failed',
          toolId: toolCallId,
          id: `antigravity-tool-result-${toolCallId}`,
          sessionId,
          provider: PROVIDER,
        }));
      }
      return messages;
    }

    case 'tool_call_update': {
      const toolCallId = readOptionalString(update.toolCallId);
      const status = readOptionalString(update.status) ?? '';
      // Progress ticks carry no new information for the transcript: the card is
      // already open, and the output only exists once the call settles.
      if (!toolCallId || (status !== 'completed' && status !== 'failed')) {
        return [];
      }
      return [createNormalizedMessage({
        kind: 'tool_result',
        role: 'user',
        content: renderAntigravityToolOutput(update),
        isError: status === 'failed',
        toolId: toolCallId,
        id: `antigravity-tool-result-${toolCallId}`,
        sessionId,
        provider: PROVIDER,
      })];
    }

    default:
      return [];
  }
}
