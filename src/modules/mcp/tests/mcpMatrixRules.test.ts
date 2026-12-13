import assert from 'node:assert/strict';

import { test } from 'vitest';

import { MCP_MATRIX_PROVIDERS, getMatrixProviders } from '@/modules/mcp/utils/mcpMatrixRules';

test('getMatrixProviders: keeps every capable harness while the install probe is unanswered', () => {
  assert.deepEqual(getMatrixProviders(null), MCP_MATRIX_PROVIDERS);
  assert.deepEqual(getMatrixProviders(), MCP_MATRIX_PROVIDERS);
});

test('getMatrixProviders: keeps only installed harnesses, in canonical order', () => {
  const installed = new Set(MCP_MATRIX_PROVIDERS.slice(0, 2));

  assert.deepEqual(getMatrixProviders(installed), MCP_MATRIX_PROVIDERS.slice(0, 2));
});

test('getMatrixProviders: never adds a harness that has no user-scope config', () => {
  const installed = new Set(MCP_MATRIX_PROVIDERS);
  installed.add('omp');

  assert.deepEqual(getMatrixProviders(installed), MCP_MATRIX_PROVIDERS);
});

test('getMatrixProviders: returns no columns when no harness is installed', () => {
  assert.deepEqual(getMatrixProviders(new Set()), []);
});
