import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  resetAntigravityCommandForTests,
} from '@/modules/providers/list/antigravity/antigravity-auth.provider.js';
import {
  ANTIGRAVITY_PREDEFINED_MODELS,
  AntigravityProviderModels,
} from '@/modules/providers/list/antigravity/antigravity-models.provider.js';

/**
 * Points the CLI at an executable that does not exist, so `agy models` fails
 * and the catalog falls back to the built-in list — which is exactly the
 * pre-install state the picker has to render.
 */
function withMissingCli<T>(geminiDir: string, runTest: () => Promise<T>): Promise<T> {
  const previousCommand = process.env.ANTIGRAVITY_COMMAND;
  const previousGeminiDir = process.env.GEMINI_DIR;
  process.env.ANTIGRAVITY_COMMAND = path.join(geminiDir, 'does-not-exist', 'agy');
  process.env.GEMINI_DIR = geminiDir;
  resetAntigravityCommandForTests();

  return runTest().finally(() => {
    if (previousCommand === undefined) {
      delete process.env.ANTIGRAVITY_COMMAND;
    } else {
      process.env.ANTIGRAVITY_COMMAND = previousCommand;
    }
    if (previousGeminiDir === undefined) {
      delete process.env.GEMINI_DIR;
    } else {
      process.env.GEMINI_DIR = previousGeminiDir;
    }
    resetAntigravityCommandForTests();
  });
}

function writeSettings(geminiDir: string, settings: Record<string, unknown>): void {
  const cliDir = path.join(geminiDir, 'antigravity-cli');
  fs.mkdirSync(cliDir, { recursive: true });
  fs.writeFileSync(path.join(cliDir, 'settings.json'), JSON.stringify(settings), 'utf8');
}

test('an unreachable CLI still yields the eight settable model families', async () => {
  const geminiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-models-'));
  try {
    await withMissingCli(geminiDir, async () => {
      const catalog = await new AntigravityProviderModels().getSupportedModels();

      assert.deepEqual(
        catalog.OPTIONS.map((option) => option.value),
        ANTIGRAVITY_PREDEFINED_MODELS.OPTIONS.map((option) => option.value),
      );
      // Every family offers exactly the two levels ACP's `thought_level` accepts.
      for (const option of catalog.OPTIONS) {
        assert.deepEqual(option.effort?.values, [{ value: 'low' }, { value: 'high' }]);
      }
      assert.equal(catalog.DEFAULT, 'gemini-3.1-pro');
    });
  } finally {
    fs.rmSync(geminiDir, { recursive: true, force: true });
  }
});

test('a custom model label printed by agy models does not become a model option', async () => {
  const geminiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-models-'));
  const stub = path.join(geminiDir, 'agy');
  // 1.6.0 prints the gateway custom-model label as a row of its own, without
  // an effort suffix; ACP's `model` option only accepts the family ids.
  fs.writeFileSync(
    stub,
    [
      '#!/bin/sh',
      "printf '%s\\n' 'Fetching available models...'",
      "printf '%s\\t%s\\n' 'gemini-4-neon-high' 'Gemini 4 Neon (High)'",
      "printf '%s\\t%s\\n' 'gemini-4-neon-low' 'Gemini 4 Neon (Low)'",
      "printf '%s\\t%s\\n' 'gemini-3.1-pro-high' 'Gemini 3.1 Pro (High)'",
      "printf '%s\\t%s\\n' 'Magpie DeepSeek V4.1 Flash' 'Magpie DeepSeek V4.1 Flash'",
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const previousCommand = process.env.ANTIGRAVITY_COMMAND;
  const previousGeminiDir = process.env.GEMINI_DIR;
  process.env.ANTIGRAVITY_COMMAND = stub;
  process.env.GEMINI_DIR = geminiDir;
  resetAntigravityCommandForTests();
  try {
    const catalog = await new AntigravityProviderModels().getSupportedModels();
    assert.deepEqual(
      catalog.OPTIONS.map((option) => option.value),
      ['gemini-4-neon', 'gemini-3.1-pro'],
    );
    assert.deepEqual(catalog.OPTIONS.map((option) => option.label), ['Gemini 4 Neon', 'Gemini 3.1 Pro']);
  } finally {
    if (previousCommand === undefined) {
      delete process.env.ANTIGRAVITY_COMMAND;
    } else {
      process.env.ANTIGRAVITY_COMMAND = previousCommand;
    }
    if (previousGeminiDir === undefined) {
      delete process.env.GEMINI_DIR;
    } else {
      process.env.GEMINI_DIR = previousGeminiDir;
    }
    resetAntigravityCommandForTests();
    fs.rmSync(geminiDir, { recursive: true, force: true });
  }
});

test('the configured model family wins when the catalog lists it', async () => {
  const geminiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-models-'));
  // The CLI stores the variant it last used; the family is what ACP accepts.
  writeSettings(geminiDir, { model: 'gemini-4-neon-high' });
  try {
    await withMissingCli(geminiDir, async () => {
      const current = await new AntigravityProviderModels().getCurrentActiveModel();
      assert.equal(current.model, 'gemini-4-neon');
    });
  } finally {
    fs.rmSync(geminiDir, { recursive: true, force: true });
  }
});

test('a configured model the catalog does not list falls back to the default', async () => {
  const geminiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-models-'));
  writeSettings(geminiDir, { model: 'my-custom-label' });
  try {
    await withMissingCli(geminiDir, async () => {
      const current = await new AntigravityProviderModels().getCurrentActiveModel();
      assert.equal(current.model, 'gemini-3.1-pro');
    });
  } finally {
    fs.rmSync(geminiDir, { recursive: true, force: true });
  }
});

test('a missing settings file still reports the default model', async () => {
  const geminiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-models-'));
  try {
    await withMissingCli(geminiDir, async () => {
      const current = await new AntigravityProviderModels().getCurrentActiveModel();
      assert.equal(current.model, 'gemini-3.1-pro');
    });
  } finally {
    fs.rmSync(geminiDir, { recursive: true, force: true });
  }
});
