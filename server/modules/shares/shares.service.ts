import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { sharedTranscriptsDb } from '@/modules/database/index.js';
import { draftTitleFromExchange } from '@/modules/session-titles/index.js';
import { AppError, errorMessage } from '@/shared/utils.js';

/** Every published link stops working after this many days. */
const SHARE_TTL_DAYS = 7;

/** How long an expired link and its snapshot are kept so it can be renewed. */
const SHARE_EXPIRED_RETENTION_DAYS = 30;

/** Longest single renewal request; guards against a typo extending for years. */
const MAX_SHARE_RENEW_DAYS = 365;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The largest export we accept; the JSON body limit is 50 MB. */
const MAX_HTML_BYTES = 32 * 1024 * 1024;

/** A 32-byte base64url token, i.e. what `randomBytes(32)` produces. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** Longest share title kept in the row and baked into the snapshot header. */
const MAX_SHARE_TITLE_CHARS = 200;

/**
 * First user/assistant exchange of a shared excerpt.
 *
 * Sent by the client when an excerpt is published so the server can draft a
 * title describing only what was shared, not the whole conversation the
 * excerpt was picked from. Consumed by the Shares route and service.
 */
export type ShareTitleSeed = {
  userPrompt: string;
  assistantReply: string;
};

type SharedTranscriptsStore = Pick<
  typeof sharedTranscriptsDb,
  'insert' | 'findById' | 'findByTokenHash' | 'list' | 'revoke' | 'renew' | 'updateTitle' | 'remove'
>;

type SharesServiceDependencies = {
  store: SharedTranscriptsStore;
  /** Overridable in tests; defaults to `~/.cloudcli/shares`, resolved per call. */
  directory?: string;
  /** Overridable in tests; defaults to the shared Claude title generator. */
  generateTitle?: (seed: ShareTitleSeed) => Promise<string | null>;
};

type CreateShareInput = {
  html: string;
  title: string;
  sessionId?: string | null;
  messageCount?: number;
  /** Present for an excerpt; absent or null for a whole-conversation share. */
  titleSeed?: ShareTitleSeed | null;
};

type CreatedShare = {
  shareId: string;
  token: string;
  urlPath: string;
  expiresAt: string;
  title: string;
  messageCount: number;
};

type ResolvedShare =
  | { status: 'ok'; filePath: string; title: string; messageCount: number }
  | { status: 'missing' | 'expired' | 'revoked' };

/** One row of the settings list; a revoked share keeps its row but no link. */
type ListedShare = {
  shareId: string;
  /** Null when revoked, or for shares created before the token was kept. */
  urlPath: string | null;
  title: string;
  sessionId: string | null;
  messageCount: number;
  byteSize: number;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  status: 'active' | 'expired' | 'revoked';
};

