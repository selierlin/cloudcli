import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';

import { api } from '@/shared/api';
import { writeUserPreference } from '@/shared/userSettings';
import { usePaletteOps } from '@/modules/command-palette';
import type { ArchivedProjectListItem, ArchivedSessionListItem, BatchArchivedSessionDeleteConfirmation, BatchSessionArchiveConfirmation, ConversationProjectResult, ConversationSearchResults, CreatedConversationSignal, LLMProvider, Project, ProjectSession, RecentConversationListItem, SearchProgress, ActiveSidebarRename, PendingSidebarDeletion, SessionTitleSearchResult, SessionWithProvider, SidebarProjectRevealRequest, SidebarSearchMode } from '@/shared/types';
import {
  applyOptimisticSessionParentState,
  applyOptimisticSessionPinState,
  filterProjects,
  filterSessionsForProject,
  foldConversationRow,
  getAllSessions,
  projectMatchesNameOrPath,
  reorderRecentConversationsForPin,
  sortProjects,
} from '@/modules/sidebar/utils/sidebarProjectFormatting';
import {
  clearLegacyStarredProjectIds,
  readLegacyStarredProjectIds,
  readSidebarSearchMode,
} from '@/modules/sidebar/utils/sidebarStoredPreferences';


const EXPANDED_PROJECTS_STORAGE_KEY = 'cloudcli-expanded-projects';

/** Read browser-local project expansion, tolerating missing or invalid storage. */
function readExpandedProjects(): Set<string> | null {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(EXPANDED_PROJECTS_STORAGE_KEY) ?? 'null');
    return Array.isArray(saved)
      ? new Set(saved.filter((id): id is string => typeof id === 'string'))
      : null;
  } catch {
    return null;
  }
}

/** Milliseconds for ordering conversation rows; missing or unreadable instants sort last. */
function activityTimestamp(value: string | null | undefined): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

/** True when `candidate` is a readable instant later than `current`. */
function isNewerActivity(candidate: string, current: string | null | undefined): boolean {
  return activityTimestamp(candidate) > activityTimestamp(current);
}

type ArchivedSessionsApiPayload = {
  success?: boolean;
  data?: {
    sessions?: ArchivedSessionListItem[];
  };
};

type ArchivedProjectsApiPayload = {
  success?: boolean;
  data?: {
    projects?: ArchivedProjectListItem[];
  };
};

type RecentConversationsApiPayload = {
  success?: boolean;
  data?: {
    conversations?: RecentConversationListItem[];
    total?: number;
    hasMore?: boolean;
  };
};

type SidebarRefreshOptions = {
  /** Skips the backend's on-disk session rescan; safe for pure DB mutations. */
  skipSynchronization?: boolean;
};

type UseSidebarControllerArgs = {
  projects: Project[];
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  createdConversation: CreatedConversationSignal | null;
  activeSessions: ReadonlySet<string>;
  isLoading: boolean;
  isMobile: boolean;
  t: TFunction;
  onRefresh: (options?: SidebarRefreshOptions) => Promise<void> | void;
  onProjectSelect: (project: Project) => void;
  onSessionSelect: (session: ProjectSession) => void;
  onSessionDelete?: (sessionId: string) => void;
  onLoadMoreSessions?: (projectId: string) => Promise<void> | void;
  // `projectId` is the DB-assigned identifier; callbacks use that post-migration.
  onProjectDelete?: (projectId: string) => void;
  setCurrentProject: (project: Project) => void;
  setSidebarVisible: (visible: boolean) => void;
  sidebarVisible: boolean;
  keepProjectsExpanded?: boolean;
};

