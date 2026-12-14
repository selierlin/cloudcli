import { readTraecliThread } from '@/modules/providers/list/traecli/traecli-models.provider.js';
import {
  readTraecliTurnPlan,
  resolveTraecliForkMessageId,
} from '@/modules/providers/list/traecli/traecli-rollout.js';
import { forkTraecliSession } from '@/modules/providers/list/traecli/traecli-runtime.provider.js';
import type { IProviderFork } from '@/shared/interfaces.js';
import { AppError } from '@/shared/utils.js';

// ---------- TRAE CLI transcript forking ----------
//
// TRAE's ACP server exposes `session/fork`, whose only anchor is "cut before
// the turn containing this assistant message". A conversation is therefore
// copied by naming the first assistant of the turn *after* the one to keep,
// or by omitting the anchor to copy everything. `resolveTraecliForkMessageId`
// owns that translation; this adapter owns the ACP call and the thread lookup
// that turns its result into a resumable session.

/**
 * Branches a TRAE conversation into an independent thread.
 *
 * Used by `sessions.service.ts` for the chat's "fork from here" action, by
 * `btw.service.ts` for side questions, and by `TraecliSessionsProvider` when
 * an edit rewinds a conversation. The source thread is never modified.
 */
export class TraecliForkProvider implements IProviderFork {
  async forkSession(input: {
    providerSessionId: string;
    jsonlPath: string | null;
    projectPath: string;
    upToAnchorId?: string;
    title?: string;
  }): Promise<{ providerSessionId: string; jsonlPath: string }> {
    // `title` is deliberately unused: the sidebar name lives in this app's
    // session row, and TRAE derives its own thread title.
    const thread = readTraecliThread(input.providerSessionId);
    const rolloutPath = thread?.rolloutPath ?? input.jsonlPath;
    if (!rolloutPath) {
      throw new AppError('This TRAE session has no transcript to fork yet.', {
        code: 'FORK_SOURCE_NOT_READY',
        statusCode: 409,
      });
    }

    const messageId = resolveTraecliForkMessageId(
      readTraecliTurnPlan(rolloutPath),
      input.upToAnchorId ?? null,
    );
    const cwd = thread?.cwd ?? (input.projectPath || process.cwd());

    const forked = await forkTraecliSession({
      providerSessionId: input.providerSessionId,
      cwd,
      ...(messageId ? { messageId } : {}),
    });

    try {
      // The fork response is written after the CLI persisted the thread, so
      // this read is the artifact check: a missing row means the copy is not
      // resumable and the caller must not insert a session pointing at it.
      const forkedThread = readTraecliThread(forked.sessionId);
      if (!forkedThread?.rolloutPath) {
        throw new AppError('The forked TRAE session could not be found in its thread store.', {
          code: 'FORK_FAILED',
          statusCode: 502,
        });
      }
      return { providerSessionId: forked.sessionId, jsonlPath: forkedThread.rolloutPath };
    } finally {
      await forked.release();
    }
  }
}
