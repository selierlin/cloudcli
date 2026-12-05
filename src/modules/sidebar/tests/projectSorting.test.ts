import assert from 'node:assert/strict';

import { test } from 'vitest';

import type { Project } from '@/shared/types';
import { sortProjects } from '@/modules/sidebar/utils/sidebarProjectFormatting';

const project = (overrides: Partial<Project> & Pick<Project, 'projectId'>): Project => ({
  displayName: overrides.projectId,
  fullPath: `/workspace/${overrides.projectId}`,
  ...overrides,
});

const ids = (projects: Project[]) => projects.map((entry) => entry.projectId);

test('starred projects come before every unstarred project, however recent the latter are', () => {
  const sorted = sortProjects([
    project({ projectId: 'recent', lastActiveAt: '2026-03-01T00:00:00.000Z' }),
    project({ projectId: 'starred', isStarred: true, lastActiveAt: '2025-01-01T00:00:00.000Z' }),
    project({ projectId: 'older', lastActiveAt: '2026-02-01T00:00:00.000Z' }),
  ]);

  assert.deepEqual(ids(sorted), ['starred', 'recent', 'older']);
});

test('orders unstarred projects by activity, newest first', () => {
  const sorted = sortProjects([
    project({ projectId: 'middle', lastActiveAt: '2026-02-01T00:00:00.000Z' }),
    project({ projectId: 'newest', lastActiveAt: '2026-03-01T00:00:00.000Z' }),
    project({ projectId: 'oldest', lastActiveAt: '2026-01-01T00:00:00.000Z' }),
  ]);

  assert.deepEqual(ids(sorted), ['newest', 'middle', 'oldest']);
});

test('orders starred projects by activity among themselves', () => {
  const sorted = sortProjects([
    project({ projectId: 'star-old', isStarred: true, lastActiveAt: '2026-01-01T00:00:00.000Z' }),
    project({ projectId: 'star-new', isStarred: true, lastActiveAt: '2026-05-01T00:00:00.000Z' }),
  ]);

  assert.deepEqual(ids(sorted), ['star-new', 'star-old']);
});

test('keeps the recorded activity after the project has no sessions left', () => {
  const sorted = sortProjects([
    project({ projectId: 'still-older', lastActiveAt: '2026-04-01T00:00:00.000Z' }),
    project({ projectId: 'deleted-session', lastActiveAt: '2026-05-01T00:00:00.000Z', sessions: [] }),
  ]);

  assert.deepEqual(
    ids(sorted),
    ['deleted-session', 'still-older'],
    'a deleted session must not collapse the project back down the list',
  );
});

test('a live session update can outrank the persisted activity until the next refetch', () => {
  const sorted = sortProjects([
    project({ projectId: 'other', lastActiveAt: '2026-05-01T00:00:00.000Z' }),
    project({
      projectId: 'just-chatted',
      lastActiveAt: '2026-01-01T00:00:00.000Z',
      sessions: [{ id: 'live-session', lastActivity: '2026-06-01T00:00:00.000Z' }],
    }),
  ]);

  assert.deepEqual(ids(sorted), ['just-chatted', 'other']);
});

test('breaks activity ties by display name so equal timestamps stay stable', () => {
  const sorted = sortProjects([
    project({ projectId: 'zeta', displayName: 'Zeta', lastActiveAt: '2026-05-01T00:00:00.000Z' }),
    project({ projectId: 'alpha', displayName: 'Alpha', lastActiveAt: '2026-05-01T00:00:00.000Z' }),
    project({ projectId: 'never-used', displayName: 'Never Used' }),
  ]);

  assert.deepEqual(ids(sorted), ['alpha', 'zeta', 'never-used']);
});
