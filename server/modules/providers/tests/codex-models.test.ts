import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { appConfigDb, closeConnection, initializeDatabase } from '@/modules/database/index.js';

// app_config values are encrypted at rest, so the test needs a master key.
process.env.CLOUDCLI_MASTER_KEY ??= '00'.repeat(32);
import { resolveCodexCli } from '@/modules/providers/list/codex/codex-cli.js';
import {
  CodexProviderModels,
  CODEX_PREDEFINED_MODELS,
} from '@/modules/providers/list/codex/codex-models.provider.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'codex-models-db-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
  }
}

const writeTempCodexConfig = async (
  configBody: string,
  files: Record<string, string> = {},
): Promise<string> => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'codex-models-test-'));
  await writeFile(path.join(homeDir, 'config.toml'), configBody, 'utf8');
  for (const [name, content] of Object.entries(files)) {
    await writeFile(path.join(homeDir, name), content, 'utf8');
  }
  return path.join(homeDir, 'config.toml');
};

test('Codex falls back to the curated catalog when no config file exists', async () => withIsolatedDatabase(async () => {
  const configPath = path.join(await mkdtemp(path.join(os.tmpdir(), 'codex-models-empty-')), 'config.toml');
  const adapter = new CodexProviderModels(configPath);

  const models = await adapter.getSupportedModels();
  assert.deepEqual(
    models.OPTIONS.map(({ value, label, effort }) => ({ value, label, effort })),
    CODEX_PREDEFINED_MODELS.OPTIONS.map(({ value, label, effort }) => ({ value, label, effort })),
  );
  assert.equal(models.DEFAULT, CODEX_PREDEFINED_MODELS.DEFAULT);
  assert.equal(
    (await adapter.getCurrentActiveModel()).model,
    CODEX_PREDEFINED_MODELS.DEFAULT,
  );
}));

test('Codex surfaces the CC Switch catalog models with the configured model first', async () => withIsolatedDatabase(async () => {
  const catalog = JSON.stringify({
    notice: 'Advanced points / million tokens; parentheses are input to output.',
    models: [
      {
        slug: 'deepseek-v4-flash',
        display_name: 'DeepSeek V4 Flash',
        description: 'DeepSeek V4 Flash',
        supported_reasoning_levels: [
          { description: 'Disable Thinking', effort: 'none' },
          { description: 'Enabled Thinking', effort: 'high' },
        ],
      },
      {
        slug: 'deepseek-v4-pro',
        display_name: 'DeepSeek V4 Pro',
        description: 'DeepSeek V4 Pro',
        supported_reasoning_levels: [
          { description: 'Disable Thinking', effort: 'none' },
          { description: 'Enabled Thinking', effort: 'high' },
        ],
      },
    ],
  });
  const configPath = await writeTempCodexConfig(
    [
      'model_provider = "custom"',
      'model = "deepseek-v4-flash"',
      'model_catalog_json = "cc-switch-model-catalog.json"',
      'model_reasoning_effort = "high"',
    ].join('\n'),
    { 'cc-switch-model-catalog.json': catalog },
  );
  const adapter = new CodexProviderModels(configPath);

  const models = await adapter.getSupportedModels();

  // The configured model leads the list and becomes the definition default.
  assert.equal(models.OPTIONS[0]?.value, 'deepseek-v4-flash');
  assert.equal(models.OPTIONS[0]?.label, 'DeepSeek V4 Flash');
  assert.deepEqual(
    models.OPTIONS[0]?.effort?.values.map((level) => level.value),
    ['none', 'high'],
  );
  assert.equal(models.OPTIONS[0]?.effort?.default, 'high');
  assert.equal(models.DEFAULT, 'deepseek-v4-flash');
  assert.equal(models.notice, 'Advanced points / million tokens; parentheses are input to output.');

  // The second catalog entry follows; the curated GPT models are not appended
  // to a configured catalog.
  assert.equal(models.OPTIONS[1]?.value, 'deepseek-v4-pro');
  assert.deepEqual(
    models.OPTIONS.map((option) => option.value),
    ['deepseek-v4-flash', 'deepseek-v4-pro'],
  );
  assert.equal(
    models.OPTIONS.filter((option) => option.value === 'deepseek-v4-flash').length,
    1,
  );
  assert.equal(models.OPTIONS.every((option) => option.group === undefined), true);

  assert.equal((await adapter.getCurrentActiveModel()).model, 'deepseek-v4-flash');
}));

