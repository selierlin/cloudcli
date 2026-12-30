import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { projectsDb, sessionsDb } from '@/modules/database/index.js';
import { broadcastSessionUpserted, chatRunRegistry } from '@/modules/websocket/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { listBusyClaudeCliSessions } from '@/modules/providers/services/claude-cli-liveness.service.js';
import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import { sessionHistoryCache } from '@/modules/providers/services/session-history-cache.service.js';
import {
  assertHistoryWithinByteLimit,
  paginateHistoryByCursor,
  paginateHistoryByTurn,
} from '@/modules/providers/services/turn-history-pagination.service.js';
import type {
  BackgroundTaskSummary,
  ClearedContextSegment,
  FetchHistoryOptions,
  FetchHistoryResult,
  HistoryRow,
  LLMProvider,
  NormalizedMessage,
  SessionOutlineItem,
  WorkflowAgentActivity,
} from '@/shared/types.js';
import { AppError, createNormalizedMessage, removeDirectoryBesideTranscript, sliceTailPage } from '@/shared/utils.js';

/**
 * A tool approval a running session is waiting on, trimmed to what the sidebar
 * renders. Runtimes return richer records (input, timestamps); only the
 * identity and the label travel to the client.
 */
type RunningSessionPendingPermission = {
  requestId: string;
  toolName: string;
};

/**
 * One session the running-sessions poll reports as busy.
 *
 * A chat run in progress is listed as before. A session whose turn has ended
 * but whose background tasks are still outstanding is listed with
 * `background: true` and `canInterrupt: false`: the composer stays usable
 * (the runtime accepts a new turn while the work runs) and there is no run to
 * abort — a task is stopped by id through `chat.stop-task` instead. `tasks`
 * rides along on both kinds whenever the session has any.
 *
 * A turn driven outside CloudCLI — the Claude CLI in the Shell view, or a
 * terminal the user opened themselves — is listed the same way, with
 * `canInterrupt: false` because there is no run here to abort, and a
 * `statusText` saying where the work is happening.
 */
type RunningSessionEntry = {
  sessionId: string;
  provider: LLMProvider;
  startedAt: number;
  lastSeq: number;
  background?: true;
  canInterrupt?: false;
  statusText?: string;
  tasks?: BackgroundTaskSummary[];
  /**
   * Owning project, resolved from the session's project path. Null when the
   * session has no project row.
   */
  projectId?: string | null;
  /**
   * Tool approvals waiting on the user. Absent when the provider does not
   * implement `permissions.listPending`; an empty array means it does but
   * nothing is waiting. Callers must read absent as "unknown", not "none".
   */
  pendingPermissions?: RunningSessionPendingPermission[];
};

type CreateAppSessionResult = {
  sessionId: string;
  provider: LLMProvider;
  projectPath: string;
  sessionName: string;
};

type ArchivedSessionListItem = {
  sessionId: string;
  provider: LLMProvider;
  projectId: string | null;
  projectPath: string | null;
  projectDisplayName: string;
  sessionTitle: string;
  createdAt: string | null;
  updatedAt: string | null;
  lastActivity: string | null;
  isProjectArchived: boolean;
};

type RecentSessionListItem = Pick<
  ArchivedSessionListItem,
  'sessionId' | 'provider' | 'projectId' | 'projectDisplayName' | 'sessionTitle' | 'lastActivity'
> & {
  /** App session this one is filed under, or null when it is top-level. */
  parentSessionId: string | null;
  /**
   * Title of the session named by `parentSessionId`, resolved so the reference
   * line keeps working when the parent is not on the loaded page (or is
   * archived). Null when the parent no longer exists (permanently deleted).
   */
  parentTitle: string | null;
  /** Project of the parent session, resolved independently of this row's own project. */
  parentProjectId: string | null;
  /** Provider of the parent session, resolved independently of this row's own provider. */
  parentProvider: LLMProvider | null;
};

type RecentSessionsPage = {
  conversations: RecentSessionListItem[];
  total: number;
  hasMore: boolean;
};

type SessionDetails = {
  /** Canonical app-facing session id (may differ from the looked-up id when a provider-native id was given). */
  sessionId: string;
  provider: LLMProvider;
  summary: string;
  createdAt: string | null;
  updatedAt: string | null;
  lastActivity: string | null;
  isArchived: boolean;
  /** App session this one is filed under, or null when it is top-level. */
  parentSessionId: string | null;
  project: {
    projectId: string;
    path: string;
    fullPath: string;
    displayName: string;
    isStarred: boolean;
    isArchived: boolean;
  } | null;
};

const MAX_CLOUDCLI_SESSION_NAME_WORDS = 4;
const MAX_OUTLINE_SNIPPET_LENGTH = 80;
// Room a name may take, counted in the columns of a fixed-width font. A
// Chinese, Japanese or Korean character takes two, so the limit is twenty of
// those or forty Latin letters: about the same room on screen either way.
const MAX_CLOUDCLI_SESSION_NAME_COLUMNS = 40;
// What takes two columns: the East Asian wide and fullwidth ranges (with the
// kana, Tangut and Nushu blocks beyond the basic plane), pictographs, flags
// (a pair of regional indicators) and keycaps (a digit with U+20E3).
const WIDE_CHARACTER_PATTERN =
  /[\u1100-\u115F\u2E80-\uA4CF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{16FE0}-\u{18CFF}\u{1AFF0}-\u{1B2FF}\u{1F200}-\u{1F2FF}\u{20000}-\u{3FFFD}]|\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3/u;
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
// No name needs more of a word than this. Forty columns are at most forty
// characters, and even a family emoji is under thirty code units.
const MAX_MEASURED_WORD_LENGTH = 2_000;

/**
 * The start of a word that fits in `maxColumns`, cut between characters as a
 * reader sees them, so an emoji or a flag is never split.
 *
 * Stops at the first character that does not fit. The first message can be
 * megabytes of pasted text without a space, and this runs while the session is
 * created: walking all of it, character by character, held the server up for
 * seconds.
 */
