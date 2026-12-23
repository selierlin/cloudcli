import { mkdirSync } from 'node:fs';

import { sessionsDb, userDb, userPreferencesDb } from '@/modules/database/index.js';
import { providerRegistry, sessionsService } from '@/modules/providers/index.js';
import { broadcastSessionUpserted, chatRunRegistry, onRunSettled } from '@/modules/websocket/index.js';
import type { NormalizedMessage, SessionNameSource } from '@/shared/types.js';
import {
  errorMessage,
  resolveSessionTitleGenerationCwd,
} from '@/shared/utils.js';

import { generateSessionTitleWithClaude } from './claude-title.client.js';

/**
 * Longest title the generator accepts, in Unicode code points.
 *
 * Short enough to survive the sidebar's single-line row without an ellipsis
 * for most languages; `normalizeSessionName` still applies its own 120-char
 * ceiling when the value is persisted.
 */
const MAX_TITLE_CHARS = 40;

/** How much of each opening message is sent to the model. */
const MAX_SOURCE_CHARS = 2_000;

/**
 * Sources a routine provider rescan may replace with an AI title.
 *
 * These are all derived from the opening prompt or the file's display name,
 * so a generated title is a strict improvement. Anything else is either
 * user-authored or provider-authored and is handled by `canWriteTitle`.
 */
const AUTO_NAME_SOURCES = new Set<SessionNameSource>([
  'initial_message',
  'provider_title',
  'first_user_prompt',
  'history_display',
  'claude_last_prompt',
]);

/** A failed automatic attempt is retried only this many times per boot. */
const MAX_AUTO_FAILURES = 2;

/** How many sessions one boot's backfill pass may inspect. */
const MAX_BACKFILL_SESSIONS = 25;

/** Backfill only recent sessions; older titles are rarely looked at. */
const BACKFILL_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1_000;

/** Delay after boot before the backfill starts, so it cannot slow startup. */
const BACKFILL_DELAY_MS = 30_000;

/** How long a Claude availability probe is trusted. */
const AVAILABILITY_TTL_MS = 60_000;

/**
 * Outcome of one title-generation attempt, returned to the manual route so the
 * client can distinguish "nothing to do" from a real failure.
 */
export type SessionTitleGenerationResult =
  | { status: 'generated'; title: string }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; reason: string };

/** In-flight generations, so a second settle or a manual click cannot race. */
const inFlight = new Map<string, Promise<SessionTitleGenerationResult>>();

/** Per-session automatic failure counts; reset when a title is written. */
const failureCounts = new Map<string, number>();

/** Cached Claude installation/auth probe. */
let availability: { checkedAt: number; available: boolean } | null = null;

/**
 * Whether the title generator may replace the session's current name.
 *
 * A manual rename, a Claude `/rename`, a fork's inherited name and an unknown
 * legacy source are never overwritten. `ai_generated` is only replaced when the
 * user explicitly asks for another draft; an automatic trigger leaves it alone
 * so one conversation is titled once.
 */
function canWriteTitle(source: SessionNameSource | null, force: boolean): boolean {
  if (
    source === 'manual_rename'
    || source === 'claude_custom_title'
    || source === 'fork'
    || source === 'legacy_unknown'
  ) {
    return false;
  }

  if (source === 'ai_generated') {
    return force;
  }

  return force || (source !== null && AUTO_NAME_SOURCES.has(source));
}

/**
 * Whether the Claude CLI is installed and authenticated.
 *
 * Checked before every automatic attempt (cached for a minute) and once before
 * a backfill pass. When it is false the feature is silently off, matching the
 * product decision that an installation without Claude should not generate
 * titles or surface errors.
 */
async function isClaudeAvailable(): Promise<boolean> {
  if (availability && Date.now() - availability.checkedAt < AVAILABILITY_TTL_MS) {
    return availability.available;
  }

  try {
    const status = await providerRegistry.resolveProvider('claude').auth.getStatus();
    const available = status.installed && status.authenticated;
    availability = { checkedAt: Date.now(), available };
    if (!available) {
      console.log('[SessionTitles] Claude is not installed or not signed in; automatic titles are off.');
    }
    return available;
  } catch (error) {
    console.warn('[SessionTitles] Could not check Claude availability:', errorMessage(error));
    availability = { checkedAt: Date.now(), available: false };
    return false;
  }
}

/**
 * The first real user prompt and the first assistant reply, trimmed to the
 * size the title query needs.
 *
 * Slash commands and injected context (messages whose content starts with
 * `<`) are skipped: they describe the harness, not what the conversation is
 * about. A session with no assistant reply yet has nothing to summarise.
 */
