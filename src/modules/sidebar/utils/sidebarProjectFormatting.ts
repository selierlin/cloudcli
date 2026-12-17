import type { TFunction } from 'i18next';

import type {
  LLMProvider,
  Project,
  ProjectSession,
  RecentConversationListItem,
  SessionWithProvider,
  SettingsProject,
} from '@/shared/types';

// Presentation data the sidebar derives from a session before rendering its row.
type SessionViewModel = {
  sessionName: string;
  sessionTime: string;
  messageCount: number;
};

const getCreatedTimestamp = (session: SessionWithProvider): string => {
  return String(session.createdAt || session.created_at || '');
};

const getUpdatedTimestamp = (session: SessionWithProvider): string => {
  return String(session.lastActivity || '');
};

const getSessionProvider = (session: ProjectSession): LLMProvider => {
  const provider = session.__provider ?? session.provider;
  return typeof provider === 'string' && provider.trim()
    ? provider as LLMProvider
    : 'claude';
};

const getSessionDate = (session: SessionWithProvider): Date => {
  return new Date(getUpdatedTimestamp(session) || getCreatedTimestamp(session) || 0);
};

const getSessionName = (session: SessionWithProvider, t: TFunction): string => {
  return session.summary || session.name || t('projects.newSession');
};

const getSessionTime = (session: SessionWithProvider): string => {
  return getUpdatedTimestamp(session) || getCreatedTimestamp(session);
};

export const createSessionViewModel = (
  session: SessionWithProvider,
  t: TFunction,
): SessionViewModel => ({
  sessionName: getSessionName(session, t),
  sessionTime: getSessionTime(session),
  messageCount: Number(session.messageCount || 0),
});

/**
 * Cached against the project object, not its id.
 *
 * Every sidebar render asks for each project's sessions, and this builds a new
 * array of new session objects. Without the cache the array is a different
 * reference each time, which is enough on its own to defeat the memo boundary
 * on every project and session row. `useProjectsState` always replaces a
 * project rather than mutating it, so a stale entry is unreachable: a changed
 * project is a different key.
 */
const sortedSessionsByProject = new WeakMap<Project, SessionWithProvider[]>();

export const getAllSessions = (project: Project): SessionWithProvider[] => {
  const cached = sortedSessionsByProject.get(project);
  if (cached) {
    return cached;
  }

  const sessions = (project.sessions || []).map((session) => ({
    ...session,
    __provider: getSessionProvider(session),
  })).sort(
    (a, b) => {
      if (Boolean(a.isPinned) !== Boolean(b.isPinned)) {
        return Number(Boolean(b.isPinned)) - Number(Boolean(a.isPinned));
      }

      return getSessionDate(b).getTime() - getSessionDate(a).getTime();
    },
  );

  sortedSessionsByProject.set(project, sessions);
  return sessions;
};

/**
 * The instant the sidebar sorts one project by.
 *
 * Takes the later of the project's persisted `lastActiveAt` and the newest
 * activity among its currently loaded sessions. The persisted value is the
 * durable one — it outlives deleting that session and is what a refetch returns
 * — while the loaded-session maximum lets a `session_upserted` event move the
 * project immediately, before the next refetch writes the same instant onto the
 * project row.
 */
const getProjectLastActivityMs = (project: Project): number => {
  const persistedMs = project.lastActiveAt ? Date.parse(project.lastActiveAt) : Number.NaN;
  const sessionsMs = getAllSessions(project).reduce((latest, session) => {
    const sessionMs = getSessionDate(session).getTime();
    return sessionMs > latest ? sessionMs : latest;
  }, 0);

  return Number.isNaN(persistedMs) ? sessionsMs : Math.max(persistedMs, sessionsMs);
};

/**
 * Orders the sidebar's project list: starred projects first, then by activity
 * instant descending. Name (then `projectId`) breaks ties so equal timestamps —
 * including a pair of never-active projects — cannot swap places between
 * renders. The activity instant comes from the project row, not from whichever
 * sessions happen to be loaded, so ordering survives session pagination and
 * deletion.
 */
export const sortProjects = (projects: Project[]): Project[] => {
  const sorted = [...projects];

  sorted.sort((projectA, projectB) => {
    const aStarred = Boolean(projectA.isStarred);
    const bStarred = Boolean(projectB.isStarred);

    if (aStarred !== bStarred) {
      return aStarred ? -1 : 1;
    }

    const activityDelta = getProjectLastActivityMs(projectB) - getProjectLastActivityMs(projectA);
    if (activityDelta !== 0) {
      return activityDelta;
    }

    const nameDelta = (projectA.displayName || projectA.projectId)
      .localeCompare(projectB.displayName || projectB.projectId);
    return nameDelta !== 0 ? nameDelta : projectA.projectId.localeCompare(projectB.projectId);
  });

  return sorted;
};