test('Codex keeps the curated label when the configured model is a predefined one', async () => withIsolatedDatabase(async () => {
  const configPath = await writeTempCodexConfig('model = "gpt-5.6-sol"\n');
  const adapter = new CodexProviderModels(configPath);

  const models = await adapter.getSupportedModels();

  assert.equal(models.DEFAULT, 'gpt-5.6-sol');
  const sol = models.OPTIONS.find((option) => option.value === 'gpt-5.6-sol');
  assert.ok(sol);
  assert.equal(sol.label, 'GPT-5.6 Sol');
  assert.equal(
    models.OPTIONS.filter((option) => option.value === 'gpt-5.6-sol').length,
    1,
  );
}));

test('Codex does not hoist a curated configured model above the curated order', async () => withIsolatedDatabase(async () => {
  const configPath = await writeTempCodexConfig('model = "gpt-5.5"\n');
  const adapter = new CodexProviderModels(configPath);

  const models = await adapter.getSupportedModels();

  // gpt-5.5 stays at its curated slot; the curated order is left untouched.
  assert.deepEqual(
    models.OPTIONS.map((option) => option.value),
    CODEX_PREDEFINED_MODELS.OPTIONS.map((option) => option.value),
  );
  assert.equal(models.OPTIONS[0]?.value, 'gpt-6-astra');
  assert.equal(models.DEFAULT, 'gpt-5.5');
  assert.equal((await adapter.getCurrentActiveModel()).model, 'gpt-5.5');
}));

test('Codex renders a curated model in place when the catalog JSON also lists it', async () => withIsolatedDatabase(async () => {
  const catalog = JSON.stringify({
    models: [
      {
        slug: 'deepseek-v4-pro',
        display_name: 'DeepSeek V4 Pro',
      },
      {
        slug: 'gpt-5.6-sol',
        display_name: 'gpt-5.6-sol',
        description: 'raw catalog copy',
      },
    ],
  });
  const configPath = await writeTempCodexConfig(
    [
      'model = "gpt-5.6-sol"',
      'model_catalog_json = "cc-switch-model-catalog.json"',
    ].join('\n'),
    { 'cc-switch-model-catalog.json': catalog },
  );
  const adapter = new CodexProviderModels(configPath);

  const models = await adapter.getSupportedModels();

  // The configured model is not hoisted above the catalog order, and its entry
  // keeps the curated metadata instead of the raw catalog copy.
  assert.equal(models.OPTIONS[0]?.value, 'deepseek-v4-pro');
  const sol = models.OPTIONS.find((option) => option.value === 'gpt-5.6-sol');
  assert.ok(sol);
  assert.equal(sol.label, 'GPT-5.6 Sol');
  assert.notEqual(sol.description, 'raw catalog copy');
  assert.equal(
    models.OPTIONS.filter((option) => option.value === 'gpt-5.6-sol').length,
    1,
  );
  assert.equal(models.DEFAULT, 'gpt-5.6-sol');
}));

test('Codex mirrors model_reasoning_effort onto a curated configured model', async () => withIsolatedDatabase(async () => {
  const configPath = await writeTempCodexConfig(
    ['model = "gpt-5.6-sol"', 'model_reasoning_effort = "xhigh"'].join('\n'),
  );
  const adapter = new CodexProviderModels(configPath);

  const models = await adapter.getSupportedModels();

  const sol = models.OPTIONS.find((option) => option.value === 'gpt-5.6-sol');
  assert.equal(sol?.effort?.default, 'xhigh');
}));

test('Codex still lists a configured model that is missing from the catalog JSON', async () => withIsolatedDatabase(async () => {
  const configPath = await writeTempCodexConfig(
    [
      'model_provider = "custom"',
      'model = "deepseek-v4-flash"',
      'model_catalog_json = "missing-catalog.json"',
    ].join('\n'),
  );
  const adapter = new CodexProviderModels(configPath);

  const models = await adapter.getSupportedModels();

  assert.equal(models.OPTIONS[0]?.value, 'deepseek-v4-flash');
  assert.equal(models.OPTIONS[0]?.label, 'deepseek-v4-flash');
  assert.equal(models.OPTIONS[0]?.description, 'Configured in ~/.codex/config.toml');
  assert.equal(models.DEFAULT, 'deepseek-v4-flash');
  assert.deepEqual(models.OPTIONS.map((option) => option.value), ['deepseek-v4-flash']);
}));

