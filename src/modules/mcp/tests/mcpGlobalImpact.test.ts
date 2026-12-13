import assert from 'node:assert/strict';

import { test } from 'vitest';

import { MCP_ADD_BLOCKED_REASON, MCP_PROVIDER_NAMES, MCP_SUPPORTED_TRANSPORTS } from '@/shared/constants';
import type { McpGlobalImpactEntry, McpProvider } from '@/shared/types';
import { getGlobalMcpImpact } from '@/modules/mcp/utils/mcpGlobalImpact';

const supportedProviders = (impact: McpGlobalImpactEntry[]): McpProvider[] => (
  impact.filter((entry) => entry.supported).map((entry) => entry.provider)
);

const skipReason = (impact: McpGlobalImpactEntry[], provider: McpProvider) => {
  const entry = impact.find((candidate) => candidate.provider === provider);
  return entry && !entry.supported ? entry.reason : undefined;
};

test('getGlobalMcpImpact: reports every MCP provider in the canonical provider order', () => {
  const impact = getGlobalMcpImpact('project', 'stdio');

  assert.deepEqual(impact.map((entry) => entry.provider), Object.keys(MCP_PROVIDER_NAMES));
});

test('getGlobalMcpImpact: excludes providers that manage their own MCP or lack the scope', () => {
  const impact = getGlobalMcpImpact('project', 'stdio');

  assert.equal(skipReason(impact, 'dsh'), 'scopeUnsupported');
  assert.equal(skipReason(impact, 'omp'), 'harnessManaged');
  // Pi 1.0+ has native MCP, but only a user scope, so a project-scoped add skips it.
  assert.equal(skipReason(impact, 'pi'), 'scopeUnsupported');
  // TRAE CLI manages only a global MCP config, so it skips a project-scoped add too.
  assert.equal(skipReason(impact, 'traecli'), 'scopeUnsupported');
  assert.deepEqual(
    supportedProviders(impact),
    ['claude', 'cursor', 'codex', 'opencode', 'workbuddy', 'zcode'],
  );
});

test('getGlobalMcpImpact: skips providers that do not accept the chosen transport', () => {
  const impact = getGlobalMcpImpact('project', 'sse');

  assert.deepEqual(supportedProviders(impact), ['claude', 'workbuddy', 'zcode']);
  for (const provider of ['cursor', 'codex', 'opencode'] as const) {
    assert.equal(skipReason(impact, provider), 'transportUnsupported');
  }
});

test('getGlobalMcpImpact: skips providers that do not accept the chosen scope', () => {
  const impact = getGlobalMcpImpact('local', 'http');

  assert.deepEqual(supportedProviders(impact), ['claude', 'workbuddy']);
  for (const provider of ['cursor', 'codex', 'opencode', 'zcode'] as const) {
    assert.equal(skipReason(impact, provider), 'scopeUnsupported');
  }
});

test('MCP_ADD_BLOCKED_REASON: every provider is decided, and only harness-managed providers can never store a server', () => {
  assert.deepEqual(Object.keys(MCP_ADD_BLOCKED_REASON), Object.keys(MCP_PROVIDER_NAMES));
  assert.deepEqual(
    Object.entries(MCP_ADD_BLOCKED_REASON)
      .filter(([, reason]) => reason !== null)
      .map(([provider]) => provider),
    ['omp', 'openclaw'],
  );
  // `noNativeSupport` stays in the union for future harnesses, but Pi 1.0+ has
  // native MCP, so no provider is currently blocked for that reason.
  assert.ok(
    Object.values(MCP_ADD_BLOCKED_REASON).every((reason) => reason !== 'noNativeSupport'),
    'no provider should be blocked as `noNativeSupport`',
  );
});

test('MCP_SUPPORTED_TRANSPORTS: DSH offers no SSE, matching its harness ACP transports', () => {
  assert.deepEqual(MCP_SUPPORTED_TRANSPORTS.dsh, ['stdio', 'http']);
});
