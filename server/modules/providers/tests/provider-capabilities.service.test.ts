import assert from 'node:assert/strict';
import test from 'node:test';

import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import { CODEX_PREDEFINED_MODELS } from '@/modules/providers/list/codex/codex-models.provider.js';
import { CURSOR_PREDEFINED_MODELS } from '@/modules/providers/list/cursor/cursor-models.provider.js';
import { OPENCODE_PREDEFINED_MODELS } from '@/modules/providers/list/opencode/opencode-models.provider.js';
import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import type { LLMProvider, ProviderModelsDefinition } from '@/shared/types.js';

/**
 * The full curated catalogs, before OpenCode narrows its list to the upstream
 * providers a machine has connected.
 */
const CURATED_CATALOGS: Record<LLMProvider, ProviderModelsDefinition> = {
  claude: CLAUDE_PREDEFINED_MODELS,
  codex: CODEX_PREDEFINED_MODELS,
  cursor: CURSOR_PREDEFINED_MODELS,
  opencode: OPENCODE_PREDEFINED_MODELS,
  dsh: { OPTIONS: [], DEFAULT: '' },
  workbuddy: { OPTIONS: [], DEFAULT: '' },
  pi: { OPTIONS: [], DEFAULT: '' },
  zcode: { OPTIONS: [], DEFAULT: '' },
  omp: { OPTIONS: [], DEFAULT: '' },
  openclaw: { OPTIONS: [], DEFAULT: '' },
  traecli: { OPTIONS: [], DEFAULT: '' },
  antigravity: { OPTIONS: [], DEFAULT: '' },
};

test('capability effort levels cover every level a curated model declares', () => {
  // Custom models may declare only these levels, so a level added to a curated
  // model has to be added here too, or users could not give it to their own.
  for (const [provider, catalog] of Object.entries(CURATED_CATALOGS) as Array<[LLMProvider, ProviderModelsDefinition]>) {
    const { effortLevels, supportsEffort } = providerCapabilitiesService.getProviderCapabilities(provider);

    assert.equal(supportsEffort, effortLevels.length > 0, `${provider}: supportsEffort disagrees with effortLevels`);
    assert.equal(new Set(effortLevels).size, effortLevels.length, `${provider}: effortLevels lists a level twice`);

    const declaredLevels = new Set(
      catalog.OPTIONS.flatMap((option) => option.effort?.values.map((level) => level.value) ?? []),
    );
    const missingLevels = [...declaredLevels].filter((level) => !effortLevels.includes(level));
    assert.deepEqual(missingLevels, [], `${provider}: effortLevels misses curated levels`);
  }
});


test('side questions are supported by claude, codex, opencode and traecli, not by cursor, dsh or openclaw', () => {
  // Cursor has no headless way to ask on the side; its menu then offers only
  // Queue · Stop / Send anyway. DSH's installed build has its sandbox intercept
  // purged, so a private copy cannot be guaranteed read-only. OpenClaw's ACP
  // bridge has no side-question call yet.
  const expected: Record<LLMProvider, boolean> = {
    claude: true,
    codex: true,
    cursor: false,
    opencode: true,
    workbuddy: false,
    dsh: false,
    pi: false,
    zcode: false,
    omp: false,
    openclaw: false,
    traecli: true,
    antigravity: false,
  };
  for (const [provider, supported] of Object.entries(expected) as Array<[LLMProvider, boolean]>) {
    const capabilities = providerCapabilitiesService.getProviderCapabilities(provider) as unknown as Record<string, unknown>;
    assert.equal(capabilities.supportsSideQuestions, supported, `${provider}: supportsSideQuestions`);
  }
});

test('TRAE CLI exposes forking, editing, side questions, steering, images, files, context clearing and the two ACP effort levels', () => {
  const capabilities = providerCapabilitiesService.getProviderCapabilities('traecli');
  assert.equal(capabilities.supportsSessionForking, true);
  assert.equal(capabilities.supportsMessageEditing, true);
  assert.equal(capabilities.supportsSideQuestions, true);
  assert.equal(capabilities.supportsSteering, true);
  assert.equal(capabilities.supportsImages, true);
  assert.equal(capabilities.supportsFiles, true);
  assert.equal(capabilities.supportsContextClearing, true);
  assert.equal(capabilities.supportsEffort, true);
  assert.deepEqual(capabilities.effortLevels, ['low', 'high']);
});

test('DSH accepts image and file attachments through its ACP prompt blocks', () => {
  const capabilities = providerCapabilitiesService.getProviderCapabilities('dsh');
  assert.equal(capabilities.supportsImages, true);
  assert.equal(capabilities.supportsFiles, true);
});

test('Pi steers into a running turn now that it runs in RPC mode', () => {
  // `pi -p` could only be stopped, never written into; the RPC process keeps
  // stdin open during a turn and accepts a `steer` command.
  const capabilities = providerCapabilitiesService.getProviderCapabilities('pi');
  assert.equal(capabilities.supportsSteering, true);
  assert.equal(capabilities.supportsSideQuestions, false);
  assert.equal(capabilities.supportsImages, true);
  assert.equal(capabilities.supportsFiles, true);
});