/** Used by Sidebar to coordinate project navigation, expansion and session actions. */
export function useSidebarController({
  projects,
  selectedProject,
  selectedSession,
  createdConversation,
  activeSessions,
  isLoading,
  isMobile,
  t,
  onRefresh,
  onProjectSelect,
  onSessionSelect,
  onSessionDelete,
  onLoadMoreSessions,
  onProjectDelete,
  setCurrentProject,
  setSidebarVisible,
  sidebarVisible,
  keepProjectsExpanded = false,
}: UseSidebarControllerArgs) {
  const paletteOps = usePaletteOps();
  // Remember whether a saved set existed before the first persistence effect.
  const restoredExpandedProjects = useRef<Set<string> | null>(null);
  // Project expansion is browser-local; the opt-in preference follows the user.
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(() => {
    restoredExpandedProjects.current = keepProjectsExpanded ? readExpandedProjects() : null;
    return restoredExpandedProjects.current ?? new Set();
  });
  // Detect preference hydration as well as a live toggle without overwriting saved groups.
  const previousKeepProjectsExpanded = useRef(keepProjectsExpanded);
  // Distinguish the initial restored selection from subsequent navigation.
  const selectionExpansion = useRef<{ seenSelection: boolean; projectId?: string }>({ seenSelection: false });
  useEffect(() => {
    const wasEnabled = previousKeepProjectsExpanded.current;
    previousKeepProjectsExpanded.current = keepProjectsExpanded;
    if (!keepProjectsExpanded) {
      if (wasEnabled && expandedProjects.size > 1) {
        const retainedId = selectedProject?.projectId && expandedProjects.has(selectedProject.projectId)
          ? selectedProject.projectId
          : [...expandedProjects][0];
        setExpandedProjects(new Set([retainedId]));
      }
      return;
    }
    if (!wasEnabled) {
      const saved = readExpandedProjects();
      restoredExpandedProjects.current = saved;
      if (saved) {
        setExpandedProjects(saved);
        return;
      }
    }
    try {
      localStorage.setItem(EXPANDED_PROJECTS_STORAGE_KEY, JSON.stringify([...expandedProjects]));
    } catch { /* Keep navigation working when browser storage is unavailable. */ }
  }, [expandedProjects, keepProjectsExpanded, selectedProject?.projectId]);
  // Running groups start expanded and remember manual collapses independently of Projects.
  const [collapsedRunningProjects, setCollapsedRunningProjects] = useState<Set<string>>(new Set());
  // Scroll-to-group handoff to SidebarProjectList, raised by locateSelectedProject.
  // The seq lets a second click on the same project scroll again after the user
  // has scrolled away in between; `null` means nothing is pending.
  const [revealProjectRequest, setRevealProjectRequest] = useState<SidebarProjectRevealRequest | null>(null);
  const revealProjectSeqRef = useRef(0);
  // The one rename the sidebar has open, as a single value so a project and a
  // session cannot both be mid-rename. See ActiveSidebarRename.
  const [activeRename, setActiveRename] = useState<ActiveSidebarRename | null>(null);
  const [showNewProject, setShowNewProject] = useState(false);
  const [initialSessionsLoaded, setInitialSessionsLoaded] = useState<Set<string>>(new Set());
  const [currentTime, setCurrentTime] = useState(new Date());
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [searchFilter, setSearchFilter] = useState('');
  const [deletingProjects, setDeletingProjects] = useState<Set<string>>(new Set());
  // The one delete confirmation the sidebar has open. One value because the
  // project and session dialogs are portalled at the same z-index and would
  // otherwise stack. See PendingSidebarDeletion.
  const [pendingDeletion, setPendingDeletion] = useState<PendingSidebarDeletion | null>(null);
  // Batch confirmations are single values for the same portalled-stacking reason
  // as pendingDeletion: at most one may be open at a time.
  const [batchSessionArchiveConfirmation, setBatchSessionArchiveConfirmation] =
    useState<BatchSessionArchiveConfirmation | null>(null);
  const [batchArchivedSessionDeleteConfirmation, setBatchArchivedSessionDeleteConfirmation] =
    useState<BatchArchivedSessionDeleteConfirmation | null>(null);
  const [showVersionModal, setShowVersionModal] = useState(false);
  const [searchMode, setSearchMode] = useState<SidebarSearchMode>(readSidebarSearchMode);
  const [conversationResults, setConversationResults] = useState<ConversationSearchResults | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const [searchProgress, setSearchProgress] = useState<SearchProgress | null>(null);
  const [archivedProjects, setArchivedProjects] = useState<ArchivedProjectListItem[]>([]);
  const [archivedSessions, setArchivedSessions] = useState<ArchivedSessionListItem[]>([]);
  const [isArchivedSessionsLoading, setIsArchivedSessionsLoading] = useState(false);
  const [recentConversations, setRecentConversations] = useState<RecentConversationListItem[]>([]);
  const [recentConversationsTotal, setRecentConversationsTotal] = useState(0);
  const [recentConversationsHasMore, setRecentConversationsHasMore] = useState(false);
  const [isRecentConversationsLoading, setIsRecentConversationsLoading] = useState(false);
  const [isLoadingMoreRecentConversations, setIsLoadingMoreRecentConversations] = useState(false);
  const [recentConversationsError, setRecentConversationsError] = useState(false);
  // Whether the recent conversations have been asked for and answered at least
  // once, with a list or with an error. Until then the empty list above says
  // nothing about which projects were used last.
  const [hasRecentConversationsSettled, setHasRecentConversationsSettled] = useState(false);
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState('');
  const [optimisticStarByProjectId, setOptimisticStarByProjectId] = useState<Map<string, boolean>>(new Map());
  const [optimisticPinBySessionId, setOptimisticPinBySessionId] = useState<Map<string, boolean>>(new Map());
  // Optimistic ownership links, keyed by the moved session. Each entry holds the
  // requested parent id (or null for "make it a root") until a refreshed payload
  // agrees, so a move previews instantly without rebuilding `project.sessions`.
  const [optimisticParentBySessionId, setOptimisticParentBySessionId] =
    useState<Map<string, string | null>>(new Map());
  const [loadingMoreProjects, setLoadingMoreProjects] = useState<Set<string>>(new Set());
  // The projects whose next session page is being fetched; `loadingMoreProjects`
  // only mirrors it for the button. A ref, because the click handler has to know
  // at once whether a load is running, and a flag set inside a state updater is
  // not set yet when read back: React may hold the updater until the next render.
  const projectIdsLoadingMoreSessionsRef = useRef<Set<string>>(new Set());
  const searchSeqRef = useRef(0);
  const recentConversationsSeqRef = useRef(0);
  const eventSourceRef = useRef<EventSource | null>(null);
  const starToggleSequenceByProjectRef = useRef<Map<string, number>>(new Map());
  const pinToggleSequenceBySessionRef = useRef<Map<string, number>>(new Map());
  const parentAssignSequenceBySessionRef = useRef<Map<string, number>>(new Map());
  const migrationStartedRef = useRef(false);
  // Session ids already folded into the Conversations feed from a local-create
  // signal, so a row that later leaves the feed (archived/deleted) is not
  // pushed back in by a re-run of the effect below.
  const insertedConversationIdsRef = useRef<Set<string>>(new Set());
  // A mirror of the feed's latest list, refreshed on every commit. Asking "is
  // this row already in the feed?" needs the *current* list rather than the one
  // captured when the caller was created: `forkSession` awaits a round trip
  // before folding, so its closure snapshot is stale by the time it runs.
  const recentConversationsRef = useRef(recentConversations);
  useEffect(() => {
    recentConversationsRef.current = recentConversations;
  }, [recentConversations]);
  const onRefreshRef = useRef(onRefresh);

  const isSidebarCollapsed = !isMobile && !sidebarVisible;
  const activeSessionIds = activeSessions;
  const runningSessionsCount = activeSessionIds.size;

  useEffect(() => {
    const timer = setInterval(() => {
      setCurrentTime(new Date());
    }, 60000);

    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    setInitialSessionsLoaded(new Set());
  }, [projects]);

  useEffect(() => {
    // Auto-expand the newly selected project. With the preference off this
    // collapses the rest, matching `toggleProject`'s accordion behavior so
    // cross-project navigation from the conversations view cannot accumulate
    // several expanded projects. With it on the selection is only added, so a
    // group the user opened stays open when another one is selected.
    // Depending on the full `selectedProject` object (or `selectedSession`)
    // causes websocket-driven list refreshes to re-open projects users
    // manually collapsed.
    const selectedProjectId = selectedProject?.projectId;
    if (selectionExpansion.current.projectId === selectedProjectId) return;
    const isInitialSelection = !selectionExpansion.current.seenSelection;
    selectionExpansion.current.projectId = selectedProjectId;
    if (!selectedProjectId) return;
    selectionExpansion.current.seenSelection = true;
    // A saved set is authoritative on reload, including an intentionally empty set.
    if (isInitialSelection && keepProjectsExpanded && restoredExpandedProjects.current !== null) return;

    setExpandedProjects((prev) => {
      // The preference-off branch keeps its original test: a projects-mode
      // search expands every match, so `prev` can hold several groups while the
      // accordion is still on, and selecting one of them must collapse the rest.
      if (prev.size === 1 && prev.has(selectedProjectId)) {
        return prev;
      }
      if (!keepProjectsExpanded) {
        return new Set([selectedProjectId]);
      }
      if (prev.has(selectedProjectId)) {
        return prev;
      }
      const next = new Set(prev);
      next.add(selectedProjectId);
      return next;
    });
  }, [selectedProject?.projectId, keepProjectsExpanded]);

  useEffect(() => {
    if (projects.length > 0 && !isLoading) {
      const loadedProjects = new Set<string>();
      projects.forEach((project) => {
        if (project.sessions && project.sessions.length >= 0) {
          loadedProjects.add(project.projectId);
        }
      });
      setInitialSessionsLoaded(loadedProjects);
    }
  }, [projects, isLoading]);

  useEffect(() => {
    onRefreshRef.current = onRefresh;
  }, [onRefresh]);

  const fetchArchivedSessions = useCallback(async () => {
    setIsArchivedSessionsLoading(true);

    try {
      const [archivedProjectsResponse, archivedSessionsResponse] = await Promise.all([
        api.archivedProjects(),
        api.getArchivedSessions(),
      ]);

      if (!archivedProjectsResponse.ok) {
        throw new Error(`Failed to load archived projects: ${archivedProjectsResponse.status}`);
      }

      if (!archivedSessionsResponse.ok) {
        throw new Error(`Failed to load archived sessions: ${archivedSessionsResponse.status}`);
      }

      const archivedProjectsPayload = (await archivedProjectsResponse.json()) as ArchivedProjectsApiPayload;
      const archivedSessionsPayload = (await archivedSessionsResponse.json()) as ArchivedSessionsApiPayload;
      const nextProjects = Array.isArray(archivedProjectsPayload.data?.projects) ? archivedProjectsPayload.data.projects : [];
      const archivedProjectIds = new Set(nextProjects.map((project) => project.projectId));
      const nextStandaloneSessions = Array.isArray(archivedSessionsPayload.data?.sessions)
        ? archivedSessionsPayload.data.sessions.filter((session) => !session.projectId || !archivedProjectIds.has(session.projectId))
        : [];

      setArchivedProjects(nextProjects);
      setArchivedSessions(nextStandaloneSessions);
    } catch (error) {
      console.error('[Sidebar] Failed to load archived sessions:', error);
    } finally {
      setIsArchivedSessionsLoading(false);
    }
  }, []);

  const fetchRecentConversationsPage = useCallback(async (offset: number, append: boolean) => {
    const requestSequence = ++recentConversationsSeqRef.current;
    if (append) {
      setIsLoadingMoreRecentConversations(true);
    } else {
      setIsRecentConversationsLoading(true);
    }
    setRecentConversationsError(false);

    try {
      const response = await api.recentConversations({ limit: 40, offset });
      if (!response.ok) {
        throw new Error(`Failed to load recent conversations: ${response.status}`);
      }

      const payload = (await response.json()) as RecentConversationsApiPayload;
      const conversations = Array.isArray(payload.data?.conversations)
        ? payload.data.conversations
        : [];

      if (requestSequence !== recentConversationsSeqRef.current) {
        return;
      }

      setRecentConversations((previous) => {
        if (!append) {
          return conversations;
        }

        const existingIds = new Set(previous.map((conversation) => conversation.sessionId));
        return [
          ...previous,
          ...conversations.filter((conversation) => !existingIds.has(conversation.sessionId)),
        ];
      });
      setRecentConversationsTotal(Number(payload.data?.total ?? conversations.length));
      setRecentConversationsHasMore(Boolean(payload.data?.hasMore));
    } catch (error) {
      if (requestSequence !== recentConversationsSeqRef.current) {
        return;
      }
      console.error('[Sidebar] Failed to load recent conversations:', error);
      setRecentConversationsError(true);
    } finally {
      if (requestSequence === recentConversationsSeqRef.current) {
        setIsRecentConversationsLoading(false);
        setIsLoadingMoreRecentConversations(false);
        setHasRecentConversationsSettled(true);
      }
    }
  }, []);

  const reloadRecentConversations = useCallback(() => {
    void fetchRecentConversationsPage(0, false);
  }, [fetchRecentConversationsPage]);

  const loadMoreRecentConversations = useCallback(() => {
    if (isLoadingMoreRecentConversations || !recentConversationsHasMore) {
      return;
    }
    void fetchRecentConversationsPage(recentConversations.length, true);
  }, [
    fetchRecentConversationsPage,
    isLoadingMoreRecentConversations,
    recentConversations.length,
    recentConversationsHasMore,
  ]);

  useEffect(() => {
    if (migrationStartedRef.current) {
      return;
    }

    const legacyStarredProjectIds = readLegacyStarredProjectIds();
    if (legacyStarredProjectIds.length === 0) {
      return;
    }

    migrationStartedRef.current = true;

    const migrateLegacyStars = async () => {
      try {
        await api.migrateLegacyProjectStars(legacyStarredProjectIds);
        await onRefreshRef.current();
      } catch (error) {
        console.error('[Sidebar] Failed to migrate legacy starred projects:', error);
      } finally {
        clearLegacyStarredProjectIds();
      }
    };

    void migrateLegacyStars();
  }, [onRefresh]);

  useEffect(() => {
    void fetchArchivedSessions();
  }, [fetchArchivedSessions]);

  useEffect(() => {
    if (searchMode !== 'conversations' || debouncedSearchQuery.length >= 2) {
      return;
    }

    reloadRecentConversations();
  }, [debouncedSearchQuery, reloadRecentConversations, searchMode]);

  // The Conversations list is a server-ordered snapshot fetched only when its
  // tab opens, while `projects` is patched in place by both header renames and
  // `session_upserted` events. Fold those title and activity changes into the
  // rows already loaded, or a running session would keep its old name and stay
  // frozen in place until a manual refresh refetched the feed. The loaded rows
  // are returned as-is when no session carries a different title or a newer
  // instant, so unrelated `projects` updates do not re-render the list, and an
  // empty summary never overwrites the id the server shows for an unnamed
  // session.
  const recentConversationsWithCurrentMetadata = useMemo(() => {
    if (recentConversations.length === 0) {
      return recentConversations;
    }

    // Trimmed, because that is how the server derives a row's `sessionTitle`.
    const summaryBySessionId = new Map<string, string>();
    const activityBySessionId = new Map<string, string>();
    for (const project of projects) {
      for (const session of project.sessions ?? []) {
        const summary = typeof session.summary === 'string' ? session.summary.trim() : '';
        if (summary) {
          summaryBySessionId.set(session.id, summary);
        }
        const lastActivity = typeof session.lastActivity === 'string' ? session.lastActivity : '';
        if (lastActivity && isNewerActivity(lastActivity, activityBySessionId.get(session.id))) {
          activityBySessionId.set(session.id, lastActivity);
        }
      }
    }

    let changed = false;
    const next = recentConversations.map((conversation) => {
      let row = conversation;
      const summary = summaryBySessionId.get(conversation.sessionId);
      if (summary !== undefined && summary !== row.sessionTitle) {
        row = { ...row, sessionTitle: summary };
      }
      // Only ever move an instant forward: a feed refetched moments ago can be
      // newer than the project page the event list was patched from.
      const lastActivity = activityBySessionId.get(conversation.sessionId);
      if (lastActivity !== undefined && isNewerActivity(lastActivity, row.lastActivity)) {
        row = { ...row, lastActivity };
      }
      if (row !== conversation) {
        changed = true;
      }
      return row;
    });

    if (!changed) {
      return recentConversations;
    }

    // Pinned rows stay on top and each section is ordered by newest activity,
    // mirroring the server's `isPinned DESC, updated_at DESC` order. The sort is
    // stable, so equal instants keep the server's tie order.
    return [...next].sort((rowA, rowB) => {
      if (Boolean(rowA.isPinned) !== Boolean(rowB.isPinned)) {
        return Number(Boolean(rowB.isPinned)) - Number(Boolean(rowA.isPinned));
      }
      return activityTimestamp(rowB.lastActivity) - activityTimestamp(rowA.lastActivity);
    });
  }, [projects, recentConversations]);

  // A locally created session is patched straight into `projects`, but the
  // Conversations feed is a separate paginated list fetched only on demand, so
  // the new row would otherwise wait for a refetch to appear. Fold it into the
  // feed state itself (not a derived overlay) so every state-backed affordance
  // — optimistic pin reorder, load-more offset, the total — sees it too. The
  // same fold is reused for a forked session, whose row the server's
  // `session_upserted` broadcast never delivers to this feed.
  const applyCreatedConversationRow = useCallback(
    (row: RecentConversationListItem) => {
      // One insert per session: the signal is already the "latest" one, and a
      // row that fell out of the feed (archived/deleted) must not be pushed
      // back. The id is claimed before the "already present" bail so a later
      // signal for a row a refetch already carried is still ignored.
      if (insertedConversationIdsRef.current.has(row.sessionId)) {
        return;
      }
      insertedConversationIdsRef.current.add(row.sessionId);
      // A refetch may have raced ahead of the signal and already carry the row;
      // bumping the total again would overcount it. The check reads the mirrored
      // list rather than a caller-supplied snapshot. Both updates then stay
      // outside any state updater: a `setState` nested in one is a side effect
      // the updater re-runs under React's development double-invoke, and the
      // total — a plain `total + 1`, with no bail of its own — would be counted
      // twice.
      if (recentConversationsRef.current.some((conversation) => conversation.sessionId === row.sessionId)) {
        return;
      }

      setRecentConversations((previous) => foldConversationRow(previous, row));
      setRecentConversationsTotal((total) => total + 1);
    },
    [],
  );

  useEffect(() => {
    if (!createdConversation) {
      return;
    }
    applyCreatedConversationRow(createdConversation.row);
  }, [applyCreatedConversationRow, createdConversation]);

  useEffect(() => {
    if (searchMode !== 'archived') {
      return;
    }

    // Refresh archive contents when the archived tab opens so restore actions
    // and background synchronizer updates are reflected without a full reload.
    void fetchArchivedSessions();
  }, [fetchArchivedSessions, searchMode]);

  useEffect(() => {
    setOptimisticStarByProjectId((previous) => {
      if (previous.size === 0) {
        return previous;
      }

      const next = new Map(previous);
      let changed = false;

      for (const [projectId, optimisticValue] of previous.entries()) {
        const project = projects.find((candidate) => candidate.projectId === projectId);
        if (!project) {
          next.delete(projectId);
          changed = true;
          continue;
        }

        if (Boolean(project.isStarred) === optimisticValue) {
          next.delete(projectId);
          changed = true;
        }
      }

      return changed ? next : previous;
    });
  }, [projects]);

  // Same reconciliation for optimistic session pins: an entry survives only
  // until the refreshed projects payload agrees with it. Sessions belong to a
  // single project, so the scan stops at the first owning project.
  useEffect(() => {
    setOptimisticPinBySessionId((previous) => {
      if (previous.size === 0) {
        return previous;
      }

      const next = new Map(previous);
      let changed = false;

      for (const [sessionId, optimisticPin] of previous.entries()) {
        let found = false;
        for (const project of projects) {
          const session = (project.sessions ?? []).find((candidate) => candidate.id === sessionId);
          if (session) {
            found = true;
            if (Boolean(session.isPinned) === optimisticPin) {
              next.delete(sessionId);
              changed = true;
            }
            break;
          }
        }

        // The session left the loaded list (archived/deleted/paged out); the
        // overlay no longer has a row to paint, so drop the stale entry.
        if (!found) {
          next.delete(sessionId);
          changed = true;
        }
      }

      return changed ? next : previous;
    });
  }, [projects]);

  // Debounce search text updates so both project filtering and conversation
  // SSE requests avoid running on every keypress.
  useEffect(() => {
    const timeout = setTimeout(() => {
      setDebouncedSearchQuery(searchFilter.trim());
    }, 300);

    return () => {
      clearTimeout(timeout);
    };
  }, [searchFilter]);

  // Debounced conversation search with SSE streaming
  useEffect(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }

    const query = debouncedSearchQuery;
    if (searchMode !== 'conversations' || query.length < 2) {
      searchSeqRef.current += 1;
      setConversationResults(null);
      setSearchProgress(null);
      setIsSearching(false);
      return;
    }

    setIsSearching(true);
    setConversationResults(null);
    setSearchProgress(null);
    const seq = ++searchSeqRef.current;

    if (seq !== searchSeqRef.current) {
      return;
    }

    const url = api.searchConversationsUrl(query);
    const es = new EventSource(url);
    eventSourceRef.current = es;

    const accumulated: ConversationProjectResult[] = [];
    let titleResults: SessionTitleSearchResult[] = [];
    let totalMatches = 0;

    es.addEventListener('title-results', (evt) => {
      if (seq !== searchSeqRef.current) { es.close(); return; }
      try {
        const data = JSON.parse(evt.data) as { titleResults: SessionTitleSearchResult[] };
        titleResults = Array.isArray(data.titleResults) ? data.titleResults : [];
        setConversationResults({
          results: [...accumulated],
          titleResults: [...titleResults],
          totalMatches,
          query,
        });
      } catch {
        // Ignore malformed SSE data
      }
    });

    es.addEventListener('result', (evt) => {
      if (seq !== searchSeqRef.current) { es.close(); return; }
      try {
        const data = JSON.parse(evt.data) as {
          projectResult: ConversationProjectResult;
          totalMatches: number;
          scannedProjects: number;
          totalProjects: number;
        };
        accumulated.push(data.projectResult);
        totalMatches = data.totalMatches;
        setConversationResults({
          results: [...accumulated],
          titleResults: [...titleResults],
          totalMatches,
          query,
        });
        setSearchProgress({ scannedProjects: data.scannedProjects, totalProjects: data.totalProjects });
      } catch {
        // Ignore malformed SSE data
      }
    });

    es.addEventListener('progress', (evt) => {
      if (seq !== searchSeqRef.current) { es.close(); return; }
      try {
        const data = JSON.parse(evt.data) as { totalMatches: number; scannedProjects: number; totalProjects: number };
        totalMatches = data.totalMatches;
        setSearchProgress({ scannedProjects: data.scannedProjects, totalProjects: data.totalProjects });
      } catch {
        // Ignore malformed SSE data
      }
    });

    es.addEventListener('done', () => {
      if (seq !== searchSeqRef.current) { es.close(); return; }
      es.close();
      eventSourceRef.current = null;
      setIsSearching(false);
      setSearchProgress(null);
      setConversationResults({
        results: [...accumulated],
        titleResults: [...titleResults],
        totalMatches,
        query,
      });
    });

    es.addEventListener('error', () => {
      if (seq !== searchSeqRef.current) { es.close(); return; }
      es.close();
      eventSourceRef.current = null;
      setIsSearching(false);
      setSearchProgress(null);
      setConversationResults({
        results: [...accumulated],
        titleResults: [...titleResults],
        totalMatches,
        query,
      });
    });

    return () => {
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
    };
  }, [debouncedSearchQuery, searchMode]);

  // All sidebar state keys (expanded, starred, loading, etc.) use the DB
  // `projectId` as their identifier after the migration.
  const toggleProject = useCallback(
    (projectId: string) => {
      if (searchMode === 'running') {
        setCollapsedRunningProjects((prev) => {
          const next = new Set(prev);
          if (!next.delete(projectId)) {
            next.add(projectId);
          }
          return next;
        });
        return;
      }

      setExpandedProjects((prev) => {
        const next = keepProjectsExpanded ? new Set(prev) : new Set<string>();
        if (prev.has(projectId)) {
          next.delete(projectId);
        } else {
          next.add(projectId);
        }
        return next;
      });
    },
    [searchMode, keepProjectsExpanded],
  );

  // One-click collapse of every open project group. With the preference on the
  // selection effect would immediately re-open the selected project, so the
  // selection ref is marked as current to suppress that re-expansion; the empty
  // set persists to storage through the same effect as manual toggles.
  const collapseAllProjects = useCallback(() => {
    if (selectedProject?.projectId) {
      selectionExpansion.current.projectId = selectedProject.projectId;
    }
    setExpandedProjects(new Set());
  }, [selectedProject?.projectId]);

  const isProjectExpanded = useCallback(
    (projectId: string) =>
      searchMode === 'running'
        ? !collapsedRunningProjects.has(projectId)
        : expandedProjects.has(projectId),
    [collapsedRunningProjects, expandedProjects, searchMode],
  );

  const handleSessionClick = useCallback(
    (session: SessionWithProvider, projectId: string) => {
      // Tag the session with its owning projectId so downstream handlers
      // can correlate it with the selectedProject in the app state.
      onSessionSelect({ ...session, __projectId: projectId });
    },
    [onSessionSelect],
  );

  const resolveProjectStarState = useCallback(
    (projectId: string): boolean => {
      if (optimisticStarByProjectId.has(projectId)) {
        return Boolean(optimisticStarByProjectId.get(projectId));
      }

      return projects.some((project) => project.projectId === projectId && Boolean(project.isStarred));
    },
    [optimisticStarByProjectId, projects],
  );

  const toggleStarProject = useCallback((projectId: string) => {
    const previousStarState = resolveProjectStarState(projectId);
    const optimisticStarState = !previousStarState;
    const latestSequence = (starToggleSequenceByProjectRef.current.get(projectId) ?? 0) + 1;
    starToggleSequenceByProjectRef.current.set(projectId, latestSequence);

    setOptimisticStarByProjectId((previous) => {
      const next = new Map(previous);
      next.set(projectId, optimisticStarState);
      return next;
    });

    const updateStar = async () => {
      try {
        const response = await api.toggleProjectStar(projectId);
        if (!response.ok) {
          const payload = (await response.json()) as { error?: string | { message?: string } };
          const errorPayload = payload.error;
          const message =
            typeof errorPayload === 'string'
              ? errorPayload
              : errorPayload && typeof errorPayload === 'object' && errorPayload.message
                ? errorPayload.message
                : t('messages.updateProjectError');
          throw new Error(message);
        }

        const payload = (await response.json()) as { isStarred?: boolean };
        const isLatestSequence = starToggleSequenceByProjectRef.current.get(projectId) === latestSequence;
        if (!isLatestSequence) {
          return;
        }

        setOptimisticStarByProjectId((previous) => {
          const next = new Map(previous);
          next.set(projectId, Boolean(payload.isStarred));
          return next;
        });
      } catch (error) {
        const isLatestSequence = starToggleSequenceByProjectRef.current.get(projectId) === latestSequence;
        if (!isLatestSequence) {
          return;
        }

        setOptimisticStarByProjectId((previous) => {
          const next = new Map(previous);
          next.set(projectId, previousStarState);
          return next;
        });
        console.error('[Sidebar] Failed to toggle project star:', error);
        alert(t('messages.updateProjectError'));
      }
    };

    void updateStar();
  }, [resolveProjectStarState, t]);

  const isProjectStarred = useCallback(
    (projectId: string) => resolveProjectStarState(projectId),
    [resolveProjectStarState],
  );

  const getProjectSessions = useCallback((project: Project) => getAllSessions(project), []);

  const loadMoreSessionsForProject = useCallback(async (projectId: string) => {
    if (!onLoadMoreSessions) {
      return;
    }

    // A second click before the button re-renders as disabled would fetch the
    // same page again.
    if (projectIdsLoadingMoreSessionsRef.current.has(projectId)) {
      return;
    }

    projectIdsLoadingMoreSessionsRef.current.add(projectId);
    setLoadingMoreProjects((previous) => {
      const next = new Set(previous);
      next.add(projectId);
      return next;
    });

    try {
      await onLoadMoreSessions(projectId);
    } catch (error) {
      console.error('[Sidebar] Failed to load more sessions:', error);
      alert(t('messages.refreshError'));
    } finally {
      projectIdsLoadingMoreSessionsRef.current.delete(projectId);
      setLoadingMoreProjects((previous) => {
        const next = new Set(previous);
        next.delete(projectId);
        return next;
      });
    }
  }, [onLoadMoreSessions, t]);

  const projectsWithResolvedStarState = useMemo(() => {
    if (optimisticStarByProjectId.size === 0) {
      return projects;
    }

    return projects.map((project) => {
      const optimisticStarState = optimisticStarByProjectId.get(project.projectId);
      if (optimisticStarState === undefined) {
        return project;
      }

      const currentStarState = Boolean(project.isStarred);
      if (currentStarState === optimisticStarState) {
        return project;
      }

      return {
        ...project,
        isStarred: optimisticStarState,
      };
    });
  }, [optimisticStarByProjectId, projects]);

  const projectsWithResolvedPinState = useMemo(
    () => applyOptimisticSessionPinState(projectsWithResolvedStarState, optimisticPinBySessionId),
    [optimisticPinBySessionId, projectsWithResolvedStarState],
  );

  const projectsWithResolvedParentState = useMemo(
    () => applyOptimisticSessionParentState(projectsWithResolvedPinState, optimisticParentBySessionId),
    [optimisticParentBySessionId, projectsWithResolvedPinState],
  );

  const sortedProjects = useMemo(
    () => sortProjects(projectsWithResolvedParentState),
    [projectsWithResolvedParentState],
  );

  const runningProjects = useMemo(() => {
    if (activeSessionIds.size === 0) {
      return [];
    }

    return sortedProjects.reduce<Project[]>((acc, project) => {
      const sessions = (project.sessions ?? []).filter((session) => activeSessionIds.has(String(session.id)));
      const runningCount = sessions.length;

      if (runningCount === 0) {
        return acc;
      }

      acc.push({
        ...project,
        sessions,
        sessionMeta: {
          ...project.sessionMeta,
          total: runningCount,
          hasMore: false,
        },
      });
      return acc;
    }, []);
  }, [activeSessionIds, sortedProjects]);

  const filteredProjects = useMemo(
    () => filterProjects(searchMode === 'running' ? runningProjects : sortedProjects, debouncedSearchQuery),
    [debouncedSearchQuery, runningProjects, searchMode, sortedProjects],
  );

  // The other half of the header's expand/collapse button. Only the groups the
  // active search left standing are opened, matching what is actually on screen.
  const expandAllProjects = useCallback(() => {
    setExpandedProjects(new Set(filteredProjects.map((project) => project.projectId)));
  }, [filteredProjects]);

  // One button for both directions: any open group means "collapse", none means
  // "expand". With the accordion preference off, expanding all is a temporary
  // peek that the next selection collapses again.
  const toggleAllProjects = useCallback(() => {
    if (expandedProjects.size > 0) {
      collapseAllProjects();
      return;
    }
    expandAllProjects();
  }, [collapseAllProjects, expandAllProjects, expandedProjects.size]);

  // Jumps back to the group holding the open session. A group the user
  // collapsed, or a search that filtered it out, otherwise leaves the session
  // running with nothing on screen pointing at it.
  const locateSelectedProject = useCallback(() => {
    const projectId = selectedProject?.projectId;
    if (!projectId) {
      return;
    }

    // The debounced query decides what the list shows, so it is what the
    // visibility check has to follow; a group the filter dropped has no element
    // to scroll to. Clearing both keeps the input and the list in step.
    if (!filteredProjects.some((project) => project.projectId === projectId)) {
      setSearchFilter('');
      setDebouncedSearchQuery('');
    }

    setExpandedProjects((previous) => {
      if (previous.has(projectId)) {
        return previous;
      }
      return keepProjectsExpanded ? new Set(previous).add(projectId) : new Set([projectId]);
    });

    revealProjectSeqRef.current += 1;
    setRevealProjectRequest({
      projectId,
      sessionId: selectedSession?.id ?? null,
      seq: revealProjectSeqRef.current,
    });
  }, [filteredProjects, keepProjectsExpanded, selectedProject?.projectId, selectedSession?.id]);

  // While a projects-mode search is active, expand every surviving project so
  // the narrowed session lists are visible without extra clicks.
  useEffect(() => {
    if (searchMode !== 'projects' || !debouncedSearchQuery) {
      return;
    }

    setExpandedProjects((previous) => {
      const next = new Set(previous);
      filteredProjects.forEach((project) => next.add(project.projectId));
      return next.size === previous.size ? previous : next;
    });
  }, [debouncedSearchQuery, filteredProjects, searchMode]);

  // Per-project narrowed session lists for the active search. Projects that
  // matched by name/path keep every loaded session; projects that survived
  // through a session match show only the matching sessions. Null when no
  // search is active, so the tree renders the full lists.
  const matchedSessionsByProjectId = useMemo(() => {
    const normalizedSearch = debouncedSearchQuery.trim().toLowerCase();
    if (!normalizedSearch || (searchMode !== 'projects' && searchMode !== 'running')) {
      return null;
    }

    const map = new Map<string, SessionWithProvider[]>();
    for (const project of filteredProjects) {
      map.set(
        project.projectId,
        filterSessionsForProject(
          project,
          projectMatchesNameOrPath(project, normalizedSearch),
          debouncedSearchQuery,
        ),
      );
    }
    return map;
  }, [debouncedSearchQuery, filteredProjects, searchMode]);

  const filteredArchivedSessions = useMemo(() => {
    const normalizedSearch = debouncedSearchQuery.trim().toLowerCase();
    if (!normalizedSearch) {
      return archivedSessions;
    }

    return archivedSessions.filter((session) => {
      const searchableFields = [
        session.sessionTitle,
        session.projectDisplayName,
        session.projectPath ?? '',
        session.provider,
        // Session ids are searchable so a pasted id finds archived sessions.
        session.sessionId,
      ];

      return searchableFields.some((value) => value.toLowerCase().includes(normalizedSearch));
    });
  }, [archivedSessions, debouncedSearchQuery]);

  const filteredArchivedProjects = useMemo(() => {
    const normalizedSearch = debouncedSearchQuery.trim().toLowerCase();
    if (!normalizedSearch) {
      return archivedProjects;
    }

    return archivedProjects.filter((project) => {
      const projectMatches = [
        project.displayName,
        project.fullPath || '',
      ].some((value) => value.toLowerCase().includes(normalizedSearch));

      if (projectMatches) {
        return true;
      }

      return getAllSessions(project).some((session) => {
        const sessionSummary =
          typeof session.summary === 'string' && session.summary.trim().length > 0
            ? session.summary
            : typeof session.name === 'string'
              ? session.name
              : '';

        return [
          sessionSummary,
          session.__provider,
          // Session ids are searchable so a pasted id finds archived sessions.
          session.id,
        ].some((value) => value.toLowerCase().includes(normalizedSearch));
      });
    });
  }, [archivedProjects, debouncedSearchQuery]);

  // Keyed by projectId so the rename survives display-name mutations that arrive
  // while the input is open.
  const startEditingProject = useCallback((project: Project) => {
    setActiveRename({ target: 'project', id: project.projectId, draft: project.displayName });
  }, []);

  const startEditingSession = useCallback(
    (projectId: string, sessionId: string, initialName: string) => {
      setActiveRename({ target: 'session', id: sessionId, projectId, draft: initialName });
    },
    [],
  );

  const updateRenameDraft = useCallback((draft: string) => {
    setActiveRename((previous) => (previous ? { ...previous, draft } : previous));
  }, []);

  const cancelRename = useCallback(() => {
    setActiveRename(null);
  }, []);

  const saveProjectName = useCallback(
    // `projectId` is the DB primary key; the rename API resolves the path
    // through the `projects` table before writing the new display name.
    async (projectId: string, nextName: string) => {
      try {
        const response = await api.renameProject(projectId, nextName);
        if (response.ok) {
          await paletteOps.refreshProjects();
        } else {
          console.error('Failed to rename project');
        }
      } catch (error) {
        console.error('Error renaming project:', error);
      } finally {
        setActiveRename(null);
      }
    },
    [paletteOps],
  );

  const showDeleteSessionConfirmation = useCallback(
    (sessionId: string, sessionTitle: string) => {
      setPendingDeletion({ kind: 'session', sessionId, sessionTitle });
    },
    [],
  );

  // Shared by archive and permanent delete: the server takes the same route for
  // both, and either way the session leaves the active lists.
  const removeSession = useCallback(async (sessionId: string, hardDelete: boolean) => {
    try {
      const response = await api.deleteSession(sessionId, hardDelete);

      if (response.ok) {
        onSessionDelete?.(sessionId);
        // A deleted session must also leave the frozen conversation-search
        // results, otherwise the row lingers with a stale archived badge until
        // the next query.
        setConversationResults((previous) => {
          if (!previous) {
            return previous;
          }
          return {
            ...previous,
            titleResults: previous.titleResults.filter((result) => result.sessionId !== sessionId),
            results: previous.results
              .map((project) => ({
                ...project,
                sessions: project.sessions.filter((session) => session.sessionId !== sessionId),
              }))
              .filter((project) => project.sessions.length > 0),
          };
        });
        // Same gap as rename: nothing refetched the recents feed, so the row the
        // user just archived stayed in the list. Archiving keeps the session, so
        // only the non-archived total moves.
        setRecentConversations((previous) => {
          const remaining = previous.filter((conversation) => conversation.sessionId !== sessionId);
          if (remaining.length !== previous.length) {
            setRecentConversationsTotal((total) => Math.max(0, total - 1));
          }
          return remaining;
        });
        await fetchArchivedSessions();
        // Reload so a deleted/archived conversation leaves the Recent
        // conversations list immediately instead of lingering until refresh.
        reloadRecentConversations();
      } else {
        const errorText = await response.text();
        console.error(`[Sidebar] Failed to ${hardDelete ? 'delete' : 'archive'} session:`, {
          status: response.status,
          error: errorText,
        });
        alert(hardDelete
          ? t('messages.deleteSessionFailed')
          : t('messages.archiveSessionFailed', 'Failed to archive session. Please try again.'));
      }
    } catch (error) {
      console.error(`[Sidebar] Error ${hardDelete ? 'deleting' : 'archiving'} session:`, error);
      alert(hardDelete
        ? t('messages.deleteSessionError')
        : t('messages.archiveSessionError', 'Error archiving session. Please try again.'));
    }
  }, [fetchArchivedSessions, onSessionDelete, reloadRecentConversations, t]);

  // Archiving is reversible from the archive list, so it skips the confirmation
  // that guards a permanent delete.
  const archiveSession = useCallback((sessionId: string) => {
    void removeSession(sessionId, false);
  }, [removeSession]);

  const confirmDeleteSession = useCallback(async () => {
    if (pendingDeletion?.kind !== 'session') {
      return;
    }

    const { sessionId } = pendingDeletion;
    setPendingDeletion(null);
    await removeSession(sessionId, true);
  }, [pendingDeletion, removeSession]);

  const requestProjectDelete = useCallback(
    (project: Project) => {
      setPendingDeletion({
        kind: 'project',
        project,
        sessionCount: getProjectSessions(project).length,
      });
    },
    [getProjectSessions],
  );

  const confirmDeleteProject = useCallback(async (deleteData = false) => {
    if (pendingDeletion?.kind !== 'project') {
      return;
    }

    const { project } = pendingDeletion;

    setPendingDeletion(null);
    // Track in-flight deletes by projectId so the UI can disable actions
    // even if the project object is rebuilt while the request is flying.
    setDeletingProjects((prev) => new Set([...prev, project.projectId]));

    try {
      const response = await api.deleteProject(project.projectId, deleteData);

      if (response.ok) {
        onProjectDelete?.(project.projectId);
      } else {
        const data = (await response.json()) as { error?: string | { message?: string } };
        const err = data.error;
        const message =
          typeof err === 'string' ? err : err && typeof err === 'object' && err.message ? err.message : t('messages.deleteProjectFailed');
        alert(message);
      }
    } catch (error) {
      console.error('Error deleting project:', error);
      alert(t('messages.deleteProjectError'));
    } finally {
      setDeletingProjects((prev) => {
        const next = new Set(prev);
        next.delete(project.projectId);
        return next;
      });
    }
  }, [pendingDeletion, onProjectDelete, t]);

  // Opens the archive confirmation for a manage-mode selection. Running sessions
  // are filtered out up front so the dialog never offers to archive them.
  const showBatchSessionArchiveConfirmation = useCallback(
    (sessionIds: string[], onCompleted: (archivedSessionIds: string[]) => void) => {
      const uniqueSessionIds = [...new Set(sessionIds)]
        .filter((sessionId) => !activeSessions.has(sessionId));
      if (uniqueSessionIds.length === 0) {
        return;
      }

      setBatchSessionArchiveConfirmation({
        sessionIds: uniqueSessionIds,
        onCompleted,
      });
    },
    [activeSessions],
  );

  const confirmBatchSessionArchive = useCallback(async () => {
    if (!batchSessionArchiveConfirmation) {
      return;
    }

    const { sessionIds, onCompleted } = batchSessionArchiveConfirmation;
    setBatchSessionArchiveConfirmation(null);

    const archiveableSessionIds = sessionIds.filter((sessionId) => !activeSessions.has(sessionId));
    if (archiveableSessionIds.length === 0) {
      alert(t('messages.batchArchiveNoLongerAvailable'));
      return;
    }

    const results = await Promise.allSettled(
      archiveableSessionIds.map(async (sessionId) => {
        const response = await api.deleteSession(sessionId);
        if (!response.ok) {
          throw new Error(`Failed to archive session ${sessionId}: ${response.status}`);
        }
        return sessionId;
      }),
    );
    const archivedSessionIds = results
      .filter((result): result is PromiseFulfilledResult<string> => result.status === 'fulfilled')
      .map((result) => result.value);

    archivedSessionIds.forEach((sessionId) => onSessionDelete?.(sessionId));
    onCompleted(archivedSessionIds);

    if (archivedSessionIds.length > 0) {
      await fetchArchivedSessions();
      reloadRecentConversations();
    }

    if (archivedSessionIds.length !== sessionIds.length) {
      alert(t('messages.batchArchivePartialFailure', {
        archived: archivedSessionIds.length,
        total: sessionIds.length,
      }));
    }
  }, [activeSessions, batchSessionArchiveConfirmation, fetchArchivedSessions, onSessionDelete, reloadRecentConversations, t]);

  // The second action of the same dialog: the selection goes for good instead of
  // into the archive list. Same shape as the archive path, so a partial failure
  // leaves the ids that did not go in the caller's selection for a retry.
  const confirmBatchSessionDelete = useCallback(async () => {
    if (!batchSessionArchiveConfirmation) {
      return;
    }

    const { sessionIds, onCompleted } = batchSessionArchiveConfirmation;
    setBatchSessionArchiveConfirmation(null);

    const deletableSessionIds = sessionIds.filter((sessionId) => !activeSessions.has(sessionId));
    if (deletableSessionIds.length === 0) {
      alert(t('messages.batchDeleteNoLongerAvailable'));
      return;
    }

    const results = await Promise.allSettled(
      deletableSessionIds.map(async (sessionId) => {
        const response = await api.deleteSession(sessionId, true);
        if (!response.ok) {
          throw new Error(`Failed to delete session ${sessionId}: ${response.status}`);
        }
        return sessionId;
      }),
    );
    const deletedSessionIds = results
      .filter((result): result is PromiseFulfilledResult<string> => result.status === 'fulfilled')
      .map((result) => result.value);

    deletedSessionIds.forEach((sessionId) => onSessionDelete?.(sessionId));
    onCompleted(deletedSessionIds);

    if (deletedSessionIds.length > 0) {
      await fetchArchivedSessions();
      reloadRecentConversations();
    }

    if (deletedSessionIds.length !== sessionIds.length) {
      alert(t('messages.batchDeletePartialFailure', {
        deleted: deletedSessionIds.length,
        total: sessionIds.length,
      }));
    }
  }, [activeSessions, batchSessionArchiveConfirmation, fetchArchivedSessions, onSessionDelete, reloadRecentConversations, t]);

  const showBatchArchivedSessionDeleteConfirmation = useCallback(
    (sessionIds: string[], onCompleted: (deletedSessionIds: string[]) => void) => {
      const uniqueSessionIds = [...new Set(sessionIds)];
      if (uniqueSessionIds.length === 0) {
        return;
      }

      setBatchArchivedSessionDeleteConfirmation({
        sessionIds: uniqueSessionIds,
        onCompleted,
      });
    },
    [],
  );

  const confirmBatchArchivedSessionDelete = useCallback(async () => {
    if (!batchArchivedSessionDeleteConfirmation) {
      return;
    }

    const { sessionIds, onCompleted } = batchArchivedSessionDeleteConfirmation;
    setBatchArchivedSessionDeleteConfirmation(null);

    try {
      const response = await api.permanentlyDeleteArchivedSessions(sessionIds);
      if (!response.ok) {
        console.error('[Sidebar] Failed to permanently delete archived sessions:', response.status);
        alert(t('messages.batchPermanentDeleteFailed'));
        return;
      }

      const payload = await response.json() as { data?: { sessionIds?: string[] } };
      const deletedSessionIds = payload.data?.sessionIds ?? sessionIds;
      deletedSessionIds.forEach((sessionId) => onSessionDelete?.(sessionId));
      onCompleted(deletedSessionIds);
      await fetchArchivedSessions();
    } catch (error) {
      console.error('[Sidebar] Error permanently deleting archived sessions:', error);
      alert(t('messages.batchPermanentDeleteError'));
    }
  }, [batchArchivedSessionDeleteConfirmation, fetchArchivedSessions, onSessionDelete, t]);

  const handleProjectSelect = useCallback(
    (project: Project) => {
      onProjectSelect(project);
      setCurrentProject(project);
    },
    [onProjectSelect, setCurrentProject],
  );

  const openArchivedSession = useCallback((session: ArchivedSessionListItem) => {
    const activeProject = session.projectId
      ? projects.find((candidate) => candidate.projectId === session.projectId)
      : null;
    const archivedProject = session.projectId
      ? archivedProjects.find((candidate) => candidate.projectId === session.projectId)
      : null;
    const matchingProject = activeProject ?? archivedProject ?? null;
    const sessionPayload: ProjectSession = {
      id: session.sessionId,
      summary: session.sessionTitle,
      __provider: session.provider,
      __projectId: matchingProject?.projectId ?? session.projectId ?? undefined,
    };

    // Archived sessions still need a selected project context. Active projects
    // come from the normal sidebar list, while archived-project sessions resolve
    // through the archive payload loaded by this controller.
    if (matchingProject) {
      handleProjectSelect(matchingProject);
    }

    onSessionSelect(sessionPayload);
  }, [archivedProjects, handleProjectSelect, onSessionSelect, projects]);

  const restoreArchivedProject = useCallback(async (projectId: string) => {
    try {
      const response = await api.restoreProject(projectId);
      if (!response.ok) {
        const errorText = await response.text();
        console.error('[Sidebar] Failed to restore project:', {
          status: response.status,
          error: errorText,
        });
        alert(t('messages.restoreProjectFailed', 'Failed to restore project. Please try again.'));
        return;
      }

      await Promise.all([
        Promise.resolve(onRefresh()),
        fetchArchivedSessions(),
      ]);
    } catch (error) {
      console.error('[Sidebar] Error restoring project:', error);
      alert(t('messages.restoreProjectError', 'Error restoring project. Please try again.'));
    }
  }, [fetchArchivedSessions, onRefresh, t]);

  const restoreArchivedSession = useCallback(async (sessionId: string) => {
    try {
      const response = await api.restoreSession(sessionId);
      if (!response.ok) {
        const errorText = await response.text();
        console.error('[Sidebar] Failed to restore session:', {
          status: response.status,
          error: errorText,
        });
        alert(t('messages.restoreSessionFailed', 'Failed to restore session. Please try again.'));
        return;
      }

      await Promise.all([
        Promise.resolve(onRefresh()),
        fetchArchivedSessions(),
      ]);
    } catch (error) {
      console.error('[Sidebar] Error restoring session:', error);
      alert(t('messages.restoreSessionError', 'Error restoring session. Please try again.'));
    }
  }, [fetchArchivedSessions, onRefresh, t]);

  const refreshProjects = useCallback(async () => {
    setIsRefreshing(true);
    try {
      await Promise.all([
        Promise.resolve(onRefresh()),
        fetchArchivedSessions(),
        searchMode === 'conversations'
          ? fetchRecentConversationsPage(0, false)
          : Promise.resolve(),
      ]);
    } finally {
      setIsRefreshing(false);
    }
  }, [fetchArchivedSessions, fetchRecentConversationsPage, onRefresh, searchMode]);

  const updateSessionSummary = useCallback(
    // `_projectId` and `_provider` are preserved for compatibility with
    // existing sidebar callback signatures; backend rename only needs sessionId.
    async (_projectId: string, sessionId: string, summary: string, _provider: LLMProvider) => {
      const trimmed = summary.trim();
      if (!trimmed) {
        setActiveRename(null);
        return;
      }
      try {
        const response = await api.renameSession(sessionId, trimmed);
        if (response.ok) {
          // onRefresh reloads projects, not the recents feed, so a row renamed
          // from the Conversations list kept its old title until the next fetch.
          // Patching in place also preserves the pages already loaded past the
          // first, which refetching page zero would discard.
          setRecentConversations((previous) => previous.map((conversation) => (
            conversation.sessionId === sessionId
              ? { ...conversation, sessionTitle: trimmed }
              : conversation
          )));
          await onRefresh();
        } else {
          console.error('[Sidebar] Failed to rename session:', response.status);
          alert(t('messages.renameSessionFailed'));
        }
      } catch (error) {
        console.error('[Sidebar] Error renaming session:', error);
        alert(t('messages.renameSessionError'));
      } finally {
        setActiveRename(null);
      }
    },
    [onRefresh, t],
  );

  /**
   * Branches a session and opens the copy.
   *
   * The new row arrives over the websocket as a `session_upserted`, so nothing
   * is refetched here — the sidebar already has it by the time this navigates.
   */
  const forkSession = useCallback(
    async (session: SessionWithProvider) => {
      try {
        const response = await api.forkSession(session.id);
        const payload = await response.json();
        const forkedSessionId = payload?.data?.sessionId;
        if (!response.ok || typeof forkedSessionId !== 'string') {
          throw new Error(payload?.message || `HTTP ${response.status}`);
        }

        // The fork's tree row arrives over the websocket, but that broadcast
        // never reaches the separate Conversations feed, so fold the new row in
        // here. Its owning project is resolved from the tree session, falling
        // back to the id the row was rendered with.
        const owner = projects.find((project) =>
          (project.sessions ?? []).some((candidate) => candidate.id === session.id))
          ?? projects.find((project) => project.projectId === session.__projectId);
        if (owner) {
          applyCreatedConversationRow({
            sessionId: forkedSessionId,
            provider: session.__provider,
            projectId: owner.projectId,
            projectDisplayName: owner.displayName,
            sessionTitle: (payload?.data?.sessionName ?? '').trim() || forkedSessionId,
            lastActivity: new Date().toISOString(),
            isPinned: false,
            // The fork is filed under the session it branched from, so the row
            // draws its reference line before the next feed refetch.
            parentSessionId: session.id,
            parentTitle: session.summary?.trim() || session.name?.trim() || null,
          });
        }

        onSessionSelect({
          id: forkedSessionId,
          summary: payload.data.sessionName,
          __provider: session.__provider,
          __projectId: session.__projectId,
        } as ProjectSession);
      } catch (error) {
        console.error('[Sidebar] Error forking session:', error);
        alert(t('messages.forkSessionError'));
      }
    },
    [applyCreatedConversationRow, onSessionSelect, projects, t],
  );

  const updateSessionPinned = useCallback(
    async (sessionId: string, isPinned: boolean) => {
      const latestSequence = (pinToggleSequenceBySessionRef.current.get(sessionId) ?? 0) + 1;
      pinToggleSequenceBySessionRef.current.set(sessionId, latestSequence);

      // Preview the result immediately instead of waiting out the refresh
      // round trip: flip the project-tree session and regroup the recent feed.
      // A quiet skip-sync refresh reconciles with the server in the background.
      setOptimisticPinBySessionId((previous) => {
        const next = new Map(previous);
        next.set(sessionId, isPinned);
        return next;
      });
      setRecentConversations((previous) =>
        reorderRecentConversationsForPin(previous, sessionId, isPinned),
      );

      try {
        const response = await api.setSessionPinned(sessionId, isPinned);
        if (!response.ok) {
          throw new Error(`Failed to update pin state: ${response.status}`);
        }

        const isLatestSequence = pinToggleSequenceBySessionRef.current.get(sessionId) === latestSequence;
        if (!isLatestSequence) {
          return;
        }

        // Pinning only touches a DB flag — no transcript is written — so the
        // reconciling refresh can skip the backend's on-disk session rescan.
        await Promise.resolve(onRefresh({ skipSynchronization: true }));
        reloadRecentConversations();
      } catch (error) {
        const isLatestSequence = pinToggleSequenceBySessionRef.current.get(sessionId) === latestSequence;
        if (!isLatestSequence) {
          return;
        }

        // Drop the optimistic preview and let a quiet refresh restore whatever
        // the server actually persisted.
        setOptimisticPinBySessionId((previous) => {
          if (!previous.has(sessionId)) {
            return previous;
          }
          const next = new Map(previous);
          next.delete(sessionId);
          return next;
        });
        void onRefresh({ skipSynchronization: true });
        reloadRecentConversations();
        console.error('[Sidebar] Error updating session pin:', error);
        alert(t('messages.updateSessionPinError'));
      }
    },
    [onRefresh, reloadRecentConversations, t],
  );

  const updateSessionParent = useCallback(
    async (sessionId: string, parentSessionId: string | null) => {
      const latestSequence = (parentAssignSequenceBySessionRef.current.get(sessionId) ?? 0) + 1;
      parentAssignSequenceBySessionRef.current.set(sessionId, latestSequence);

      // Preview the move in the tree before the round trip; the follow-up
      // skip-sync refresh reconciles and then clears the overlay once the
      // server payload agrees.
      setOptimisticParentBySessionId((previous) => {
        const next = new Map(previous);
        next.set(sessionId, parentSessionId);
        return next;
      });

      try {
        const response = await api.setSessionParent(sessionId, parentSessionId);
        if (!response.ok) {
          throw new Error(`Failed to update session parent: ${response.status}`);
        }

        if (parentAssignSequenceBySessionRef.current.get(sessionId) !== latestSequence) {
          return;
        }

        // Filing a session writes only its ownership column — no transcript
        // changes — so the refresh can skip the on-disk session rescan. The
        // refreshed payload now carries the server's answer, so the preview is
        // dropped instead of being reconciled against it. onRefresh reloads
        // projects but not the recents feed, whose rows also show the
        // parent reference line — reload it to match.
        await Promise.resolve(onRefresh({ skipSynchronization: true }));
        reloadRecentConversations();
        if (parentAssignSequenceBySessionRef.current.get(sessionId) === latestSequence) {
          setOptimisticParentBySessionId((previous) => {
            if (!previous.has(sessionId)) {
              return previous;
            }
            const next = new Map(previous);
            next.delete(sessionId);
            return next;
          });
        }
      } catch (error) {
        if (parentAssignSequenceBySessionRef.current.get(sessionId) !== latestSequence) {
          return;
        }

        // Drop the optimistic preview and let a quiet refresh restore whatever
        // the server actually persisted (a rejected move never took effect).
        setOptimisticParentBySessionId((previous) => {
          if (!previous.has(sessionId)) {
            return previous;
          }
          const next = new Map(previous);
          next.delete(sessionId);
          return next;
        });
        void onRefresh({ skipSynchronization: true });
        reloadRecentConversations();
        console.error('[Sidebar] Error updating session parent:', error);
        alert(t('messages.updateSessionParentError'));
      }
    },
    [onRefresh, reloadRecentConversations, t],
  );

  const collapseSidebar = useCallback(() => {
    setSidebarVisible(false);
  }, [setSidebarVisible]);

  const expandSidebar = useCallback(() => {
    setSidebarVisible(true);
  }, [setSidebarVisible]);

  const changeSearchMode = useCallback((mode: SidebarSearchMode) => {
    setSearchMode(mode);
    writeUserPreference('sidebarSearchMode', mode);
  }, []);

  return {
    isSidebarCollapsed,
    isProjectExpanded,
    activeRename,
    showNewProject,
    initialSessionsLoaded,
    currentTime,
    isRefreshing,
    searchFilter,
    deletingProjects,
    loadingMoreProjects,
    pendingDeletion,
    batchSessionArchiveConfirmation,
    batchArchivedSessionDeleteConfirmation,
    showVersionModal,
    filteredProjects,
    sortedProjects,
    runningSessionsCount,
    archivedProjects: filteredArchivedProjects,
    archivedSessions: filteredArchivedSessions,
    archivedSessionsCount: archivedProjects.length + archivedSessions.length,
    isArchivedSessionsLoading,
    recentConversations: recentConversationsWithCurrentMetadata,
    recentConversationsTotal,
    recentConversationsHasMore,
    isRecentConversationsLoading,
    isLoadingMoreRecentConversations,
    recentConversationsError,
    hasRecentConversationsSettled,
    reloadRecentConversations,
    loadMoreRecentConversations,
    toggleProject,
    collapseAllProjects,
    toggleAllProjects,
    locateSelectedProject,
    revealProjectRequest,
    expandedProjectsCount: expandedProjects.size,
    handleSessionClick,
    forkSession,
    updateSessionPinned,
    updateSessionParent,
    toggleStarProject,
    isProjectStarred,
    getProjectSessions,
    loadMoreSessionsForProject,
    startEditingProject,
    startEditingSession,
    updateRenameDraft,
    cancelRename,
    saveProjectName,
    showDeleteSessionConfirmation,
    archiveSession,
    confirmDeleteSession,
    requestProjectDelete,
    confirmDeleteProject,
    showBatchSessionArchiveConfirmation,
    confirmBatchSessionArchive,
    confirmBatchSessionDelete,
    cancelBatchSessionArchive: () => setBatchSessionArchiveConfirmation(null),
    showBatchArchivedSessionDeleteConfirmation,
    confirmBatchArchivedSessionDelete,
    cancelBatchArchivedSessionDelete: () => setBatchArchivedSessionDeleteConfirmation(null),
    handleProjectSelect,
    openArchivedSession,
    restoreArchivedProject,
    restoreArchivedSession,
    refreshProjects,
    updateSessionSummary,
    collapseSidebar,
    expandSidebar,
    setShowNewProject,
    searchMode,
    setSearchMode: changeSearchMode,
    conversationResults,
    matchedSessionsByProjectId,
    isSearching,
    searchProgress,
    clearConversationResults: useCallback(() => {
      searchSeqRef.current += 1;
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
      setIsSearching(false);
      setSearchProgress(null);
      setConversationResults(null);
    }, []),
    setSearchFilter,
    setPendingDeletion,
    setShowVersionModal,
  };
}
