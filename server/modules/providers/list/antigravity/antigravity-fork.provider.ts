import fs from 'node:fs';
import path from 'node:path';

import { getAntigravityConversationsDir } from '@/modules/providers/list/antigravity/antigravity-auth.provider.js';
import { forkAntigravitySession } from '@/modules/providers/list/antigravity/antigravity-runtime.provider.js';
import type { IProviderFork } from '@/shared/interfaces.js';
import { AppError } from '@/shared/utils.js';

/**
 * Branches an Antigravity conversation into an independent one.
 *
 * The CLI's `session/fork` copies the whole conversation: every anchor spelling
 * this app tried is ignored, so "fork from here" and an edit's rewind both
 * degrade to a full copy. That is why the capability matrix keeps
 * `supportsMessageEditing` false — the caller must not offer a cut the provider
 * cannot make.
 *
 * Sessions live as per-conversation SQLite files rather than a transcript this
 * app can read, so the returned path is the copy's own store when it exists
 * (kept for the delete path) and `null` otherwise.
 */
export class AntigravityForkProvider implements IProviderFork {
  async forkSession(input: {
    providerSessionId: string;
    jsonlPath: string | null;
    projectPath: string;
    upToAnchorId?: string;
    title?: string;
  }): Promise<{ providerSessionId: string; jsonlPath: string | null }> {
    // `upToAnchorId` and `title` are deliberately unused: the CLI cannot cut at
    // a message, and the sidebar name lives in this app's session row.
    const forked = await forkAntigravitySession({
      providerSessionId: input.providerSessionId,
      cwd: input.projectPath || process.cwd(),
    });

    try {
      const conversationFile = path.join(getAntigravityConversationsDir(), `${forked.sessionId}.db`);
      if (!fs.existsSync(conversationFile)) {
        throw new AppError('The forked Antigravity conversation could not be found in its store.', {
          code: 'FORK_FAILED',
          statusCode: 502,
        });
      }
      return { providerSessionId: forked.sessionId, jsonlPath: conversationFile };
    } finally {
      await forked.release();
    }
  }
}