function fitWordToColumns(word: string, maxColumns: number): { fitted: string; columns: number; isWhole: boolean } {
  const isShortened = word.length > MAX_MEASURED_WORD_LENGTH;
  const measured = isShortened ? word.slice(0, MAX_MEASURED_WORD_LENGTH) : word;

  let columns = 0;
  let lastCharacterStart = 0;
  for (const { segment, index } of graphemeSegmenter.segment(measured)) {
    const characterColumns = WIDE_CHARACTER_PATTERN.test(segment) ? 2 : 1;
    if (columns + characterColumns > maxColumns) {
      return { fitted: measured.slice(0, index), columns, isWhole: false };
    }
    columns += characterColumns;
    lastCharacterStart = index;
  }

  if (!isShortened) {
    return { fitted: word, columns, isWhole: true };
  }
  // Everything measured fits, which takes characters of a hundred code units
  // each. The last of them may have been cut in two, so it is left off.
  return { fitted: measured.slice(0, lastCharacterStart), columns, isWhole: false };
}

/**
 * Names a new session after the first words of its first message.
 *
 * Four words is the rule, and it only means something where words are
 * separated by spaces. Chinese and Japanese are written without them, so a
 * whole prompt was one "word" and became the name, however long it was; the
 * same went for a pasted link or path. The name therefore also has a width
 * limit: words that do not fit are left off whole, and a single word wider
 * than the limit is cut, with an ellipsis to say so.
 */
function buildCloudCliSessionName(initialMessage: string): string {
  let name = '';
  let columnsLeft = MAX_CLOUDCLI_SESSION_NAME_COLUMNS;
  let wordCount = 0;

  // Only the first words are read; the rest of the message is never split up.
  for (const [word] of initialMessage.matchAll(/\S+/g)) {
    const separatorColumns = name ? 1 : 0;
    const { columns, isWhole } = fitWordToColumns(word, columnsLeft - separatorColumns);
    if (!isWhole) {
      if (name) {
        break;
      }
      // One unbroken run wider than the limit. The ellipsis takes a column itself.
      return `${fitWordToColumns(word, MAX_CLOUDCLI_SESSION_NAME_COLUMNS - 1).fitted}…`;
    }

    name = name ? `${name} ${word}` : word;
    columnsLeft -= separatorColumns + columns;
    wordCount += 1;
    if (wordCount === MAX_CLOUDCLI_SESSION_NAME_WORDS) {
      break;
    }
  }

  return name || 'Untitled Session';
}

function buildOutlineItems(messages: NormalizedMessage[]): SessionOutlineItem[] {
  const items: SessionOutlineItem[] = [];

  for (const message of messages) {
    if (message.kind !== 'text' || message.role !== 'user') continue;

    const content = typeof message.content === 'string' ? message.content : '';
    const displayText = typeof message.displayText === 'string' ? message.displayText : '';
    const snippet = (content.trim() || displayText)
      .split('\n')
      .find((part) => part.trim().length > 0)?.trim()
      .slice(0, MAX_OUTLINE_SNIPPET_LENGTH) ?? '';

    if (!snippet.startsWith('<task-notification>')) {
      items.push({ timestamp: message.timestamp, snippet });
    }
  }

  return items;
}

/**
 * Removes one file if it exists.
 */
