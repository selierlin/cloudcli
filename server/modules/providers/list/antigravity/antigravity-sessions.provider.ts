import { sessionsDb } from '@/modules/database/index.js';
import { replayAntigravityConversation } from '@/modules/providers/list/antigravity/antigravity-history.js';
import { normalizeAntigravityUpdate } from '@/modules/providers/list/antigravity/antigravity-frames.js';
import type { IProviderSessions } from '@/shared/interfaces.js';
import type { FetchHistoryOptions, FetchHistoryResult, NormalizedMessage } from '@/shared/types.js';
import { sliceTailPage } from '@/shared/utils.js';

const EMPTY_HISTORY: FetchHistoryResult = {
  messages: [],
  total: 0,
  hasMore: false,
  offset: 0,
  limit: null,
};

/**
 * Provider registry sessions adapter for the Antigravity CLI.
 *
 * Live frames and replayed history are the same ACP payloads, so both are
 * normalized by {@link normalizeAntigravityUpdate}; only the source differs —
 * the runtime pushes live frames, while history replays a stored conversation
 * through `session/load` (see `antigravity-history.ts`).
 *
 * Consumed by `sessionsService`.
 */
export class AntigravitySessionsProvider implements IProviderSessions {
  normalizeMessage(raw: unknown, sessionId: string | null): NormalizedMessage[] {
    return normalizeAntigravityUpdate(raw, sessionId);
  }

  async fetchHistory(
    sessionId: string,
    options: FetchHistoryOptions = {},
  ): Promise<FetchHistoryResult> {
    const { limit = null, offset = 0 } = options;
    const providerSessionId = options.providerSessionId
      || sessionsDb.getSessionById(sessionId)?.provider_session_id
      || null;
    if (!providerSessionId) {
      return EMPTY_HISTORY;
    }

    const replayed = await replayAntigravityConversation(
      providerSessionId,
      options.projectPath || process.cwd(),
    );
    if (!replayed) {
      return EMPTY_HISTORY;
    }

    const normalizedOffset = Math.max(0, offset);
    const normalizedLimit = limit === null ? null : Math.max(0, limit);
    const { page, hasMore } = sliceTailPage(replayed.messages, normalizedLimit, normalizedOffset);

    return {
      messages: page,
      total: replayed.messages.length,
      hasMore,
      offset: normalizedOffset,
      limit: normalizedLimit,
      ...(replayed.tokenUsage ? { tokenUsage: replayed.tokenUsage } : {}),
    };
  }
}
