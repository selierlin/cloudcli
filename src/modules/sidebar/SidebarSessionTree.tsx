import { useCallback, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import type { TFunction } from 'i18next';

import { cn } from '@/shared/utils';
import type { SessionTreeRow, SessionWithProvider } from '@/shared/types';

const FORK_INDENT_PX = 12;
const MAX_FORK_INDENT_DEPTH = 4;

/** A visible row plus the ancestor rails that must continue past it. */
type VisibleSessionTreeRow = SessionTreeRow & { continuationDepths: number[] };

/** What a row renderer needs to know about the tree it is drawn in. */
type SessionTreeRowContext = {
  /**
   * True when the row this one hangs under is rendered in the same tree, so the
   * Conversations row can withhold its now-redundant "derived from" line. It
   * stays false for a parent that is off the loaded page or in the other
   * pinned/unpinned section.
   */
  parentRendered: boolean;
};

type SidebarSessionTreeProps = {
  rows: SessionTreeRow[];
  /**
   * Sessions whose whole ancestry must stay open: selecting or renaming a hidden
   * descendant reopens its parents, while an explicit collapse survives live
   * title and activity updates.
   */
  revealSessionIds: Array<string | null | undefined>;
  renderRow: (session: SessionWithProvider, context: SessionTreeRowContext) => ReactNode;
  /** Keep the selected path visible while the surrounding section is collapsed. */
  keepRevealed?: boolean;
  /** Initial state for branches the user has not toggled yet. */
  defaultCollapsedForks?: boolean;
  /**
   * Draws the collapse column even when this tree has no forks. The pinned and
   * unpinned Conversations sections pass the list-wide answer so the two keep
   * one left edge. Defaults to whether this tree itself has children.
   */
  reserveForkColumn?: boolean;
  t: TFunction;
  testId: string;
};

const sameIds = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && [...b].every((id) => a.has(id));

/**
 * Used by SidebarProjectSessions and SidebarRecentConversations to draw the
 * same indent, rails and collapse control around their own row renderers.
 */
export default function SidebarSessionTree({
  rows,
  revealSessionIds,
  renderRow,
  keepRevealed = false,
  defaultCollapsedForks = false,
  reserveForkColumn,
  t,
  testId,
}: SidebarSessionTreeProps) {
  const revealKey = revealSessionIds.filter((id): id is string => Boolean(id)).join('\u0000');

  // Keyed on `revealKey` rather than the array itself: both call sites pass an
  // inline literal, so a dependency on the array would rebuild this map on every
  // render and re-run the state sync below with it.
  const targetAncestors = useMemo(() => {
    const parents = new Map(rows.map((row) => [row.session.id, row.parentId]));
    const reveal = new Set<string>();
    for (const target of revealKey ? revealKey.split('\u0000') : []) {
      let parentId = parents.get(target);
      while (parentId && !reveal.has(parentId)) {
        reveal.add(parentId);
        parentId = parents.get(parentId);
      }
    }
    return reveal;
  }, [rows, revealKey]);

  // Retain explicit branch collapses, while revealing a newly selected or
  // renamed descendant. Recomputed when the ancestry changes too, so a refetch
  // that moves a selected fork under a new parent does not leave it hidden.
  const [treeState, setTreeState] = useState(() => ({
    revealKey,
    targetAncestors,
    overrides: new Map([...targetAncestors].map((id) => [id, false])),
  }));
  // Unseen branches inherit the default, including parents added by pagination.
  const collapsedForks = useMemo(() => new Set(rows
    .filter(({ session, hasChildren }) => hasChildren
      && !(keepRevealed && targetAncestors.has(session.id))
      && (treeState.overrides.get(session.id) ?? defaultCollapsedForks))
    .map(({ session }) => session.id)), [rows, treeState.overrides, defaultCollapsedForks, keepRevealed, targetAncestors]);

  if (treeState.revealKey !== revealKey || !sameIds(treeState.targetAncestors, targetAncestors)) {
    const overrides = new Map(treeState.overrides);
    for (const id of targetAncestors) overrides.set(id, false);
    setTreeState({
      revealKey,
      targetAncestors,
      overrides,
    });
  }

  const visibleRows = useMemo(() => {
    let hiddenBelowDepth = Infinity;
    const visible: VisibleSessionTreeRow[] = [];
    const continuingAncestors = new Set<number>();
    for (const row of rows) {
      if (row.depth > hiddenBelowDepth) continue;
      hiddenBelowDepth = row.hasChildren && collapsedForks.has(row.session.id) ? row.depth : Infinity;
      // Keep sibling rails running through an expanded child's descendants.
      // Only visible columns are retained, so a deep chain stays linear in size.
      for (const depth of continuingAncestors) {
        if (depth >= row.depth) continuingAncestors.delete(depth);
      }
      visible.push({ ...row, continuationDepths: [...continuingAncestors] });
      if (row.depth > 0 && row.depth < MAX_FORK_INDENT_DEPTH && !row.isLastSibling) {
        continuingAncestors.add(row.depth);
      }
    }
    return visible;
  }, [rows, collapsedForks]);

  const visibleIds = useMemo(
    () => new Set(visibleRows.map((row) => row.session.id)),
    [visibleRows],
  );

  const toggleCollapse = useCallback((sessionId: string) => {
    setTreeState((previous) => {
      const overrides = new Map(previous.overrides);
      overrides.set(sessionId, !(overrides.get(sessionId) ?? defaultCollapsedForks));
      return { ...previous, overrides };
    });
  }, [defaultCollapsedForks]);

  const hasForks = reserveForkColumn ?? rows.some((row) => row.hasChildren);

  return (
    <div data-testid={testId}>
      {visibleRows.map(({ session, parentId, depth, hasChildren, isLastSibling, continuationDepths }) => (
        <div
          key={session.id}
          data-session-id={session.id}
          data-parent-session-id={parentId ?? undefined}
          data-fork-depth={depth}
          data-fork-branch={hasChildren || undefined}
          className="relative flex min-w-0 items-stretch py-0.5"
          style={depth > 0 ? { paddingLeft: `${Math.min(depth, MAX_FORK_INDENT_DEPTH) * FORK_INDENT_PX}px` } : undefined}
        >
          {parentId && (
            <span
              aria-hidden="true"
              data-fork-connector={isLastSibling ? 'last' : 'branch'}
              className="pointer-events-none absolute inset-y-0"
              style={{
                left: `${(Math.min(depth, MAX_FORK_INDENT_DEPTH) - 1) * FORK_INDENT_PX + FORK_INDENT_PX / 2}px`,
                width: `${FORK_INDENT_PX}px`,
              }}
            >
              <span className={cn('absolute left-0 top-0 border-l border-muted-foreground/50', isLastSibling ? 'bottom-1/2' : 'bottom-0')} />
              <span className="absolute left-0 top-1/2 border-t border-muted-foreground/50" style={{ width: hasChildren ? '6px' : '12px' }} />
            </span>
          )}
          {continuationDepths.map((ancestorDepth) => (
            <span
              key={ancestorDepth}
              aria-hidden="true"
              data-fork-continuation={ancestorDepth}
              className="pointer-events-none absolute inset-y-0 border-l border-muted-foreground/50"
              style={{ left: `${(ancestorDepth - 1) * FORK_INDENT_PX + FORK_INDENT_PX / 2}px` }}
            />
          ))}
          {hasChildren && !collapsedForks.has(session.id) && (
            <span
              aria-hidden="true"
              data-fork-stem=""
              className="pointer-events-none absolute bottom-0 border-l border-muted-foreground/50"
              style={{
                left: `${Math.min(depth, MAX_FORK_INDENT_DEPTH - 1) * FORK_INDENT_PX + FORK_INDENT_PX / 2}px`,
                top: 'calc(50% + 7px)',
              }}
            />
          )}
          {hasForks && (
            hasChildren ? (
              <button
                type="button"
                className="relative flex w-3 flex-shrink-0 items-center justify-center rounded text-foreground/70 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                disabled={keepRevealed && targetAncestors.has(session.id)}
                aria-expanded={!collapsedForks.has(session.id)}
                aria-label={collapsedForks.has(session.id)
                  ? t('sessions.expandForks', { session: session.summary || session.name || t('projects.newSession') })
                  : t('sessions.collapseForks', { session: session.summary || session.name || t('projects.newSession') })}
                onClick={() => toggleCollapse(session.id)}
              >
                <ChevronRight className={cn('h-3 w-3 transition-transform', !collapsedForks.has(session.id) && 'rotate-90')} strokeWidth={2.5} aria-hidden="true" />
              </button>
            ) : <span className="w-3 flex-shrink-0" aria-hidden="true" />
          )}
          <div className="min-w-0 flex-1">
            {renderRow(session, { parentRendered: parentId ? visibleIds.has(parentId) : false })}
          </div>
        </div>
      ))}
    </div>
  );
}