test('Codex keeps a curated configured model the configured catalog omits', async () => withIsolatedDatabase(async () => {
  const catalog = JSON.stringify({
    models: [{ slug: 'deepseek-v4-pro', display_name: 'DeepSeek V4 Pro' }],
  });
  const configPath = await writeTempCodexConfig(
    [
      'model = "gpt-5.5"',
      'model_catalog_json = "cc-switch-model-catalog.json"',
    ].join('\n'),
    { 'cc-switch-model-catalog.json': catalog },
  );
  const adapter = new CodexProviderModels(configPath);

  const models = await adapter.getSupportedModels();

  assert.deepEqual(
    models.OPTIONS.map((option) => option.value),
    ['gpt-5.5', 'deepseek-v4-pro'],
  );
  assert.equal(models.DEFAULT, 'gpt-5.5');
}));

test('Codex groups subscription and Magpie models by provider', async () => withIsolatedDatabase(async () => {
  const catalog = JSON.stringify({
    models: [
      {
        slug: 'gpt-6.3-astra',
        display_name: 'GPT-6.3-Astra',
        description: 'Our most capable and intuitive model.',
      },
      {
        slug: 'deepseek-v4-pro',
        display_name: 'DeepSeek V4 Pro',
        description: 'DeepSeek V4 Pro',
      },
      {
        slug: 'codex/gpt-6.3-astra',
        display_name: 'GPT-6.3-Astra',
        description: 'Our most capable and intuitive model.',
      },
      {
        slug: 'gpt-6-luna',
        display_name: 'GPT-6-Luna',
        description: 'Fast and affordable model for easier tasks.',
      },
      {
        slug: 'codex/gpt-6-luna',
        display_name: 'GPT-6-Luna',
        description: 'Fast and affordable model for easier tasks.',
      },
      {
        slug: 'auto/glm-5.3-flash',
        display_name: 'GLM-5.3-Flash · routing group',
        description: 'GLM-5.3-Flash · routing group via magpie',
      },
      {
        slug: 'wuan/gpt-6.1-sol-vip',
        display_name: 'GPT-6.1 Sol Vip · 午安 AI',
        description: 'GPT-6.1 Sol Vip · 午安 AI via magpie',
      },
      {
        slug: 'wuan/claude-sonnet-5-5-vip',
        display_name: 'claude-sonnet-5-5-vip · 午安 AI',
        description: 'claude-sonnet-5-5-vip · 午安 AI via magpie',
      },
    ],
  });
  const configPath = await writeTempCodexConfig(
    [
      'model = "gpt-6.3-astra"',
      'model_catalog_json = "magpie-desktop-models.json"',
    ].join('\n'),
    { 'magpie-desktop-models.json': catalog },
  );
  const adapter = new CodexProviderModels(configPath);

  const models = await adapter.getSupportedModels();
  const findOption = (value: string) => models.OPTIONS.find((option) => option.value === value);

  assert.equal(findOption('gpt-6.3-astra')?.group, 'ChatGPT 订阅');
  assert.equal(findOption('gpt-6.3-astra')?.label, 'GPT-6.3 Astra');
  assert.equal(findOption('gpt-6.3-astra')?.description, undefined);
  assert.equal(findOption('codex/gpt-6.3-astra')?.group, 'Magpie');
  assert.equal(findOption('codex/gpt-6.3-astra')?.label, 'GPT-6.3 Astra · Codex 账号');
  assert.equal(
    findOption('codex/gpt-6.3-astra')?.description,
    'GPT-6.3 Astra · Codex 账号 via magpie',
  );
  assert.equal(findOption('gpt-6-luna')?.group, 'ChatGPT 订阅');
  assert.equal(findOption('gpt-6-luna')?.label, 'GPT-6 Luna');
  assert.equal(findOption('gpt-6-luna')?.description, undefined);
  assert.equal(findOption('codex/gpt-6-luna')?.group, 'Magpie');
  assert.equal(findOption('codex/gpt-6-luna')?.label, 'GPT-6 Luna · Codex 账号');
  assert.equal(
    findOption('codex/gpt-6-luna')?.description,
    'GPT-6 Luna · Codex 账号 via magpie',
  );
  assert.equal(findOption('deepseek-v4-pro')?.group, 'ChatGPT 订阅');
  assert.equal(findOption('deepseek-v4-pro')?.label, 'DeepSeek V4 Pro');
  assert.equal(findOption('deepseek-v4-pro')?.description, undefined);
  assert.equal(findOption('auto/glm-5.3-flash')?.group, 'Magpie');
  assert.equal(findOption('wuan/gpt-6.1-sol-vip')?.group, 'Magpie');
  assert.equal(findOption('wuan/gpt-6.1-sol-vip')?.label, 'GPT-6.1 Sol Vip · 午安 AI');
  assert.equal(
    findOption('wuan/gpt-6.1-sol-vip')?.description,
    'GPT-6.1 Sol Vip · 午安 AI via magpie',
  );
  assert.equal(
    findOption('wuan/claude-sonnet-5-5-vip')?.label,
    'Claude Sonnet 5.5 Vip · 午安 AI',
  );
  assert.equal(
    findOption('wuan/claude-sonnet-5-5-vip')?.description,
    'Claude Sonnet 5.5 Vip · 午安 AI via magpie',
  );
}));