/** True when one project's display name or path contains the given pre-normalized search text. */
export const projectMatchesNameOrPath = (project: Project, normalizedSearch: string): boolean => {
  const displayName = (project.displayName || project.projectId).toLowerCase();
  // `project.path`/`fullPath` is the most useful search target now that the
  // folder-derived name is gone; fall back to displayName above.
  const searchPath = (project.path || project.fullPath || '').toLowerCase();
  return displayName.includes(normalizedSearch) || searchPath.includes(normalizedSearch);
};

/**
 * True when one loaded session's title or provider contains the given
 * pre-normalized (lowercased) search text. Only the already-loaded session
 * pages participate; transcripts are not searched.
 */
export const sessionMatchesSearchFilter = (
  session: SessionWithProvider,
  normalizedSearch: string,
): boolean => {
  if (!normalizedSearch) {
    return false;
  }

  const summary = session.summary || session.name || '';
  return summary.toLowerCase().includes(normalizedSearch)
    || getSessionProvider(session).toLowerCase().includes(normalizedSearch);
};

export const filterProjects = (projects: Project[], searchFilter: string): Project[] => {
  const normalizedSearch = searchFilter.trim().toLowerCase();
  if (!normalizedSearch) {
    return projects;
  }

  return projects.filter((project) => {
    if (projectMatchesNameOrPath(project, normalizedSearch)) {
      return true;
    }

    // A title word or provider name (claude/codex/workbuddy, …) in any loaded
    // session surfaces the owning project.
    return getAllSessions(project).some((session) => sessionMatchesSearchFilter(session, normalizedSearch));
  });
};

/**
 * Sessions of one project shown while a search is active. A project that
 * matched by name/path keeps its full session list; one that survived through
 * a session match shows only the matching sessions. With no query this returns
 * the full list.
 */
export const filterSessionsForProject = (
  project: Project,
  projectMatchedByNameOrPath: boolean,
  searchFilter: string,
): SessionWithProvider[] => {
  const normalizedSearch = searchFilter.trim().toLowerCase();
  if (!normalizedSearch || projectMatchedByNameOrPath) {
    return getAllSessions(project);
  }

  return getAllSessions(project).filter((session) => sessionMatchesSearchFilter(session, normalizedSearch));
};

// One top-level row of the sidebar's project tree: the session itself plus the
// sessions filed directly under it. Kept private — the row component reads it
// structurally and never needs to name the type.
type SessionTreeRow = {
  session: SessionWithProvider;
  children: SessionWithProvider[];
};

/**
 * Lays a flat, already-sorted session list out as one level of parent/child rows.
 *
 * Input order is preserved for both the roots and each sibling group, so the
 * existing pin-then-recency comparator (which produced the input) decides the
 * order within every level; pin never lifts a child out from under its parent.
 *
 * A session is nested only when its `parentSessionId` names a session that is
 * present in this list *and* is itself top-level. That single rule covers every
 * case where the parent is not shown — an unloaded page, an archived or deleted
 * parent, or a parent removed by the active search — by rendering the child as a
 * root instead. A session whose parent is itself a child is also shown at the
 * top level, matching the server's one-level rule.
 */
export const groupSessionsByParent = (sessions: SessionWithProvider[]): SessionTreeRow[] => {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const childrenByParentId = new Map<string, SessionWithProvider[]>();
  const roots: SessionWithProvider[] = [];

  for (const session of sessions) {
    const parentId = session.parentSessionId;
    const parent = parentId ? byId.get(parentId) : undefined;

    if (parent && !parent.parentSessionId) {
      const siblings = childrenByParentId.get(parent.id);
      if (siblings) {
        siblings.push(session);
      } else {
        childrenByParentId.set(parent.id, [session]);
      }
    } else {
      roots.push(session);
    }
  }

  return roots.map((session) => ({
    session,
    children: childrenByParentId.get(session.id) ?? [],
  }));
};

export const getTaskIndicatorStatus = (
  project: Project,
  mcpServerStatus: { hasMCPServer?: boolean; isConfigured?: boolean } | null,
) => {
  const projectConfigured = Boolean(project.taskmaster?.hasTaskmaster);
  const mcpConfigured = Boolean(mcpServerStatus?.hasMCPServer && mcpServerStatus?.isConfigured);

  if (projectConfigured && mcpConfigured) {
    return 'fully-configured';
  }

  if (projectConfigured) {
    return 'taskmaster-only';
  }

  if (mcpConfigured) {
    return 'mcp-only';
  }

  return 'not-configured';
};

/**
 * Overlays optimistic per-session pin flags on the fetched project list.
 *
 * Only projects that actually contain an overridden session are rebuilt, so
 * untouched projects keep their identity — and with it the
 * `sortedSessionsByProject` cache that keeps session-row memoization intact.
 * An empty override map returns the input unchanged.
 */