function sharesDirectory(dependencies: SharesServiceDependencies): string {
  return dependencies.directory ?? path.join(os.homedir(), '.cloudcli', 'shares');
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Escapes a title for the two text slots in the exported HTML document. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Replaces the snapshot's browser title and visible heading with a generated
 * one. Only the two export slots are matched, so the same words inside the
 * transcript body are left alone.
 */
function replaceExportTitle(html: string, title: string): string {
  const escaped = escapeHtml(title);
  return html
    .replace(
      /(<title>)[\s\S]*?(<\/title>)/i,
      (_match, open: string, close: string) => `${open}${escaped}${close}`,
    )
    .replace(
      /(<h1 class="chat-export-title">)[\s\S]*?(<\/h1>)/,
      (_match, open: string, close: string) => `${open}${escaped}${close}`,
    );
}

function toListedShare(record: {
  shareId: string;
  token: string | null;
  title: string;
  sessionId: string | null;
  messageCount: number;
  byteSize: number;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
}, now: number): ListedShare {
  const status = record.revokedAt
    ? 'revoked'
    : Date.parse(record.expiresAt) <= now ? 'expired' : 'active';
  return {
    shareId: record.shareId,
    urlPath: status === 'revoked' || !record.token ? null : `/s/${record.token}`,
    title: record.title,
    sessionId: record.sessionId,
    messageCount: record.messageCount,
    byteSize: record.byteSize,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    revokedAt: record.revokedAt,
    status,
  };
}

/**
 * Publishes, resolves and revokes fixed transcript snapshots.
 *
 * A share is an uploaded HTML file plus a row holding its token hash, expiry
 * and revocation mark. Nothing is rendered here: the caller already built the
 * same self-contained document the export produces, so a link and a downloaded
 * file show identical content. Used by the Shares routes.
 */
export function createSharesService(dependencies: SharesServiceDependencies) {
  const { store } = dependencies;
  const generateTitle = dependencies.generateTitle ?? draftTitleFromExchange;

  async function removeShareFile(fileName: string): Promise<void> {
    await fs.rm(path.join(sharesDirectory(dependencies), fileName), { force: true });
  }

  /**
   * Drafts a title for a freshly published excerpt and writes it to both the
   * row and the stored HTML. Runs after the link has been returned; a failure
   * leaves the original session title in place, because the share itself has
   * already succeeded.
   */
  async function applyGeneratedTitle(shareId: string, seed: ShareTitleSeed): Promise<void> {
    const generated = await generateTitle(seed);
    const title = generated ? generated.trim().slice(0, MAX_SHARE_TITLE_CHARS) : '';
    if (!title) {
      return;
    }

    const record = store.findById(shareId);
    if (!record || record.revokedAt || record.title === title) {
      return;
    }

    const filePath = path.join(sharesDirectory(dependencies), record.fileName);
    let html: string;
    try {
      html = await fs.readFile(filePath, 'utf8');
    } catch {
      // The snapshot is gone; the next visit cleans up the row.
      return;
    }

    const temporaryPath = `${filePath}.tmp`;
    await fs.writeFile(temporaryPath, replaceExportTitle(html, title), 'utf8');
    await fs.rename(temporaryPath, filePath);

    // Re-check after the awaits: a revoke during generation deletes the file
    // and marks the row, so a late write must neither update nor resurrect it.
    const updated = store.updateTitle(shareId, title);
    if (!updated) {
      await removeShareFile(record.fileName);
    }
  }

  /**
   * Deletes every row and file that has been expired past the retention window.
   *
   * Expired links stop serving immediately but keep their snapshot for a short
   * grace period so the settings screen can still renew them. Runs on boot and
   * before every listing; callers must not let a failure escape — an uncleaned
   * file is better than a server that will not start.
   */
  async function sweepExpired(): Promise<void> {
    const now = Date.now();
    for (const record of store.list()) {
      const expiresAt = Date.parse(record.expiresAt);
      if (Number.isFinite(expiresAt) && expiresAt + SHARE_EXPIRED_RETENTION_DAYS * DAY_MS > now) continue;
      await removeShareFile(record.fileName);
      store.remove(record.shareId);
    }
  }

  return {
    /**
     * Writes the snapshot first and the row second: a row with no file would
     * be a link that resolves to nothing, while an orphan file is invisible.
     */
    async createShare(input: CreateShareInput): Promise<CreatedShare> {
      const html = input.html;
      if (typeof html !== 'string' || html.trim().length === 0) {
        throw new AppError('The transcript is empty', { code: 'EMPTY_TRANSCRIPT', statusCode: 400 });
      }
      if (!/^\s*<!DOCTYPE html/i.test(html) || !/<html[\s>]/i.test(html)) {
        throw new AppError('The transcript is not an HTML document', {
          code: 'INVALID_TRANSCRIPT',
          statusCode: 400,
        });
      }
      if (Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) {
        throw new AppError('The transcript is too large to share', {
          code: 'TRANSCRIPT_TOO_LARGE',
          statusCode: 413,
        });
      }

      const directory = sharesDirectory(dependencies);
      await fs.mkdir(directory, { recursive: true });

      const shareId = randomUUID();
      const token = randomBytes(32).toString('base64url');
      const fileName = `${shareId}.html`;
      const filePath = path.join(directory, fileName);
      const temporaryPath = `${filePath}.tmp`;
      const expiresAt = new Date(Date.now() + SHARE_TTL_DAYS * DAY_MS).toISOString();
      const title = input.title.trim().slice(0, MAX_SHARE_TITLE_CHARS);
      const messageCount = Number.isFinite(input.messageCount) ? Math.max(0, Math.trunc(input.messageCount as number)) : 0;

      await fs.writeFile(temporaryPath, html, 'utf8');
      await fs.rename(temporaryPath, filePath);

      try {
        store.insert({
          shareId,
          tokenHash: hashToken(token),
          token,
          sessionId: input.sessionId ?? null,
          title,
          fileName,
          byteSize: Buffer.byteLength(html, 'utf8'),
          messageCount,
          expiresAt,
        });
      } catch (error) {
        await removeShareFile(fileName);
        throw error;
      }

      const seed = input.titleSeed;
      if (seed && seed.userPrompt.trim() && seed.assistantReply.trim()) {
        void applyGeneratedTitle(shareId, seed).catch((error) => {
          console.warn('[Shares] Could not generate a title for the shared transcript:', errorMessage(error));
        });
      }

      return { shareId, token, urlPath: `/s/${token}`, expiresAt, title, messageCount };
    },

    /**
     * Turns a URL token into the file to serve.
     *
     * An expired link stops serving at once, but its row and file are kept for
     * the retention window so it can still be renewed from settings. Only once
     * that window has passed are both deleted on sight.
     */
    async resolveShare(token: string): Promise<ResolvedShare> {
      if (!TOKEN_PATTERN.test(token)) {
        return { status: 'missing' };
      }

      const record = store.findByTokenHash(hashToken(token));
      if (!record) {
        return { status: 'missing' };
      }
      if (record.revokedAt) {
        return { status: 'revoked' };
      }
      const now = Date.now();
      const expiresAt = Date.parse(record.expiresAt);
      if (!Number.isFinite(expiresAt) || expiresAt <= now) {
        if (!Number.isFinite(expiresAt) || expiresAt + SHARE_EXPIRED_RETENTION_DAYS * DAY_MS <= now) {
          await removeShareFile(record.fileName);
          store.remove(record.shareId);
        }
        return { status: 'expired' };
      }

      const filePath = path.join(sharesDirectory(dependencies), record.fileName);
      try {
        await fs.access(filePath);
      } catch {
        // The row outlived its file (manual cleanup, restored database). Treat
        // it as gone instead of serving a 500 to whoever holds the link.
        store.remove(record.shareId);
        return { status: 'missing' };
      }

      return {
        status: 'ok',
        filePath,
        title: record.title,
        messageCount: record.messageCount,
      };
    },

    /**
     * Lists shares newest first, including expired ones still in retention so
     * they can be renewed or revoked. Rows past retention are swept first.
     */
    async listShares(): Promise<ListedShare[]> {
      await sweepExpired();

      const now = Date.now();
      return store.list().map((record) => toListedShare(record, now));
    },

    /**
     * Extends an active or retained-expired share by `days` from whichever is
     * later: now or its current expiry. Returns null when it is revoked, gone,
     * past retention, or its file has disappeared.
     */
    async renewShare(shareId: string, days?: number): Promise<ListedShare | null> {
      const renewalDays = days === undefined ? SHARE_TTL_DAYS : days;
      if (!Number.isInteger(renewalDays) || renewalDays < 1 || renewalDays > MAX_SHARE_RENEW_DAYS) {
        throw new AppError(`Renewal days must be a whole number from 1 to ${MAX_SHARE_RENEW_DAYS}`, {
          code: 'INVALID_RENEW_DAYS',
          statusCode: 400,
        });
      }

      const record = store.findById(shareId);
      if (!record || record.revokedAt) {
        return null;
      }

      const now = Date.now();
      const expiresAt = Date.parse(record.expiresAt);
      if (!Number.isFinite(expiresAt) || expiresAt + SHARE_EXPIRED_RETENTION_DAYS * DAY_MS <= now) {
        await removeShareFile(record.fileName);
        store.remove(shareId);
        return null;
      }

      const filePath = path.join(sharesDirectory(dependencies), record.fileName);
      try {
        await fs.access(filePath);
      } catch {
        store.remove(shareId);
        return null;
      }

      const base = Math.max(now, expiresAt);
      const nextExpiresAt = new Date(base + renewalDays * DAY_MS).toISOString();
      const updated = store.renew(shareId, nextExpiresAt);
      return updated ? toListedShare(updated, Date.now()) : null;
    },

    /** Exposed for the boot-time cleanup; see `sweepExpired`. */
    sweepExpired,

    /** Returns false when the share was already revoked or never existed. */
    async revokeShare(shareId: string): Promise<boolean> {
      const record = store.revoke(shareId);
      if (!record) {
        return false;
      }

      // The row keeps the timestamp; the readable copy must not stay on disk.
      await removeShareFile(record.fileName);
      return true;
    },
  };
}