test('Codex predefined models are unique', () => {
  const values = CODEX_PREDEFINED_MODELS.OPTIONS.map((option) => option.value);
  assert.equal(new Set(values).size, values.length);
});

test('Codex keeps the curated default when the config sets no model', async () => withIsolatedDatabase(async () => {
  const configPath = await writeTempCodexConfig('model_provider = "custom"\n');
  const adapter = new CodexProviderModels(configPath);

  const models = await adapter.getSupportedModels();

  assert.deepEqual(
    models.OPTIONS.map(({ value, label, effort }) => ({ value, label, effort })),
    CODEX_PREDEFINED_MODELS.OPTIONS.map(({ value, label, effort }) => ({ value, label, effort })),
  );
  assert.equal(models.DEFAULT, CODEX_PREDEFINED_MODELS.DEFAULT);
  assert.equal((await adapter.getCurrentActiveModel()).model, CODEX_PREDEFINED_MODELS.DEFAULT);
}));

test('Codex falls back to the curated catalog when the configured catalog file is missing and no model is set', async () => withIsolatedDatabase(async () => {
  const configPath = await writeTempCodexConfig(
    [
      'model_provider = "custom"',
      'model_catalog_json = "missing-catalog.json"',
    ].join('\n'),
  );
  const adapter = new CodexProviderModels(configPath);

  const models = await adapter.getSupportedModels();

  assert.deepEqual(
    models.OPTIONS.map((option) => option.value),
    CODEX_PREDEFINED_MODELS.OPTIONS.map((option) => option.value),
  );
  assert.equal(models.DEFAULT, CODEX_PREDEFINED_MODELS.DEFAULT);
}));

test('Codex defaults to the first catalog model when the catalog is configured without a model', async () => withIsolatedDatabase(async () => {
  const catalog = JSON.stringify({
    models: [
      { slug: 'deepseek-v4-flash', display_name: 'DeepSeek V4 Flash' },
      { slug: 'deepseek-v4-pro', display_name: 'DeepSeek V4 Pro' },
    ],
  });
  const configPath = await writeTempCodexConfig(
    'model_catalog_json = "cc-switch-model-catalog.json"\n',
    { 'cc-switch-model-catalog.json': catalog },
  );
  const adapter = new CodexProviderModels(configPath);

  const models = await adapter.getSupportedModels();

  assert.deepEqual(
    models.OPTIONS.map((option) => option.value),
    ['deepseek-v4-flash', 'deepseek-v4-pro'],
  );
  assert.equal(models.DEFAULT, 'deepseek-v4-flash');
}));

test('Codex ignores malformed catalog JSON without breaking the model list', async () => withIsolatedDatabase(async () => {
  const configPath = await writeTempCodexConfig(
    [
      'model = "deepseek-v4-flash"',
      'model_catalog_json = "cc-switch-model-catalog.json"',
    ].join('\n'),
    { 'cc-switch-model-catalog.json': '{ not valid json' },
  );
  const adapter = new CodexProviderModels(configPath);

  const models = await adapter.getSupportedModels();

  assert.equal(models.OPTIONS[0]?.value, 'deepseek-v4-flash');
  assert.equal(models.DEFAULT, 'deepseek-v4-flash');
  assert.deepEqual(models.OPTIONS.map((option) => option.value), ['deepseek-v4-flash']);
}));