export const applyOptimisticSessionPinState = (
  projects: Project[],
  optimisticPins: ReadonlyMap<string, boolean>,
): Project[] => {
  if (optimisticPins.size === 0) {
    return projects;
  }

  return projects.map((project) => {
    const sessions = project.sessions;
    if (!sessions || sessions.length === 0) {
      return project;
    }

    let changed = false;
    const nextSessions = sessions.map((session) => {
      const optimisticPin = optimisticPins.get(session.id);
      if (optimisticPin === undefined) {
        return session;
      }
      if (Boolean(session.isPinned) === optimisticPin) {
        return session;
      }
      changed = true;
      return { ...session, isPinned: optimisticPin };
    });

    return changed ? { ...project, sessions: nextSessions } : project;
  });
};

/**
 * Overlays optimistic per-session parent links on the fetched project list.
 *
 * The tree is derived from `parentSessionId`, so previewing a move means
 * rewriting that field on the row before the refetch lands. Mirrors
 * `applyOptimisticSessionPinState`: only projects that actually contain an
 * overridden session are rebuilt, preserving the identity of every other
 * project (and the session-row memoization that depends on it). A `null` value
 * is a real override — it means "make this a root" — so presence in the map, not
 * truthiness, decides whether a row is touched.
 */
export const applyOptimisticSessionParentState = (
  projects: Project[],
  optimisticParents: ReadonlyMap<string, string | null>,
): Project[] => {
  if (optimisticParents.size === 0) {
    return projects;
  }

  return projects.map((project) => {
    const sessions = project.sessions;
    if (!sessions || sessions.length === 0) {
      return project;
    }

    let changed = false;
    const nextSessions = sessions.map((session) => {
      const optimisticParent = optimisticParents.get(session.id);
      if (optimisticParent === undefined) {
        return session;
      }
      if ((session.parentSessionId ?? null) === optimisticParent) {
        return session;
      }
      changed = true;
      return { ...session, parentSessionId: optimisticParent };
    });

    return changed ? { ...project, sessions: nextSessions } : project;
  });
};

/**
 * Flips one conversation to the requested pin state and stable-partitions the
 * list so pinned rows render above unpinned ones, mirroring the server's
 * recent-conversations ordering. Used to preview a pin before the refetch lands.
 * Returns the input unchanged when the session is not in the list.
 */
export const reorderRecentConversationsForPin = (
  conversations: RecentConversationListItem[],
  sessionId: string,
  isPinned: boolean,
): RecentConversationListItem[] => {
  if (!conversations.some((conversation) => conversation.sessionId === sessionId)) {
    return conversations;
  }

  const updated = conversations.map((conversation) =>
    conversation.sessionId === sessionId ? { ...conversation, isPinned } : conversation,
  );

  return [
    ...updated.filter((conversation) => conversation.isPinned),
    ...updated.filter((conversation) => !conversation.isPinned),
  ];
};

/**
 * Folds a just-created conversation into the feed, after the pinned block and
 * before the unpinned one, mirroring the server's `isPinned DESC` ordering — a
 * brand-new session is always unpinned. Used when a locally created or forked
 * session must appear without waiting for a refetch. Returns the input
 * unchanged when the row is already present, so a raced refetch cannot
 * duplicate it.
 */
export const foldConversationRow = (
  conversations: RecentConversationListItem[],
  row: RecentConversationListItem,
): RecentConversationListItem[] => {
  if (conversations.some((conversation) => conversation.sessionId === row.sessionId)) {
    return conversations;
  }

  return [
    ...conversations.filter((conversation) => conversation.isPinned),
    row,
    ...conversations.filter((conversation) => !conversation.isPinned),
  ];
};

export const normalizeProjectForSettings = (project: Project): SettingsProject => {
  const fallbackPath =
    typeof project.fullPath === 'string' && project.fullPath.length > 0
      ? project.fullPath
      : typeof project.path === 'string'
        ? project.path
        : '';

  // Legacy SettingsProject still expects a `name` field; use the projectId so
  // downstream consumers that rely on a stable identifier continue to work.
  return {
    name: project.projectId,
    displayName:
      typeof project.displayName === 'string' && project.displayName.trim().length > 0
        ? project.displayName
        : project.projectId,
    fullPath: fallbackPath,
    path:
      typeof project.path === 'string' && project.path.length > 0
        ? project.path
        : fallbackPath,
  };
};

/** Display names for the providers a session row can belong to. */
export const PROVIDER_LABELS: Record<LLMProvider, string> = {
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  dsh: 'DeepSeek Harness',
  workbuddy: 'WorkBuddy',
  pi: 'Pi',
  zcode: 'ZCode',
  omp: 'OMP',
  openclaw: 'OpenClaw',
  traecli: 'TRAE',
  antigravity: 'Antigravity',
};