async function removeFileIfExists(filePath: string): Promise<boolean> {
  try {
    await fsp.unlink(filePath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

/**
 * Archive rows need a stable project label even when the owning project is not
 * part of the active sidebar payload. This lightweight resolver keeps the
 * archive API self-contained while still matching the project's stored display
 * name when one exists.
 */
function resolveProjectDisplayName(
  projectPath: string | null,
  customProjectName: string | null | undefined,
): string {
  const trimmedCustomName = typeof customProjectName === 'string' ? customProjectName.trim() : '';
  if (trimmedCustomName.length > 0) {
    return trimmedCustomName;
  }

  if (!projectPath) {
    return 'Unknown Project';
  }

  return path.basename(projectPath) || projectPath;
}

/**
 * Application service for provider-backed session message operations.
 *
 * Callers pass a provider id and this service resolves the concrete provider
 * class, keeping normalization/history call sites decoupled from implementation
 * file layout.
 */
/**
 * Attaches the sidebar-facing per-session detail to every running entry: the
 * owning project and any tool approvals waiting on the user.
 *
 * `projectId` is always written (null when the session has no project row).
 * `pendingPermissions` is written only when the provider implements
 * `permissions.listPending` — an absent array means "this provider cannot
 * report pending approvals", which callers must not read as "none".
 */
function decorateRunningEntries(entries: RunningSessionEntry[]): void {
  const providers = providerRegistry.listProviders();

  for (const entry of entries) {
    const projectPath = sessionsDb.getSessionById(entry.sessionId)?.project_path ?? null;
    entry.projectId = projectPath
      ? projectsDb.getProjectPath(projectPath)?.project_id ?? null
      : null;

    const permissions = providers.find((provider) => provider.id === entry.provider)?.runtime.permissions;
    if (permissions && typeof permissions.listPending === 'function') {
      entry.pendingPermissions = permissions
        .listPending(entry.sessionId)
        .map(toRunningPendingPermission)
        .filter((item): item is RunningSessionPendingPermission => item !== null);
    }
  }
}

/**
 * Narrows one runtime pending-approval record to the sidebar summary, dropping
 * shapes we cannot render. The tool name falls back the way the Claude runtime
 * does so the label is never blank.
 */
function toRunningPendingPermission(value: unknown): RunningSessionPendingPermission | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const record = value as { requestId?: unknown; toolName?: unknown };
  if (typeof record.requestId !== 'string' || record.requestId.length === 0) {
    return null;
  }
  return {
    requestId: record.requestId,
    toolName: typeof record.toolName === 'string' && record.toolName.length > 0
      ? record.toolName
      : 'UnknownTool',
  };
}

/**
 * Reads one earlier part of a conversation — a provider transcript the
 * session's context was cleared off — as the rows shown above the marker.
 *
 * The part never changes again, so it is cached under a key of its own next
 * to the session's live transcript. Its rows lose their transcript anchors:
 * an anchor is what "edit this message" and "fork from here" address, and
 * neither can reach a transcript the session no longer runs on.
 */
async function readClearedContextSegment(
  sessionId: string,
  provider: LLMProvider,
  projectPath: string,
  segment: ClearedContextSegment,
): Promise<NormalizedMessage[]> {
  const providerSessions = providerRegistry.resolveProvider(provider).sessions;
  const loadFull = () => providerSessions.fetchHistory(sessionId, {
    limit: null,
    offset: 0,
    projectPath,
    providerSessionId: segment.providerSessionId,
    transcriptPath: segment.jsonlPath ?? undefined,
  });

  // A reader that parses a per-session file cannot find this part without its
  // path — it would fall back to the session's current transcript and read
  // the wrong conversation. The path is missing only for a session cleared
  // before the indexer saw its file, and only until the indexer does.
  const readsTranscriptFile = provider === 'claude' || provider === 'codex';
  const full = readsTranscriptFile && !segment.jsonlPath
    ? null
    : await sessionHistoryCache.getFullHistory({
      sessionId: `${sessionId}\u0000${segment.providerSessionId}`,
      transcriptPath: segment.jsonlPath,
      loadFull,
    }) ?? await loadFull();

  const messages: NormalizedMessage[] = (full?.messages ?? [])
    .map((message) => ({ ...message, transcriptAnchorId: undefined }));
  messages.push(createNormalizedMessage({
    // Stable across reads, so the client can tell it already has this row.
    id: `context_cleared_${segment.providerSessionId}`,
    sessionId,
    timestamp: segment.clearedAt,
    provider,
    kind: 'text',
    role: 'assistant',
    content: 'Context cleared',
    contextCleared: true,
  }));
  return messages;
}

/**
 * Reads a page of the transcript a session is running on now — its whole
 * history, unless its context was cleared, in which case only what has run
 * since the last clear.
 */
async function readCurrentContextHistory(
  session: { session_id: string; provider: string; provider_session_id: string | null; project_path: string | null; jsonl_path: string | null },
  requestedLimit: number | null,
  requestedOffset: number,
): Promise<FetchHistoryResult> {
  const sessionId = session.session_id;

  // App-created sessions that never produced a provider transcript yet
  // (e.g. first message still streaming) simply have no history.
  if (!session.provider_session_id) {
    return {
      messages: [],
      total: 0,
      hasMore: false,
      offset: requestedOffset,
      limit: requestedLimit,
    };
  }

  const provider = session.provider as LLMProvider;
  const providerSessions = providerRegistry.resolveProvider(provider).sessions;
  const providerSessionId = session.provider_session_id;
  const projectPath = session.project_path ?? '';

  // Claude, Codex, WorkBuddy, Pi, and TRAE CLI history readers parse
  // `jsonl_path` itself, so a page can be sliced from the stat-validated
  // full-transcript cache instead of re-parsing the whole file per request.
  // Cursor and OpenCode read their messages from elsewhere (store.db / shared
  // SQLite), so that file's stat says nothing about their history — they stay
  // on the direct path.
  const transcriptPath = provider === 'claude' || provider === 'codex' || provider === 'workbuddy' || provider === 'pi' || provider === 'traecli'
    ? session.jsonl_path
    : null;
  const fullHistory = await sessionHistoryCache.getFullHistory({
    sessionId,
    transcriptPath,
    loadFull: () => providerSessions.fetchHistory(sessionId, {
      limit: null,
      offset: 0,
      projectPath,
      providerSessionId,
    }),
  });

  let result: FetchHistoryResult;
  if (fullHistory) {
    // Providers slice with this same helper, so a cached page is identical
    // to what a direct `(limit, offset)` read would have returned.
    const { page, hasMore } = sliceTailPage(fullHistory.messages, requestedLimit, Math.max(0, requestedOffset));
    result = {
      ...fullHistory,
      messages: page,
      hasMore,
      offset: requestedOffset,
      limit: requestedLimit,
    };
  } else {
    result = await providerSessions.fetchHistory(sessionId, {
      limit: requestedLimit,
      offset: requestedOffset,
      projectPath,
      providerSessionId,
    });
  }

  return {
    ...result,
    messages: result.messages.map((message) => ({
      ...message,
      sessionId,
    })),
  };
}

export const sessionsService = {
  /**
   * Lists provider ids that can load session history and normalize live messages.
   */
  listProviderIds(): LLMProvider[] {
    return providerRegistry.listProviders().map((provider) => provider.id);
  },

  /**
   * Returns app-facing ids for provider runs that are currently processing,
   * plus every session whose background work outlived its turn.
   *
   * This is intentionally status-only: callers that only need sidebar activity
   * indicators should not attach to chat streams or request replayed messages.
   */
  async listRunningSessions(): Promise<RunningSessionEntry[]> {
    const entries: RunningSessionEntry[] = chatRunRegistry.listRunningRuns();
    const runningById = new Map(entries.map((entry) => [entry.sessionId, entry]));

    for (const provider of providerRegistry.listProviders()) {
      for (const { sessionId, tasks } of provider.runtime.listBackgroundWork?.() ?? []) {
        const running = runningById.get(sessionId);
        if (running) {
          running.tasks = tasks;
          continue;
        }
        entries.push({
          sessionId,
          provider: provider.id,
          startedAt: Math.min(...tasks.map((task) => task.startedAt)),
          // The completed run stays in the registry for a while, and a client
          // that subscribes with its lastSeq replays the tail it missed.
          lastSeq: chatRunRegistry.getRun(sessionId)?.lastSeq ?? 0,
          background: true,
          canInterrupt: false,
          tasks,
        });
        // Recorded here as well, or the CLI liveness probe below would append a
        // second entry for this session and the client would keep the task-less
        // one — losing the task ids that make the work stoppable.
        runningById.set(sessionId, entries[entries.length - 1]);
      }
    }

    // The chat-run registry only knows about turns CloudCLI drives itself, so
    // without this a session working under the Claude CLI — including one
    // CloudCLI spawned for its own Shell view — looks idle. A session already
    // listed above keeps its richer entry.
    for (const live of await listBusyClaudeCliSessions()) {
      const session = sessionsDb.getSessionByProviderSessionId(live.providerSessionId);
      if (!session || runningById.has(session.session_id)) {
        continue;
      }

      entries.push({
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        startedAt: live.startedAt,
        lastSeq: chatRunRegistry.getRun(session.session_id)?.lastSeq ?? 0,
        // There is no run here to abort: the turn belongs to a CLI process
        // CloudCLI does not own, so it can be reported but not interrupted.
        canInterrupt: false,
        statusText: 'Running in the Claude CLI',
      });
      runningById.set(session.session_id, entries[entries.length - 1]);
    }

    decorateRunningEntries(entries);

    return entries;
  },

  /**
   * Returns the active conversation feed in true global activity order.
   */
  listRecentSessions(limit: number, offset: number): RecentSessionsPage {
    const page = sessionsDb.getRecentSessionsPage(limit, offset);
    const projectCache = new Map<string, ReturnType<typeof projectsDb.getProjectPath>>();
    // Parent titles are resolved once per distinct id, so a page holding many
    // children of one parent costs a single lookup instead of one per row.
    // `getSessionById` does not filter on `isArchived`, so an archived parent
    // still resolves. A miss means the parent is gone; every delete path
    // releases its children, so the dangling window only spans a row delete
    // that has not been refetched yet.
    const parentCache = new Map<string, {
      title: string;
      projectId: string | null;
      provider: LLMProvider;
    } | null>();
    const conversations = page.sessions.map((session) => {
      const projectPath = session.project_path?.trim() ? session.project_path : null;
      let project = null;

      if (projectPath) {
        if (!projectCache.has(projectPath)) {
          projectCache.set(projectPath, projectsDb.getProjectPath(projectPath));
        }
        project = projectCache.get(projectPath) ?? null;
      }

      const parentSessionId = session.parent_session_id ?? null;
      let parentTitle: string | null = null;
      let parentProjectId: string | null = null;
      let parentProvider: LLMProvider | null = null;
      if (parentSessionId) {
        if (!parentCache.has(parentSessionId)) {
          const parent = sessionsDb.getSessionById(parentSessionId);
          if (!parent) {
            parentCache.set(parentSessionId, null);
          } else {
            const parentProjectPath = parent.project_path?.trim() ? parent.project_path : null;
            let parentProject = null;
            if (parentProjectPath) {
              if (!projectCache.has(parentProjectPath)) {
                projectCache.set(parentProjectPath, projectsDb.getProjectPath(parentProjectPath));
              }
              parentProject = projectCache.get(parentProjectPath) ?? null;
            }
            parentCache.set(parentSessionId, {
              title: parent.custom_name?.trim() || parent.session_id,
              projectId: parentProject?.project_id ?? null,
              provider: parent.provider as LLMProvider,
            });
          }
        }
        const parent = parentCache.get(parentSessionId) ?? null;
        parentTitle = parent?.title ?? null;
        parentProjectId = parent?.projectId ?? null;
        parentProvider = parent?.provider ?? null;
      }

      return {
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        projectId: project?.project_id ?? null,
        projectDisplayName: resolveProjectDisplayName(projectPath, project?.custom_project_name),
        sessionTitle: session.custom_name?.trim() || session.session_id,
        lastActivity: session.updated_at ?? session.created_at ?? null,
        isPinned: Boolean(session.isPinned),
        parentSessionId,
        parentTitle,
        parentProjectId,
        parentProvider,
      };
    });

    return {
      conversations,
      total: page.total,
      hasMore: offset + conversations.length < page.total,
    };
  },

  /** Updates the sidebar priority of one active or archived session. */
  setSessionPinned(sessionId: string, isPinned: boolean): { sessionId: string; isPinned: boolean } {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    sessionsDb.updateSessionIsPinned(sessionId, isPinned);
    return { sessionId, isPinned };
  },

  /**
   * Files one session under another, or clears the link when `null` is given.
   *
   * The ownership tree is one level deep; the service enforces that because
   * the column is not a foreign key (see schema.ts). Sessions in different
   * projects may be linked (delegated child sessions often run elsewhere).
   * Validation and write are one synchronous block on purpose:
   * `better-sqlite3` is synchronous and Node is single-threaded, so no other
   * request can slip in between the checks and the write and, for instance, let
   * two sessions each become the other's parent.
   *
   * Broadcasts the moved session afterwards so other clients re-derive the
   * tree; the parent's "has children" state is derived from the same field, so
   * one event is enough. Note that the broadcast pipeline drops events for
   * archived sessions, so moving an archived session notifies no one until the
   * next refetch; filing under an archived parent is allowed on purpose (its
   * title still resolves for the reference line).
   */
  async setSessionParent(
    sessionId: string,
    parentSessionId: string | null,
  ): Promise<{ sessionId: string; parentSessionId: string | null }> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const invalidParent = (message: string): never => {
      throw new AppError(message, { code: 'INVALID_SESSION_PARENT', statusCode: 400 });
    };

    if (parentSessionId !== null) {
      const parent = sessionsDb.getSessionById(parentSessionId);
      if (!parent) {
        throw new AppError(`Session "${parentSessionId}" was not found.`, {
          code: 'SESSION_NOT_FOUND',
          statusCode: 404,
        });
      }

      if (parentSessionId === sessionId) {
        invalidParent('A session cannot be filed under itself.');
      }
      if (parent.parent_session_id) {
        invalidParent('A session that is already filed under another one cannot own children.');
      }
      if (sessionsDb.countChildrenOf(sessionId) > 0) {
        invalidParent('A session that already owns child sessions cannot be filed under another one.');
      }
    }

    sessionsDb.updateSessionParent(sessionId, parentSessionId);
    await broadcastSessionUpserted(sessionId, 'metadata');
    return { sessionId, parentSessionId };
  },

  /**
   * Resolves the provider-native session id a runtime needs for resume.
   *
   * Callers hand provider runtimes the stable app session id; the provider
   * CLIs/SDKs only understand their own native id, which lives on the session
   * row. Ids without a row are assumed to be provider-native already (direct
   * API callers that reference sessions the watcher has not indexed yet).
   */
  resolveProviderSessionId(sessionId: string | null | undefined): string | null {
    if (!sessionId) {
      return null;
    }

    const session = sessionsDb.getSessionById(sessionId);
    return session ? session.provider_session_id : sessionId;
  },

  /** Resolves a WorkBuddy session's persisted configuration root when known. */
  resolveProviderConfigDir(sessionId: string | null | undefined): string | null {
    if (!sessionId) return null;

    const transcriptPath = sessionsDb.getSessionById(sessionId)?.jsonl_path;
    const match = transcriptPath?.match(/^(.+)[/\\]projects[/\\][^/\\]+[/\\][^/\\]+\.jsonl$/);
    return match?.[1] ?? null;
  },

  /**
   * Normalizes one provider-native event into frontend session message events.
   */
  normalizeMessage(
    providerName: string,
    raw: unknown,
    sessionId: string | null,
  ): NormalizedMessage[] {
    return providerRegistry.resolveProvider(providerName).sessions.normalizeMessage(raw, sessionId);
  },

  /**
   * Allocates a stable app-facing session id before any provider run happens.
   *
   * This is the entry point of the session gateway: the frontend calls this
   * (via `POST /api/providers/sessions`) when the user starts a brand-new
   * chat, navigates to the returned id immediately, and the id never changes
   * for the lifetime of the conversation. The provider-native id is mapped to
   * this row later, when the provider runtime announces it mid-run. Its title
   * comes directly from the first visible CloudCLI message and is limited to
   * four whole words, and to a width, before any provider-owned storage exists.
   */
  createAppSession(
    provider: LLMProvider,
    projectPath: string,
    initialMessage: string,
  ): CreateAppSessionResult {
    const normalizedProjectPath = projectPath.trim();
    if (!normalizedProjectPath) {
      throw new AppError('projectPath is required.', {
        code: 'PROJECT_PATH_REQUIRED',
        statusCode: 400,
      });
    }

    const sessionId = randomUUID();
    const sessionName = buildCloudCliSessionName(initialMessage);
    // The first words of a prompt are a placeholder: the provider's own title
    // replaces them once it exists (see adoptProviderSessionTitle).
    sessionsDb.createAppSession(
      sessionId,
      provider,
      normalizedProjectPath,
      sessionName,
      'initial_message',
    );

    return {
      sessionId,
      provider,
      projectPath: normalizedProjectPath,
      sessionName,
    };
  },

  /**
   * Branches a session into an independent one containing its conversation up
   * to `upToAnchorId` (the whole thing when omitted).
   *
   * The source is left completely untouched — this is the "try two approaches"
   * action, not a destructive one.
   */
  async forkSessionById(
    sessionId: string,
    options: { upToAnchorId?: string; title?: string } = {},
  ): Promise<CreateAppSessionResult> {
    const source = sessionsDb.getSessionById(sessionId);
    if (!source) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const provider = source.provider as LLMProvider;
    const fork = providerRegistry.resolveProvider(provider).fork;
    if (!fork) {
      throw new AppError(`Sessions cannot be forked for provider "${provider}".`, {
        code: 'FORK_NOT_SUPPORTED',
        statusCode: 409,
      });
    }

    // A session that has never run has no provider session to copy, so there
    // is nothing a fork of it could resume from. Whether the fork also needs a
    // transcript artifact is the provider's call: a file-backed provider
    // rejects a missing path, a store-backed one (OpenCode) has no file at all.
    if (!source.provider_session_id) {
      throw new AppError('This session has not produced a transcript yet.', {
        code: 'FORK_SOURCE_NOT_READY',
        statusCode: 409,
      });
    }

    const sessionName = options.title?.trim()
      || `${source.custom_name?.trim() || 'Session'} (fork)`;

    const forked = await fork.forkSession({
      providerSessionId: source.provider_session_id,
      jsonlPath: source.jsonl_path,
      projectPath: source.project_path ?? '',
      upToAnchorId: options.upToAnchorId,
      title: sessionName,
    });

    const forkSessionId = randomUUID();
    sessionsDb.createForkedSession({
      sessionId: forkSessionId,
      provider,
      projectPath: source.project_path ?? '',
      customName: sessionName,
      nameSource: options.title?.trim() ? 'manual_rename' : 'fork',
      providerSessionId: forked.providerSessionId,
      jsonlPath: forked.jsonlPath,
      forkedFromSessionId: sessionId,
      // A fork is a copy of its source, so it is filed under it from the
      // start: the project tree, Conversations reference line and parent
      // picker all read ownership rather than lineage alone.
      parentSessionId: sessionId,
      // A fork that silently dropped to the catalog default would answer
      // differently from the conversation it was branched from.
      model: source.model,
      effort: source.effort,
      permissionMode: source.permission_mode,
    });

    // A fork copies a transcript onto a new id; nothing new was said, so the
    // row appears in the sidebar without an unread flag.
    await broadcastSessionUpserted(forkSessionId, 'metadata');

    return {
      sessionId: forkSessionId,
      provider,
      projectPath: source.project_path ?? '',
      sessionName,
    };
  },

  /**
   * Legacy Claude-only branch endpoint used by existing clients. It delegates
   * to the provider-neutral fork flow so both entry points create the same
   * indexed fork and preserve model, effort, and lineage metadata.
   */
  async createClaudeBranch(
    sourceSessionId: string,
    messageId: string,
  ): Promise<{ sessionId: string; providerSessionId: string; sessionName: string }> {
    const source = sessionsDb.getSessionById(sourceSessionId);
    if (!source) {
      throw new AppError(`Session "${sourceSessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }
    if (source.provider !== 'claude') {
      throw new AppError('Branching is only supported for Claude sessions.', {
        code: 'BRANCH_UNSUPPORTED_PROVIDER',
        statusCode: 400,
      });
    }

    const anchorId = messageId.trim().split('_')[0];
    if (!anchorId) {
      throw new AppError('messageId is invalid.', {
        code: 'INVALID_MESSAGE_ID',
        statusCode: 400,
      });
    }

    const forked = await this.forkSessionById(sourceSessionId, { upToAnchorId: anchorId });
    const providerSessionId = sessionsDb.getSessionById(forked.sessionId)?.provider_session_id;
    if (!providerSessionId) {
      throw new AppError('Claude fork did not produce a provider session id.', {
        code: 'SESSION_BRANCH_FAILED',
        statusCode: 502,
      });
    }

    return {
      sessionId: forked.sessionId,
      providerSessionId,
      sessionName: forked.sessionName,
    };
  },

  /**
   * Resolves the provider-native id only for an explicit user copy action.
   * Normal session payloads continue to expose only the stable app id.
   */
  getProviderSessionId(sessionId: string): string {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (!session.provider_session_id) {
      throw new AppError('This session ID is not available yet.', {
        code: 'PROVIDER_SESSION_ID_NOT_AVAILABLE',
        statusCode: 409,
      });
    }

    return session.provider_session_id;
  },

  /**
   * Resolves the on-disk transcript path for an explicit user copy action.
   * Prefers the indexed path and asks the provider's synchronizer when the row
   * does not carry one yet. Returns null for providers that keep sessions in a
   * shared store or for sessions that have not written a transcript.
   */
  async getSessionTranscriptPath(sessionId: string): Promise<string | null> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (session.jsonl_path) {
      return session.jsonl_path;
    }
    if (!session.provider_session_id || !session.project_path) {
      return null;
    }

    try {
      const synchronizer = providerRegistry
        .resolveProvider(session.provider as LLMProvider)
        .sessionSynchronizer;
      return (await synchronizer?.resolveTranscriptPath?.(
        session.provider_session_id,
        session.project_path,
      )) ?? null;
    } catch {
      // An unsupported provider or a failed lookup leaves nothing to copy; the
      // menu reports the path as unavailable instead of failing the request.
      return null;
    }
  },

  /**
   * Fetches persisted history by app session id.
   *
   * Provider and provider-specific lookup hints are resolved from the indexed
   * session metadata in the database. The provider adapter receives the
   * provider-native session id (the one written into transcripts on disk),
   * and every returned message is remapped back to the app session id so
   * provider ids never reach the frontend.
   */
  /**
   * Resolves where a conversation must resume from so that one already-sent
   * message, and everything after it, is replaced.
   *
   * Returns `null` when the provider cannot do this at all, which is how the
   * chat gateway knows to refuse the request rather than silently sending the
   * edit as a new message at the end of the conversation.
   */
  async resolveEditAnchor(
    sessionId: string,
    anchorId: string,
  ): Promise<{ found: boolean; resumeThroughId: string | null } | null> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    if (!sessions.resolveEditAnchor) {
      return null;
    }

    return sessions.resolveEditAnchor(sessionId, anchorId);
  },

  /**
   * Whether editing a message on this session's provider means rewinding it on
   * disk first, rather than handing the anchor to the runtime as a resume
   * option.
   *
   * Answering this without doing anything is the point: the rewind moves the
   * session onto a different provider transcript and cannot be undone, so the
   * gateway has to know which shape the run takes before it commits to one.
   */
  providerRewindsForEdit(sessionId: string): boolean {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    return Boolean(providerRegistry.resolveProvider(session.provider as LLMProvider).sessions.rewindSession);
  },

  /**
   * Rewinds a session on disk so `keepThroughId` is the last row it holds.
   *
   * Only call this once the run is admitted — see `providerRewindsForEdit`.
   */
  async rewindSessionForEdit(sessionId: string, keepThroughId: string | null): Promise<void> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    await sessions.rewindSession?.(sessionId, keepThroughId);
  },

  /**
   * Detaches a session from its provider transcript for a "start over" edit —
   * the case where the very first prompt is edited and there is nothing before
   * it to resume through.
   *
   * The runtime (Claude's SDK in this shape) opens a brand-new provider session
   * instead of resuming, so the old transcript is marked superseded to keep the
   * indexer from offering it back, and the row is detached so the id the next
   * run captures attaches to THIS app session rather than surfacing as a
   * second sidebar entry.
   */
  async detachSessionForScratchEdit(sessionId: string): Promise<void> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    // Both halves in one transaction: detaching alone would leave the old
    // transcript live and re-indexable, marking alone would leave the row
    // pointing at a transcript the indexer already refuses to hand back.
    if (session.provider_session_id) {
      sessionsDb.supersedeAndDetachSession(sessionId, {
        providerSessionId: session.provider_session_id,
        provider: session.provider as LLMProvider,
        jsonlPath: session.jsonl_path ?? null,
      });
    } else {
      sessionsDb.detachProviderSession(sessionId);
    }
  },

  /**
   * Clears a session's context. The session keeps its id, its name and its
   * whole visible history; the next message starts a new provider session, so
   * the model reads none of what came before.
   *
   * `cleared` is false when there was nothing to clear — the session has not
   * run since it was created or last cleared. Refused while the session is
   * working: a turn or background task still writing to the old transcript
   * would be answering into a context the user has already left.
   */
  async clearSessionContext(sessionId: string): Promise<{ sessionId: string; cleared: boolean }> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const provider = session.provider as LLMProvider;
    if (!providerCapabilitiesService.getProviderCapabilities(provider)?.supportsContextClearing) {
      throw new AppError(`Context cannot be cleared for provider "${provider}".`, {
        code: 'CONTEXT_CLEAR_NOT_SUPPORTED',
        statusCode: 409,
      });
    }

    const hasBackgroundWork = (providerRegistry.resolveProvider(provider).runtime.listBackgroundWork?.() ?? [])
      .some((entry) => entry.sessionId === sessionId);
    if (chatRunRegistry.isProcessing(sessionId) || hasBackgroundWork) {
      throw new AppError('Wait for the session to finish, or stop it, before clearing its context.', {
        code: 'SESSION_BUSY',
        statusCode: 409,
      });
    }

    // A session cleared seconds after a turn may not have been indexed yet,
    // and the transcript path is what the earlier conversation is read back
    // through. Index what was written since the session began, so the path is
    // on the row before the row lets go of it. Best effort: the indexer also
    // records the path when it meets the file later.
    if (session.provider_session_id && !session.jsonl_path) {
      try {
        await providerRegistry.resolveProvider(provider).sessionSynchronizer
          .synchronize(new Date(session.created_at));
      } catch (error) {
        console.warn(`[Sessions] Could not index session ${sessionId} before clearing its context:`, error);
      }
    }

    const cleared = sessionsDb.clearProviderSessionContext(sessionId);
    if (cleared) {
      // Release the provider-side conversation so the next turn cannot resume
      // the thread the user just left. A runtime that keeps a handle past the
      // row (TRAE's ACP child, DSH) would otherwise keep answering on it.
      // Best-effort: a provider that cannot release it still starts fresh,
      // because the row no longer carries a provider session id.
      try {
        await providerRegistry.resolveProvider(provider).runtime.disposeSession?.(sessionId);
      } catch (error) {
        console.warn(
          `[Sessions] Could not release ${provider} session ${sessionId} after clearing its context:`,
          error,
        );
      }
      // The cached transcript is the one the session just left.
      sessionHistoryCache.invalidate(sessionId);
      // Context clearing moves no content version: the unread state of what the
      // session did before must not change.
      await broadcastSessionUpserted(sessionId, 'metadata');
    }

    return { sessionId, cleared };
  },

  async fetchHistory(
    sessionId: string,
    options: Pick<FetchHistoryOptions, 'limit' | 'offset' | 'pageMode' | 'byteBudget' | 'cursor' | 'seek' | 'maxBytes'> = {},
  ): Promise<FetchHistoryResult> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const provider = session.provider as LLMProvider;
    const projectPath = session.project_path ?? '';
    const requestedLimit = options.limit ?? null;
    const requestedOffset = options.offset ?? 0;
    const usesPagedHistory = options.pageMode === 'turns' || options.pageMode === 'cursor';

    // A session whose context was cleared reads as one conversation: every
    // earlier part, each closed by its marker, then whatever has run since.
    const clearedSegments = sessionsDb.getClearedContextSegments(sessionId);
    let result: FetchHistoryResult;
    if (clearedSegments.length > 0) {
      const messages: NormalizedMessage[] = [];
      // Each segment is numbered from 0 by its own reader, so shift it past the
      // segments before it. Copying rather than renumbering in place matters:
      // the current segment's rows come from the history cache, which other
      // requests read too.
      let nextRowSeq = 0;
      const appendRows = (rows: NormalizedMessage[]) => {
        for (const [index, row] of rows.entries()) {
          const ownRowSeq = (row as HistoryRow).rowSeq;
          const rowSeq = nextRowSeq + (typeof ownRowSeq === 'number' ? ownRowSeq : index);
          messages.push({ ...row, rowSeq });
          nextRowSeq = rowSeq + 1;
        }
      };
      for (const segment of clearedSegments) {
        appendRows(await readClearedContextSegment(sessionId, provider, projectPath, segment));
      }

      // Nothing has run since the last clear until the next run announces its
      // provider session, and an explicit null usage says so — leaving it out
      // would let the client keep showing the cleared context's numbers.
      let tokenUsage: unknown = null;
      if (session.provider_session_id) {
        const current = await readCurrentContextHistory(session, null, 0);
        appendRows(current.messages);
        tokenUsage = current.tokenUsage;
      }

      // Turn pages are cut by `paginateHistoryByTurn` below, which needs the
      // whole conversation rather than a slice of it.
      const { page, hasMore } = sliceTailPage(
        messages,
        usesPagedHistory ? null : requestedLimit,
        usesPagedHistory ? 0 : Math.max(0, requestedOffset),
      );
      result = {
        messages: page,
        total: messages.length,
        hasMore,
        offset: requestedOffset,
        limit: requestedLimit,
        tokenUsage,
      };
    } else {
      result = await readCurrentContextHistory(
        session,
        usesPagedHistory ? null : requestedLimit,
        usesPagedHistory ? 0 : requestedOffset,
      );
    }

    // An unbounded read hands the whole transcript over in one payload. A
    // client that knows it cannot hold that much asks for a cap and gets a
    // refusal instead of an allocation it would die parsing.
    if (!usesPagedHistory && requestedLimit === null && options.maxBytes !== undefined) {
      assertHistoryWithinByteLimit(result.messages, options.maxBytes);
    }

    if (usesPagedHistory) {
      const paginate = options.pageMode === 'cursor' ? paginateHistoryByCursor : paginateHistoryByTurn;
      result = paginate({
        sessionId,
        history: result,
        byteBudget: options.byteBudget ?? 256 * 1024,
        cursor: options.cursor,
        seek: options.seek,
      });
    }

    return {
      ...result,
      messages: result.messages.map((message) => ({
        ...message,
        sessionId,
      })),
    };
  },

  /** Returns lightweight user-turn summaries without sending the full transcript to the client. */
  async fetchOutline(sessionId: string): Promise<SessionOutlineItem[]> {
    const history = await this.fetchHistory(sessionId, { limit: null, offset: 0 });
    return buildOutlineItems(history.messages);
  },

  /**
   * Reads what one agent of a workflow run did, for the card that opened it.
   *
   * Not found covers both a provider that spawns no workflow agents and a run
   * that left no transcript for this agent: either way there is nothing to
   * show, and the card says so in one line.
   */
  async readWorkflowAgentActivity(sessionId: string, runId: string, agentId: string): Promise<WorkflowAgentActivity> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    const activity = await sessions.readWorkflowAgentActivity?.(sessionId, runId, agentId);
    if (!activity) {
      throw new AppError(`Workflow agent "${agentId}" was not found.`, {
        code: 'WORKFLOW_AGENT_NOT_FOUND',
        statusCode: 404,
      });
    }

    return activity;
  },

  /**
   * Resolves one session (by app id, falling back to the provider-native id)
   * to its metadata plus the owning project.
   *
   * This backs deep links like `/session/:sessionId`: the frontend's paginated
   * project payloads only carry each project's first session page, so a
   * session opened directly by URL may not be present client-side at all —
   * this lookup is the authoritative way to learn which project owns it.
   */
  getSessionDetailsById(sessionId: string): SessionDetails {
    const session =
      sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const projectPath = session.project_path?.trim() ? session.project_path : null;
    const project = projectPath ? projectsDb.getProjectPath(projectPath) : null;

    return {
      sessionId: session.session_id,
      provider: session.provider as LLMProvider,
      summary: session.custom_name?.trim() || '',
      createdAt: session.created_at ?? null,
      updatedAt: session.updated_at ?? null,
      lastActivity: session.updated_at ?? session.created_at ?? null,
      isArchived: Boolean(session.isArchived),
      parentSessionId: session.parent_session_id ?? null,
      project: project && projectPath
        ? {
            projectId: project.project_id,
            path: projectPath,
            fullPath: projectPath,
            displayName: resolveProjectDisplayName(projectPath, project.custom_project_name),
            isStarred: Boolean(project.isStarred),
            isArchived: Boolean(project.isArchived),
          }
        : null,
    };
  },

  /**
   * Returns archived sessions with enough project metadata for the sidebar to
   * group, filter, open, and restore them without a per-row follow-up query.
   */
  listArchivedSessions(): ArchivedSessionListItem[] {
    const archivedSessions = sessionsDb.getArchivedSessions();
    const projectCache = new Map<string, ReturnType<typeof projectsDb.getProjectPath>>();

    return archivedSessions.map((session) => {
      const projectPath = session.project_path?.trim() ? session.project_path : null;
      let project = null;

      if (projectPath) {
        if (!projectCache.has(projectPath)) {
          projectCache.set(projectPath, projectsDb.getProjectPath(projectPath));
        }
        project = projectCache.get(projectPath) ?? null;
      }

      return {
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        projectId: project?.project_id ?? null,
        projectPath,
        projectDisplayName: resolveProjectDisplayName(projectPath, project?.custom_project_name),
        sessionTitle: session.custom_name?.trim() || session.session_id,
        createdAt: session.created_at ?? null,
        updatedAt: session.updated_at ?? null,
        lastActivity: session.updated_at ?? session.created_at ?? null,
        isProjectArchived: Boolean(project?.isArchived),
      };
    });
  },

  /**
   * Archives or permanently deletes one persisted session row by id.
   *
   * Soft-delete mirrors the project behavior by toggling `isArchived` so the
   * row disappears from active lists but remains restorable. Force-delete
   * optionally removes the transcript file before deleting the database row.
   */
  async deleteOrArchiveSessionById(
    sessionId: string,
    options: {
      force?: boolean;
      deletedFromDisk?: boolean;
    } = {},
  ): Promise<{ sessionId: string; action: 'archived' | 'deleted'; deletedFromDisk: boolean }> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (!options.force) {
      sessionsDb.updateSessionIsArchived(sessionId, true);
      return {
        sessionId,
        action: 'archived',
        deletedFromDisk: false,
      };
    }

    let removedFromDisk = false;
    // Providers that keep every session in one shared database (OpenCode,
    // ZCode) have no per-session transcript file, so their store has to be
    // pruned explicitly — otherwise the next scan re-indexes the session the
    // user just deleted, and it reappears in the sidebar.
    const synchronizer = (() => {
      try {
        return providerRegistry.resolveProvider(session.provider as LLMProvider).sessionSynchronizer;
      } catch {
        return undefined;
      }
    })();
    const prunesProviderStore = options.deletedFromDisk && Boolean(synchronizer?.deleteProviderSession);

    // Only the provider's own id can address its store. A null id means the
    // runtime never reported one, so the provider store cannot hold a row keyed
    // by this session and there is nothing to prune — the app row is deleted on
    // its own. Refusing the delete instead would strand app-created sessions
    // that never ran (they can never acquire an id) and abort a permanent-delete
    // batch on the first such row.
    const providerSessionId = session.provider_session_id;

    // A runtime that keeps its CLI process open across turns (TRAE CLI,
    // DSH) holds the transcript and its sidecars while the session lives.
    // Deleting the files underneath it leaves directories nothing in the app
    // can reach again, so release the conversation first. Best effort: a
    // runtime that cannot release must not block the row's deletion.
    if (options.deletedFromDisk) {
      try {
        const { runtime } = providerRegistry.resolveProvider(session.provider as LLMProvider);
        await runtime?.disposeSession?.(sessionId);
      } catch {
        // Already released, or the provider has no live conversation.
      }
    }

    if (options.deletedFromDisk) {
      // Every file the conversation has lived in, not just the one the row
      // points at now: editing a message on a provider that rewinds by
      // branching moves the session onto a copy and leaves the earlier
      // transcript behind. Deleting only the current one would leave the
      // replaced turns on disk, and unreachable through the app.
      let resolvedTranscriptPath = session.jsonl_path;
      if (!resolvedTranscriptPath && providerSessionId && session.project_path) {
        try {
          resolvedTranscriptPath = (await synchronizer?.resolveTranscriptPath?.(
            providerSessionId,
            session.project_path,
          )) ?? null;
        } catch {
          // Fall back to removing the database row when a provider has no resolver.
        }
      }
      const transcripts = [
        ...(resolvedTranscriptPath ? [resolvedTranscriptPath] : []),
        ...sessionsDb.getSupersededTranscriptPaths(sessionId),
      ];
      for (const transcript of transcripts) {
        removedFromDisk = (await removeFileIfExists(transcript)) || removedFromDisk;
        // The transcript is only half of some providers' on-disk session: the
        // sibling directory has to go too, or it outlives every row that could
        // have pointed at it.
        removedFromDisk = (await removeDirectoryBesideTranscript(transcript)) || removedFromDisk;
      }
    }

    // Runs before the app row is dropped so a failure leaves both sides intact
    // and the delete can be retried, instead of an app row that vanishes while
    // the provider store still holds the session for the next scan to re-index.
    if (prunesProviderStore && providerSessionId) {
      await synchronizer!.deleteProviderSession!(providerSessionId);
    }

    sessionsDb.clearSupersededProviderSessions(sessionId);
    const deleted = sessionsDb.deleteSessionById(sessionId);
    if (!deleted) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    return {
      sessionId,
      action: 'deleted',
      deletedFromDisk: removedFromDisk,
    };
  },

  /** Permanently removes archived sessions after validating the whole selected batch. */
  async permanentlyDeleteArchivedSessions(sessionIds: string[]): Promise<{ sessionIds: string[] }> {
    for (const sessionId of sessionIds) {
      const session = sessionsDb.getSessionById(sessionId);
      if (!session) {
        throw new AppError(`Session "${sessionId}" was not found.`, {
          code: 'SESSION_NOT_FOUND',
          statusCode: 404,
        });
      }
      if (!session.isArchived) {
        throw new AppError(`Session "${sessionId}" is not archived.`, {
          code: 'SESSION_NOT_ARCHIVED',
          statusCode: 409,
        });
      }
      if (session.project_path && projectsDb.getProjectPath(session.project_path)?.isArchived) {
        throw new AppError(`Session "${sessionId}" belongs to an archived project.`, {
          code: 'SESSION_PROJECT_ARCHIVED',
          statusCode: 409,
        });
      }
    }

    for (const sessionId of sessionIds) {
      await this.deleteOrArchiveSessionById(sessionId, { force: true, deletedFromDisk: true });
    }

    return { sessionIds };
  },

  /**
   * Restores one archived session back into the active sidebar lists.
   */
  restoreSessionById(sessionId: string): { sessionId: string; isArchived: false } {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    sessionsDb.updateSessionIsArchived(sessionId, false);
    return { sessionId, isArchived: false };
  },

  /**
   * Renames one session by id without requiring the caller to pass provider.
   */
  renameSessionById(sessionId: string, summary: string): { sessionId: string; summary: string } {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    sessionsDb.updateSessionCustomName(sessionId, summary);
    return { sessionId, summary };
  },
};