test('tags the catalog with the channel named by the active config profile', async () => withIsolatedDatabase(async () => {
  const configPath = await writeTempCodexConfig('model_provider = "custom"\n');
  appConfigDb.set('codex.settings.activeFile', '/x/config-ark.toml');

  const models = await new CodexProviderModels(configPath).getSupportedModels();

  assert.ok(models.OPTIONS.length > 0);
  assert.ok(models.OPTIONS.every((option) => option.group === 'ark'));
  // Subtitles still come from the shared maps alongside the channel tag.
  assert.equal(
    models.OPTIONS.find((option) => option.value === 'gpt-5.6-sol')?.description,
    'Latest frontier agentic coding model.',
  );
}));
const findCodexModel = (value: string) =>
  CODEX_PREDEFINED_MODELS.OPTIONS.find((option) => option.value === value);

/**
 * Runs the Codex CLI that chats spawn, with a throwaway CODEX_HOME so no user
 * config or login is read. The CLI is the one installed on PATH, like in the app.
 */
const runChatCodexCli = async (args: string[]): Promise<string> => {
  const cli = resolveCodexCli();
  assert.ok(cli, 'Codex CLI is not installed on PATH');
  const codexHome = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-codex-models-'));
  try {
    return execFileSync(cli.executablePath, args, {
      encoding: 'utf8',
      env: { ...process.env, CODEX_HOME: codexHome },
      // Piped, not inherited: the CLI warns on stderr that it skips its helper
      // binaries under a temp CODEX_HOME, which these commands do not need.
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    });
  } finally {
    await rm(codexHome, { recursive: true, force: true });
  }
};

test('lists GPT-6 Sol and GPT-6 Luna with the effort levels the Codex CLI accepts', () => {
  const sol = findCodexModel('gpt-6-sol');
  assert.equal(sol?.label, 'GPT-6 Sol');
  assert.equal(sol?.effort?.default, 'medium');
  assert.deepEqual(
    sol?.effort?.values.map((effort) => effort.value),
    ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  );

  const luna = findCodexModel('gpt-6-luna');
  assert.equal(luna?.label, 'GPT-6 Luna');
  assert.equal(luna?.effort?.default, 'medium');
  assert.deepEqual(
    luna?.effort?.values.map((effort) => effort.value),
    ['low', 'medium', 'high', 'xhigh', 'max'],
  );
});

test('lists GPT-6.1 Sol and GPT-6.1 Terra with the effort levels the Codex CLI accepts', () => {
  const sol = findCodexModel('gpt-6.1-sol');
  assert.equal(sol?.label, 'GPT-6.1 Sol');
  assert.equal(sol?.effort?.default, 'low');
  assert.deepEqual(
    sol?.effort?.values.map((effort) => effort.value),
    ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  );

  const terra = findCodexModel('gpt-6.1-terra');
  assert.equal(terra?.label, 'GPT-6.1 Terra');
  assert.equal(terra?.effort?.default, 'low');
  assert.deepEqual(
    terra?.effort?.values.map((effort) => effort.value),
    ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  );
});

test('lists only models the installed Codex CLI has metadata for', { skip: !resolveCodexCli() }, async () => {
  // Any other model still runs, but on fallback metadata: the CLI warns "Model
  // metadata ... not found" (the chat never shows it), sends no default effort
  // and leaves tools such as apply_patch out. The built-in catalog drops older
  // models. The CLI also matches a model by slug prefix, which hands it another
  // model's metadata, so each entry must be a slug.
  const { models } = JSON.parse(await runChatCodexCli(['debug', 'models', '--bundled'])) as {
    models: Array<{ slug: string }>;
  };
  const bundledSlugs = new Set(models.map((model) => model.slug));
  assert.deepEqual(
    CODEX_PREDEFINED_MODELS.OPTIONS
      .map((option) => option.value)
      .filter((value) => !bundledSlugs.has(value)),
    [],
  );
});

test('defaults Codex chats to a model the picker lists', () => {
  assert.ok(
    CODEX_PREDEFINED_MODELS.OPTIONS.some((option) => option.value === CODEX_PREDEFINED_MODELS.DEFAULT),
    `DEFAULT ${CODEX_PREDEFINED_MODELS.DEFAULT} is not a listed Codex model`,
  );
});