function extractConversationSeed(
  messages: NormalizedMessage[],
): { userPrompt: string; assistantReply: string } | null {
  let userPrompt = '';
  let assistantReply = '';

  for (const message of messages) {
    if (message.kind !== 'text' || typeof message.content !== 'string') {
      continue;
    }

    const content = message.content.trim();
    if (!content) {
      continue;
    }

    if (message.role === 'user' && !userPrompt) {
      if (message.commandName || content.startsWith('<')) {
        continue;
      }
      userPrompt = content.slice(0, MAX_SOURCE_CHARS);
      continue;
    }

    if (message.role === 'assistant' && userPrompt) {
      assistantReply = content.slice(0, MAX_SOURCE_CHARS);
      break;
    }
  }

  return userPrompt && assistantReply ? { userPrompt, assistantReply } : null;
}

/**
 * Turns the model's raw reply into a single display-ready title.
 *
 * Models occasionally wrap a title in markdown, quotes, or a `Title:` prefix
 * despite the instruction. This strips those shapes and caps the length by
 * code point, so an emoji or CJK character is never split.
 */
function cleanGeneratedTitle(raw: string): string | null {
  const firstLine = raw
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean);

  if (!firstLine) {
    return null;
  }

  const cleaned = firstLine
    .replace(/^#{1,6}\s*/, '')
    .replace(/^(?:title|标题)\s*[：:]\s*/i, '')
    .replace(/^["'“”‘’《「『]+|["'“”‘’》」』]+$/g, '')
    .replace(/^[*_`]+|[*_`]+$/g, '')
    .replace(/[。．.!！?？]+$/g, '')
    .trim();

  if (!cleaned) {
    return null;
  }

  const characters = Array.from(cleaned);
  return characters.length > MAX_TITLE_CHARS
    ? characters.slice(0, MAX_TITLE_CHARS).join('').trim()
    : cleaned;
}

/**
 * Drafts one display-ready title from a single user/assistant exchange.
 *
 * Used by this module's session generation and by the Shares module, which
 * titles a shared excerpt from the messages the reader picked. Returns null
 * when the model is unavailable, fails, or answers with no usable title.
 */
export async function draftTitleFromExchange(seed: {
  userPrompt: string;
  assistantReply: string;
}): Promise<string | null> {
  const rawTitle = await generateSessionTitleWithClaude(seed);
  return rawTitle ? cleanGeneratedTitle(rawTitle) : null;
}

/**
 * Whether the user who started a run wants automatic titles.
 *
 * The preference travels with `uiPreferences` in `auth.db`, so it follows the
 * user across devices. A scheduled run with no user, or a user who never
 * touched the toggle, gets the documented default: on.
 */
function isAutoGenerationEnabled(userId: string | number | null): boolean {
  // CloudCLI is single-user; a background pass with no requesting run still
  // has exactly one preference to honor.
  const resolvedUserId = userId === null ? userDb.getFirstUserId() : Number(userId);
  if (resolvedUserId === null || !Number.isInteger(resolvedUserId)) {
    return true;
  }

  const stored = userPreferencesDb.getPreferences(resolvedUserId).uiPreferences;
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    return true;
  }

  const value = (stored as Record<string, unknown>).autoGenerateSessionTitles;
  return typeof value === 'boolean' ? value : true;
}

/**
 * Runs one generation attempt. Callers go through `generateForSession`, which
 * deduplicates concurrent attempts for the same session.
 */
async function runGeneration(
  sessionId: string,
  force: boolean,
): Promise<SessionTitleGenerationResult> {
  const session = sessionsDb.getSessionById(sessionId);
  if (!session) {
    return { status: 'skipped', reason: 'session_not_found' };
  }
  if (session.is_ephemeral) {
    return { status: 'skipped', reason: 'ephemeral_session' };
  }
  if (!canWriteTitle(session.name_source, force)) {
    return { status: 'skipped', reason: 'name_source_protected' };
  }
  if (!force && (failureCounts.get(sessionId) ?? 0) >= MAX_AUTO_FAILURES) {
    return { status: 'skipped', reason: 'too_many_failures' };
  }
  if (!(await isClaudeAvailable())) {
    return { status: 'skipped', reason: 'claude_unavailable' };
  }

  try {
    const history = await sessionsService.fetchHistory(sessionId, { limit: null, offset: 0 });
    const seed = extractConversationSeed(history.messages);
    if (!seed) {
      return { status: 'skipped', reason: 'no_conversation_seed' };
    }

    const title = await draftTitleFromExchange(seed);
    if (!title) {
      failureCounts.set(sessionId, (failureCounts.get(sessionId) ?? 0) + 1);
      return { status: 'failed', reason: 'empty_title' };
    }

    // Re-read before writing: a manual rename or a provider title may have
    // landed while the model was running, and it outranks this draft.
    const current = sessionsDb.getSessionById(sessionId);
    if (!current || !canWriteTitle(current.name_source, force)) {
      return { status: 'skipped', reason: 'name_source_changed' };
    }

    sessionsDb.updateSessionCustomName(sessionId, title, 'ai_generated');
    failureCounts.delete(sessionId);

    try {
      await broadcastSessionUpserted(sessionId, 'metadata');
    } catch (error) {
      // The title is already persisted; a failed broadcast only means clients
      // see it on their next list refresh.
      console.warn('[SessionTitles] Could not broadcast title update:', errorMessage(error));
    }

    return { status: 'generated', title };
  } catch (error) {
    failureCounts.set(sessionId, (failureCounts.get(sessionId) ?? 0) + 1);
    console.warn('[SessionTitles] Title generation failed:', errorMessage(error));
    return { status: 'failed', reason: errorMessage(error) };
  }
}

/**
 * Drafts titles for sessions that still carry an automatic, prompt-derived
 * name.
 *
 * Used by the server entrypoint after boot (and by the manual route with
 * `force`). Automatic calls skip protected sources, already-generated titles,
 * and sessions whose two automatic attempts failed. Manual calls ignore the
 * failure budget and may replace an earlier AI draft, but still never touch a
 * user- or Claude-authored name.
 */
export const sessionTitleService = {
  async generateForSession(
    sessionId: string,
    options: { force?: boolean } = {},
  ): Promise<SessionTitleGenerationResult> {
    const existing = inFlight.get(sessionId);
    if (existing) {
      return existing;
    }

    const task = runGeneration(sessionId, options.force === true);
    inFlight.set(sessionId, task);
    try {
      return await task;
    } finally {
      inFlight.delete(sessionId);
    }
  },

  /**
   * Gives recent prompt-named sessions a first AI title.
   *
   * Deliberately sequential and capped: this is a background catch-up for
   * sessions the app did not run itself, not a bulk model job. A restart
   * continues where the previous pass stopped because generated rows no longer
   * qualify.
   */
  async backfill(): Promise<void> {
    if (!isAutoGenerationEnabled(null) || !(await isClaudeAvailable())) {
      return;
    }

    const cutoff = Date.now() - BACKFILL_MAX_AGE_MS;
    const candidates = sessionsDb
      .getAllSessions()
      .filter((row) => !row.is_ephemeral && canWriteTitle(row.name_source, false))
      .filter((row) => {
        const timestamp = row.content_updated_at ?? row.updated_at ?? row.created_at;
        const parsed = timestamp ? Date.parse(timestamp) : Number.NaN;
        return Number.isFinite(parsed) && parsed >= cutoff;
      })
      .sort((left, right) => {
        const leftTime = Date.parse(left.content_updated_at ?? left.updated_at ?? '');
        const rightTime = Date.parse(right.content_updated_at ?? right.updated_at ?? '');
        return (Number.isFinite(rightTime) ? rightTime : 0)
          - (Number.isFinite(leftTime) ? leftTime : 0);
      })
      .slice(0, MAX_BACKFILL_SESSIONS);

    for (const row of candidates) {
      await this.generateForSession(row.session_id, { force: false });
    }
  },
};

/** Whether a boot-time backfill timer is already scheduled. */
let initialized = false;

/**
 * Wires title generation into the server lifecycle.
 *
 * Called once by `server/index.ts` after the database is ready. Registers the
 * provider-independent run-settled listener (so every harness gets a title
 * after its first turn) and schedules the recent-session backfill. The fixed
 * temporary directory is created here so the Claude query always has a valid
 * cwd.
 */
export function initializeSessionTitleGeneration(): void {
  if (initialized) {
    return;
  }
  initialized = true;

  mkdirSync(resolveSessionTitleGenerationCwd(), { recursive: true });

  onRunSettled((appSessionId) => {
    const run = chatRunRegistry.getRun(appSessionId);
    if (!run || !isAutoGenerationEnabled(run.userId)) {
      return;
    }

    void sessionTitleService.generateForSession(appSessionId).catch((error) => {
      console.warn('[SessionTitles] Run-settled generation failed:', errorMessage(error));
    });
  });

  const timer = setTimeout(() => {
    void sessionTitleService.backfill().catch((error) => {
      console.warn('[SessionTitles] Backfill failed:', errorMessage(error));
    });
  }, BACKFILL_DELAY_MS);
  timer.unref?.();
}
