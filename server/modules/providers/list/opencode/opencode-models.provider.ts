import type { ChildProcess } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import spawn from 'cross-spawn';

import { sessionsDb } from '@/modules/database/index.js';
import {
  getOpenCodeDataDir,
  listConfiguredProviders,
  readOpenCodeConfigs,
} from '@/modules/providers/list/opencode/opencode-config.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import { applySharedModelDescriptions, resolveChannelLabel } from '@/shared/model-descriptions.js';
import type {
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import {
  buildDefaultProviderCurrentActiveModel,
  getOpenCodeDatabasePath,
  readObjectRecord,
  readOptionalString,
} from '@/shared/utils.js';

/**
 * Curated OpenCode catalog shipped as immutable CloudCLI defaults.
 *
 * OpenCode routes by `<providerID>/<modelID>`, so this list mirrors the
 * providers `opencode models --verbose` reports: the OpenCode Zen gateway, the
 * OpenCode Go subscription gateway, and the Anthropic and OpenAI providers
 * OpenCode can address directly with the user's own credentials.
 */
export const OPENCODE_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    { value: 'opencode/gpt-5.6-sol', label: 'GPT 5.6 Sol' },
    { value: 'opencode/gpt-5.6-terra', label: 'GPT 5.6 Terra' },
    { value: 'opencode/gpt-5.6-luna', label: 'GPT 5.6 Luna' },
    { value: 'opencode/gpt-5.5', label: 'GPT 5.5' },
    { value: 'opencode/gpt-5.5-pro', label: 'GPT 5.5 Pro' },
    { value: 'opencode/gpt-5.4', label: 'GPT 5.4' },
    { value: 'opencode/gpt-5.4-pro', label: 'GPT 5.4 Pro' },
    { value: 'opencode/gpt-5.4-mini', label: 'GPT 5.4 Mini' },
    { value: 'opencode/gpt-5.4-nano', label: 'GPT 5.4 Nano' },
    { value: 'opencode/gpt-5.3-codex', label: 'GPT 5.3 Codex' },
    { value: 'opencode/gpt-5.3-codex-spark', label: 'GPT 5.3 Codex Spark' },
    { value: 'opencode/gpt-5.2', label: 'GPT 5.2' },
    { value: 'opencode/gpt-5.1', label: 'GPT 5.1' },
    { value: 'opencode/gpt-5', label: 'GPT 5' },
    { value: 'opencode/gpt-5-nano', label: 'GPT 5 Nano' },
    { value: 'opencode/claude-fable-5', label: 'Claude Fable 5' },
    { value: 'opencode/claude-opus-5', label: 'Claude Opus 5' },
    { value: 'opencode/claude-opus-4-8', label: 'Claude Opus 4.8' },
    { value: 'opencode/claude-opus-4-7', label: 'Claude Opus 4.7' },
    { value: 'opencode/claude-opus-4-6', label: 'Claude Opus 4.6' },
    { value: 'opencode/claude-opus-4-5', label: 'Claude Opus 4.5' },
    { value: 'opencode/claude-sonnet-5', label: 'Claude Sonnet 5' },
    { value: 'opencode/claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
    { value: 'opencode/claude-sonnet-4-5', label: 'Claude Sonnet 4.5' },
    { value: 'opencode/claude-haiku-4-5', label: 'Claude Haiku 4.5' },
    { value: 'opencode/gemini-3.6-flash', label: 'Gemini 3.6 Flash' },
    { value: 'opencode/gemini-3.5-flash', label: 'Gemini 3.5 Flash' },
    { value: 'opencode/gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite' },
    { value: 'opencode/gemini-3.1-pro', label: 'Gemini 3.1 Pro' },
    { value: 'opencode/gemini-3-flash', label: 'Gemini 3 Flash' },
    { value: 'opencode/grok-4.5', label: 'Grok 4.5' },
    { value: 'opencode/grok-build-0.1', label: 'Grok Build 0.1' },
    { value: 'opencode/qwen3.7-max', label: 'Qwen3.7 Max' },
    { value: 'opencode/qwen3.7-plus', label: 'Qwen3.7 Plus' },
    { value: 'opencode/qwen3.6-plus', label: 'Qwen3.6 Plus' },
    { value: 'opencode/qwen3.5-plus', label: 'Qwen3.5 Plus' },
    { value: 'opencode/deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
    { value: 'opencode/deepseek-v4-flash', label: 'DeepSeek V4 Flash' },
    { value: 'opencode/minimax-m3', label: 'MiniMax M3' },
    { value: 'opencode/minimax-m2.7', label: 'MiniMax M2.7' },
    { value: 'opencode/minimax-m2.5', label: 'MiniMax M2.5' },
    { value: 'opencode/glm-5.2', label: 'GLM 5.2' },
    { value: 'opencode/glm-5.1', label: 'GLM 5.1' },
    { value: 'opencode/kimi-k2.5', label: 'Kimi K2.5' },
    { value: 'opencode/kimi-k2.6', label: 'Kimi K2.6' },
    { value: 'opencode/kimi-k2.7-code', label: 'Kimi K2.7 Code' },
    { value: 'opencode/kimi-k3', label: 'Kimi K3' },
    { value: 'opencode/big-pickle', label: 'Big Pickle' },
    { value: 'opencode/mimo-v2.5-free', label: 'MiMo-V2.5 Free' },
    { value: 'opencode/laguna-s-2.1-free', label: 'Laguna S 2.1 Free' },
    { value: 'opencode/ling-3.0-flash-free', label: 'Ling-3.0-flash Free' },
    { value: 'opencode/north-mini-code-free', label: 'North Mini Code Free' },
    { value: 'opencode/nemotron-3-ultra-free', label: 'Nemotron 3 Ultra Free' },
    { value: 'opencode/deepseek-v4-flash-free', label: 'DeepSeek V4 Flash Free' },
    {
      value: 'opencode-go/grok-4.6',
      label: 'Grok 4.6',
      effort: {
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
      },
    },
    {
      value: 'opencode-go/glm-5.3-flash',
      label: 'GLM 5.3 Flash',
      effort: {
        values: [{ value: 'low' }, { value: 'high' }, { value: 'max' }],
      },
    },
    {
      value: 'opencode-go/glm-5.3',
      label: 'GLM 5.3',
      effort: {
        values: [{ value: 'low' }, { value: 'high' }, { value: 'max' }],
      },
    },
    {
      value: 'opencode-go/glm-5.2',
      label: 'GLM 5.2',
      effort: {
        values: [{ value: 'high' }, { value: 'max' }],
      },
    },
    { value: 'opencode-go/glm-5.1', label: 'GLM 5.1' },
    {
      value: 'opencode-go/gpt-5.6-luna',
      label: 'GPT 5.6 Luna',
      effort: {
        values: [
          { value: 'none' },
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
        ],
      },
    },
    {
      value: 'opencode-go/kimi-k3',
      label: 'Kimi K3',
      effort: {
        values: [{ value: 'max' }],
      },
    },
    { value: 'opencode-go/kimi-k2.7-code', label: 'Kimi K2.7 Code' },
    { value: 'opencode-go/kimi-k2.6', label: 'Kimi K2.6' },
    {
      value: 'opencode-go/longcat-2.0',
      label: 'LongCat 2.0',
      effort: {
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
      },
    },
    { value: 'opencode-go/mimo-v2.5', label: 'MiMo V2.5' },
    { value: 'opencode-go/mimo-v2.5-pro', label: 'MiMo V2.5 Pro' },
    {
      value: 'opencode-go/minimax-m4',
      label: 'MiniMax M4',
      effort: {
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
        ],
      },
    },
    {
      value: 'opencode-go/minimax-m3.1-flash',
      label: 'MiniMax M3.1 Flash',
      effort: {
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
        ],
      },
    },
    {
      value: 'opencode-go/minimax-m3',
      label: 'MiniMax M3',
      effort: {
        values: [{ value: 'none' }, { value: 'thinking' }],
      },
    },
    { value: 'opencode-go/minimax-m2.7', label: 'MiniMax M2.7' },
    {
      value: 'opencode-go/muse-spark-1.3-contributor',
      label: 'Muse Spark 1.3 Contributor',
      effort: {
        values: [
          { value: 'minimal' },
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
        ],
      },
    },
    {
      value: 'opencode-go/muse-spark-1.2-contributor',
      label: 'Muse Spark 1.2 Contributor',
      effort: {
        values: [
          { value: 'minimal' },
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
        ],
      },
    },
    {
      value: 'opencode-go/qwen3.8-max',
      label: 'Qwen3.8 Max',
      effort: {
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'xhigh' }],
      },
    },
    {
      value: 'opencode-go/qwen3.8-flash',
      label: 'Qwen3.8 Flash',
      effort: {
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'xhigh' }],
      },
    },
    { value: 'opencode-go/qwen3.7-max', label: 'Qwen3.7 Max' },
    { value: 'opencode-go/qwen3.7-plus', label: 'Qwen3.7 Plus' },
    { value: 'opencode-go/qwen3.6-plus', label: 'Qwen3.6 Plus' },
    {
      value: 'opencode-go/deepseek-v4-pro',
      label: 'DeepSeek V4 Pro',
      effort: {
        values: [{ value: 'high' }, { value: 'max' }],
      },
    },
    {
      value: 'opencode-go/deepseek-v4-flash',
      label: 'DeepSeek V4 Flash',
      effort: {
        values: [{ value: 'low' }, { value: 'high' }, { value: 'max' }],
      },
    },
    {
      value: 'opencode-go/deepseek-v4-flash-vision-exp',
      label: 'DeepSeek V4 Flash Vision Exp',
      effort: {
        values: [{ value: 'low' }, { value: 'high' }, { value: 'max' }],
      },
    },
    {
      value: 'opencode-go/hy4-preview',
      label: 'Hy4 Preview',
      effort: {
        values: [{ value: 'none' }, { value: 'high' }],
      },
    },
    {
      value: 'opencode-go/hy3',
      label: 'Hy3',
      effort: {
        values: [{ value: 'none' }, { value: 'low' }, { value: 'high' }],
      },
    },
    {
      value: 'opencode-go/omen-alpha',
      label: 'Omen Alpha',
      effort: {
        values: [{ value: 'low' }, { value: 'high' }],
      },
    },
    { value: 'anthropic/claude-opus-5', label: 'Claude Opus 5' },
    { value: 'anthropic/claude-opus-5-fast', label: 'Claude Opus 5 Fast' },
    { value: 'anthropic/claude-fable-5', label: 'Claude Fable 5' },
    { value: 'anthropic/claude-sonnet-5', label: 'Claude Sonnet 5' },
    { value: 'anthropic/claude-opus-4-8', label: 'Claude Opus 4.8' },
    { value: 'anthropic/claude-opus-4-8-fast', label: 'Claude Opus 4.8 Fast' },
    { value: 'anthropic/claude-opus-4-7', label: 'Claude Opus 4.7' },
    { value: 'anthropic/claude-opus-4-7-fast', label: 'Claude Opus 4.7 Fast' },
    { value: 'anthropic/claude-opus-4-6', label: 'Claude Opus 4.6' },
    { value: 'anthropic/claude-opus-4-6-fast', label: 'Claude Opus 4.6 Fast' },
    { value: 'anthropic/claude-opus-4-5', label: 'Claude Opus 4.5 (latest)' },
    { value: 'anthropic/claude-opus-4-5-20251101', label: 'Claude Opus 4.5' },
    { value: 'anthropic/claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
    { value: 'anthropic/claude-sonnet-4-5', label: 'Claude Sonnet 4.5 (latest)' },
    { value: 'anthropic/claude-sonnet-4-5-20250929', label: 'Claude Sonnet 4.5' },
    { value: 'anthropic/claude-haiku-4-5', label: 'Claude Haiku 4.5 (latest)' },
    { value: 'anthropic/claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5' },
    { value: 'openai/gpt-5.6', label: 'GPT-5.6' },
    { value: 'openai/gpt-5.6-fast', label: 'GPT-5.6 Fast' },
    { value: 'openai/gpt-5.6-pro', label: 'GPT-5.6 Pro' },
    { value: 'openai/gpt-5.6-sol', label: 'GPT-5.6 Sol' },
    { value: 'openai/gpt-5.6-sol-fast', label: 'GPT-5.6 Sol Fast' },
    { value: 'openai/gpt-5.6-sol-pro', label: 'GPT-5.6 Sol Pro' },
    { value: 'openai/gpt-5.6-terra', label: 'GPT-5.6 Terra' },
    { value: 'openai/gpt-5.6-terra-fast', label: 'GPT-5.6 Terra Fast' },
    { value: 'openai/gpt-5.6-terra-pro', label: 'GPT-5.6 Terra Pro' },
    { value: 'openai/gpt-5.6-luna', label: 'GPT-5.6 Luna' },
    { value: 'openai/gpt-5.6-luna-fast', label: 'GPT-5.6 Luna Fast' },
    { value: 'openai/gpt-5.6-luna-pro', label: 'GPT-5.6 Luna Pro' },
    { value: 'openai/gpt-5.5', label: 'GPT-5.5' },
    { value: 'openai/gpt-5.5-fast', label: 'GPT-5.5 Fast' },
    { value: 'openai/gpt-5.4', label: 'GPT-5.4' },
    { value: 'openai/gpt-5.4-fast', label: 'GPT-5.4 Fast' },
    { value: 'openai/gpt-5.4-mini', label: 'GPT-5.4 mini' },
    { value: 'openai/gpt-5.4-mini-fast', label: 'GPT-5.4 mini Fast' },
    { value: 'openai/gpt-5.3-codex-spark', label: 'GPT-5.3 Codex Spark' },
  ],
  DEFAULT: 'opencode/gpt-5.6-terra',
};

/** Provider API keys OpenCode reads straight from the environment. */
const OPENCODE_ENV_PROVIDER_IDS: Record<string, string> = {
  OPENCODE_API_KEY: 'opencode',
  ANTHROPIC_API_KEY: 'anthropic',
  OPENAI_API_KEY: 'openai',
};

/**
 * How long `opencode models` may take before the static catalog stands in.
 *
 * Listing is CPU-bound: about 3 s with cores to spare, about 5 s on one core,
 * and from about 10 s to over 30 s on one core that other work also uses (a
 * small container or VPS, a loaded host). There every listing is that slow,
 * not only the first. A 5 s budget kept failing on such hosts, so the picker
 * stayed on the static catalog, which offers models this OpenCode refuses to
 * run (instead of the user's own) when the install's providers cannot be
 * read. When the first listing after a start takes longer than this, the
 * static catalog still stands in until a later background refresh finishes
 * in time. Only the
 * first catalog read after a start waits this long; later ones are served
 * from the cache.
 */
const OPENCODE_MODELS_TIMEOUT_MS = 30_000;
/** How long a successful `opencode models` listing is served before it is refreshed. */
const OPENCODE_MODELS_CACHE_TTL_MS = 5 * 60_000;
/**
 * Empty listings (CLI missing, failed or timed out) are retried sooner, so a
 * transient failure does not pin the static fallback, or the previous listing
 * a failed refresh keeps in place.
 */
const OPENCODE_MODELS_EMPTY_CACHE_TTL_MS = 30_000;
const OPENCODE_MODEL_REFERENCE_PATTERN = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._/:+-]*$/i;

/**
 * Reads model references from the local OpenCode CLI without invoking a shell.
 *
 * Model availability can differ by account and changes independently of
 * CloudCLI releases, so `opencode models` is the source of truth. The CLI
 * output is deliberately treated as untrusted: only standalone,
 * fully-qualified `<provider>/<model>` lines are accepted.
 *
 * The CLI writes to a private temp file, read once it has exited, rather than
 * to a pipe: Node's pipe is a socket that holds only about 170 small writes
 * until it is read, and OpenCode exits 0 without the rest of its listing once
 * that is full. On a busy host, where CloudCLI reads late, the piped listing
 * came through cut short and was cached as complete.
 */
const readInstalledOpenCodeModels = async (): Promise<string[]> => {
  const outputDir = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-opencode-models-'));
  try {
    const outputPath = path.join(outputDir, 'models.txt');
    const output = openSync(outputPath, 'w');
    let child: ChildProcess;
    try {
      child = spawn('opencode', ['models'], {
        stdio: ['ignore', output, 'ignore'],
        shell: false,
      });
    } finally {
      // The child holds its own handle on the file.
      closeSync(output);
    }

    const exitCode = await new Promise<number | null>((resolve) => {
      const timeout = setTimeout(() => {
        child.kill();
        resolve(null);
      }, OPENCODE_MODELS_TIMEOUT_MS);
      const finish = (code: number | null): void => {
        clearTimeout(timeout);
        resolve(code);
      };
      child.on('error', () => finish(null));
      child.on('close', finish);
    });
    // A failed or timed-out run may have written part of a listing, which must
    // not be cached as a complete one; an empty result takes the short retry
    // path instead.
    if (exitCode !== 0) {
      return [];
    }

    const models = new Set<string>();
    for (const line of (await readFile(outputPath, 'utf8')).split(/\r?\n/)) {
      const model = line.trim();
      if (OPENCODE_MODEL_REFERENCE_PATTERN.test(model)) {
        models.add(model);
      }
    }
    return [...models];
  } finally {
    // Best effort: on Windows a CLI that outlived its kill (behind the .cmd
    // shim) still holds the file, which then stays in the temp dir.
    await rm(outputDir, { recursive: true, force: true }).catch(() => undefined);
  }
};

const readOpenCodeJsonFile = async (filePath: string): Promise<Record<string, unknown> | null> => {
  try {
    return readObjectRecord(JSON.parse(await readFile(filePath, 'utf8')));
  } catch {
    // The auth store is plain JSON written by OpenCode itself; a missing or
    // unreadable one simply contributes nothing. Config files are JSONC and
    // go through the shared config reader instead.
    return null;
  }
};

/**
 * Collects the model rows one `provider.<id>` block declares in the user's
 * global OpenCode config.
 *
 * OpenCode takes a provider's `models` as a map keyed by the model id the CLI
 * routes with, so the `<providerID>/<modelID>` value the picker needs can be
 * composed here without asking the CLI. `group` carries the provider id so the
 * client renders one heading per configured provider, mirroring how the Pi
 * adapter tags the vendors it reads from the user's own `models.json`.
 *
 * Picker subtitles come exclusively from the shared model-descriptions map
 * (channel-qualified entries first), applied by the caller after catalog
 * assembly; config rows never carry their own description.
 */
const collectConfiguredOpenCodeModelOptions = (
  providerId: string,
  providerName: string,
  models: unknown,
  options: Map<string, ProviderModelOption>,
): void => {
  for (const [rawModelId, rawModel] of Object.entries(readObjectRecord(models) ?? {})) {
    const modelId = rawModelId.trim();
    if (!modelId) {
      continue;
    }

    const model = readObjectRecord(rawModel);
    const value = `${providerId}/${modelId}`;
    // Both files may declare the same provider; the last one read wins, which
    // matches the order OpenCode itself loads them in.
    options.set(value, {
      value,
      label: readOptionalString(model?.name) ?? modelId,
      group: resolveChannelLabel(providerId),
    });
  }
};

/**
 * Reads what this OpenCode install can route to: the provider ids the picker
 * may offer, plus the models the user declared for those providers.
 *
 * OpenCode resolves `<providerID>/<modelID>` against the providers the user has
 * connected, and rejects anything else outright - `Model
 * opencode/claude-sonnet-4-6 is not valid` is what a run gets for asking for an
 * OpenCode Zen model on a machine that only has an Anthropic key. The curated
 * catalog spans every provider OpenCode can address, so it has to be narrowed
 * to this machine's providers before it reaches the model picker.
 *
 * The provider ids alone cannot describe a provider that carries its own
 * `provider` block (a gateway such as WorkBuddy or a self-hosted endpoint),
 * because OpenCode's built-in catalog does not cover it and its models live
 * only in the config - hence the second half of this result. Custom config
 * passed through `OPENCODE_CONFIG` (a file path) or `OPENCODE_CONFIG_CONTENT`
 * (inline JSONC) is read too, so providers declared there are not filtered out
 * of the catalog. Providers count whether they are declared under v1's
 * `provider` or v2's `providers`, with or without a key, except that a v2 entry
 * never starts a filter on its own (see below).
 *
 * `connectedProviderIds` is null when nothing can be read at all, so the caller
 * keeps the full catalog rather than leaving the picker empty. Providers
 * declared only in a project-level `opencode.json` are not visible here; the
 * null fallback and the env-key sweep keep those installs on the full list.
 *
 * Consumed by `OpenCodeProviderModels.getSupportedModels`.
 */
const readOpenCodeConfigState = async (): Promise<{
  connectedProviderIds: Set<string> | null;
  configuredOptions: ProviderModelOption[];
}> => {
  const providerIds = new Set<string>();
  const configuredOptions = new Map<string, ProviderModelOption>();

  const auth = await readOpenCodeJsonFile(path.join(getOpenCodeDataDir(), 'auth.json'));
  for (const [providerId, credential] of Object.entries(auth ?? {})) {
    if (readObjectRecord(credential)) {
      providerIds.add(providerId);
    }
  }

  // `readOpenCodeConfigs` covers the global files, `OPENCODE_CONFIG_DIR`,
  // `OPENCODE_CONFIG`, `OPENCODE_CONFIG_CONTENT` and `XDG_CONFIG_HOME`, and
  // parses JSONC — one reader for every caller.
  const sources = await readOpenCodeConfigs();
  const configuredProviders = listConfiguredProviders(sources);
  for (const { id, section } of configuredProviders) {
    if (section === 'provider') {
      // A block that only sets credentials still makes the provider routable.
      providerIds.add(id);
    }
  }

  for (const { config } of sources) {
    for (const sectionKey of ['provider', 'providers'] as const) {
      for (const [providerId, rawProvider] of Object.entries(readObjectRecord(config[sectionKey]) ?? {})) {
        const provider = readObjectRecord(rawProvider);
        collectConfiguredOpenCodeModelOptions(
          providerId,
          readOptionalString(provider?.name) ?? providerId,
          provider?.models,
          configuredOptions,
        );
      }
    }
  }

  for (const [envKey, providerId] of Object.entries(OPENCODE_ENV_PROVIDER_IDS)) {
    if (readOptionalString(process.env[envKey])) {
      providerIds.add(providerId);
    }
  }

  const options = [...configuredOptions.values()];

  // Nothing readable at all: the caller keeps the full catalog rather than
  // filtering it down to nothing.
  if (providerIds.size === 0) {
    return { connectedProviderIds: null, configuredOptions: options };
  }

  // v2 keeps its logins in its own database, which is not read here, so a v2
  // `providers` entry cannot show what else is connected. It joins a filter
  // something else started, but never starts one: alone it would hide the
  // models of every provider logged in through v2.
  for (const { id, section } of configuredProviders) {
    if (section === 'providers') {
      providerIds.add(id);
    }
  }

  return { connectedProviderIds: providerIds, configuredOptions: options };
};

/**
 * Narrows a catalog to the providers OpenCode can route to, then appends the
 * models the user declared in their own config.
 *
 * Curated options stay ahead of the configured ones so the shipped ordering and
 * default survive on every install that still has a curated provider, and a
 * configured value that repeats a curated one is dropped rather than listed
 * twice. The default has to move with the list: leaving it on an OpenCode Zen
 * model would hand every new session a model the CLI refuses to run, and an
 * install whose providers are all configured has no curated option to fall back
 * to.
 *
 * Consumed by `OpenCodeProviderModels.getSupportedModels`.
 */
const buildOpenCodeCatalog = (
  definition: ProviderModelsDefinition,
  connectedProviderIds: Set<string> | null,
  configuredOptions: ProviderModelOption[],
): ProviderModelsDefinition => {
  // Static curated rows predate per-channel grouping: tag each with its
  // provider prefix so channel names render as menu headings (matching the
  // configured rows) instead of living in per-model description data.
  const tagChannel = (option: ProviderModelOption): ProviderModelOption =>
    option.group ? option : { ...option, group: resolveChannelLabel(option.value.split('/')[0]) };
  const options = (connectedProviderIds
    ? definition.OPTIONS.filter((option) => connectedProviderIds.has(option.value.split('/')[0]))
    : [...definition.OPTIONS]
  ).map(tagChannel);

  const listed = new Set(options.map((option) => option.value));
  for (const option of configuredOptions) {
    if (listed.has(option.value)) {
      continue;
    }
    listed.add(option.value);
    options.push(option);
  }

  return {
    ...definition,
    OPTIONS: applySharedModelDescriptions(options),
    DEFAULT: options.some((option) => option.value === definition.DEFAULT)
      ? definition.DEFAULT
      : options[0]?.value ?? '',
  };
};

/** Curated options by model id, so discovered ids keep their labels and effort levels. */
const OPENCODE_PREDEFINED_OPTIONS_BY_VALUE = new Map(
  OPENCODE_PREDEFINED_MODELS.OPTIONS.map((option) => [option.value, option]),
);

const createDiscoveredOpenCodeModels = (
  modelReferences: string[],
  connectedProviderIds: Set<string> | null,
): ProviderModelsDefinition | null => {
  const options = modelReferences
    .filter((model) => !connectedProviderIds || connectedProviderIds.has(model.split('/')[0]))
    .map((value) => {
      const predefined = OPENCODE_PREDEFINED_OPTIONS_BY_VALUE.get(value);
      if (predefined) {
        return predefined;
      }

      const [providerId, ...modelIdParts] = value.split('/');
      return {
        value,
        label: modelIdParts.join('/'),
        description: providerId,
      };
    });

  return options.length > 0
    ? { OPTIONS: options, DEFAULT: options[0].value }
    : null;
};

const parseOpenCodeSessionModelValue = (rawModel: unknown): string | null => {
  if (typeof rawModel === 'string') {
    const trimmed = rawModel.trim();
    if (!trimmed) {
      return null;
    }

    try {
      return parseOpenCodeSessionModelValue(JSON.parse(trimmed));
    } catch {
      return trimmed;
    }
  }

  const record = readObjectRecord(rawModel);
  if (!record) {
    return null;
  }

  const modelId = readOptionalString(record.id)
    ?? readOptionalString(record.model)
    ?? readOptionalString(record.name)
    ?? readOptionalString(record.value);
  if (!modelId) {
    return null;
  }

  // OpenCode persists the provider and model id in separate fields (for
  // example {"id":"z-ai/glm-5.3-flash","providerID":"openrouter"}), and its
  // CLI's `--model` flag only accepts the composed `<providerID>/<modelID>`
  // form. Compose it here so a resumed session resolves the same model
  // instead of failing with an unknown-model error.
  const providerId = readOptionalString(record.providerID)
    ?? readOptionalString(record.providerId);
  if (providerId && !modelId.startsWith(`${providerId}/`)) {
    return `${providerId}/${modelId}`;
  }

  return modelId;
};

/** Provider registry model adapter for OpenCode predefined models and session metadata. */
export class OpenCodeProviderModels implements IProviderModels {
  /** Last `opencode models` listing and when it stops being fresh. */
  private cachedModelReferences: { references: string[]; expiresAt: number } | null = null;

  /** In-flight CLI read, shared so concurrent picker loads spawn one process. */
  private pendingModelReferences: Promise<string[]> | null = null;

  /** Used by the provider registry and focused adapter tests to read local OpenCode models. */
  constructor(
    private readonly readModels = readInstalledOpenCodeModels,
    private readonly now: () => number = Date.now,
  ) {}

  private refreshModelReferences(): Promise<string[]> {
    this.pendingModelReferences ??= this.readModels()
      // The picker remains available when a local CLI invocation fails.
      .catch(() => [] as string[])
      .then((listed) => {
        // A failed refresh keeps the last good listing, retried on the short
        // schedule, instead of putting the static catalog back in the picker.
        const references = listed.length > 0
          ? listed
          : this.cachedModelReferences?.references ?? [];
        const ttl = listed.length > 0
          ? OPENCODE_MODELS_CACHE_TTL_MS
          : OPENCODE_MODELS_EMPTY_CACHE_TTL_MS;
        this.cachedModelReferences = { references, expiresAt: this.now() + ttl };
        return references;
      })
      .finally(() => {
        this.pendingModelReferences = null;
      });
    return this.pendingModelReferences;
  }

  /**
   * Serves the cached CLI listing, refreshing it in the background once stale.
   *
   * Spawning `opencode models` takes seconds and every picker load asks for
   * the catalog, so only the first read after startup waits on the CLI.
   */
  private async readModelReferences(): Promise<string[]> {
    if (!this.cachedModelReferences) {
      return this.refreshModelReferences();
    }
    if (this.now() >= this.cachedModelReferences.expiresAt) {
      void this.refreshModelReferences();
    }
    return this.cachedModelReferences.references;
  }

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    const [{ connectedProviderIds, configuredOptions }, modelReferences] = await Promise.all([
      readOpenCodeConfigState(),
      this.readModelReferences(),
    ]);
    const discovered = createDiscoveredOpenCodeModels(modelReferences, connectedProviderIds);

    // The CLI listing is what this install can actually route to, so it is the
    // primary source; the curated catalog only stands in when discovery
    // produced nothing (no CLI on this machine, or an upgrade that changed its
    // output). Configured providers are appended either way, because a gateway
    // declared only in the user's own config has no built-in catalog entry -
    // without them the picker would drop the providers this fork exists for.
    return buildOpenCodeCatalog(
      discovered ?? OPENCODE_PREDEFINED_MODELS,
      connectedProviderIds,
      configuredOptions,
    );
  }

  async getCurrentActiveModel(sessionId?: string): Promise<ProviderCurrentActiveModel> {
    if (!sessionId?.trim()) {
      return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
    }

    // OpenCode's `session` table is keyed by its own session id, so the stable
    // app id has to be translated first; sessions discovered on disk store the
    // provider id in both columns and resolve to themselves.
    const providerSessionId = sessionsDb.getSessionById(sessionId)?.provider_session_id ?? sessionId;

    try {
      const dbPath = getOpenCodeDatabasePath();
      const db = new Database(dbPath, { readonly: true, fileMustExist: true });

      try {
        const row = db.prepare(`
          SELECT
            s.id AS sessionId,
            s.model AS model,
            s.agent AS agent,
            s.directory AS directory,
            s.time_updated AS timeUpdated,
            s.time_created AS timeCreated
          FROM session s
          WHERE s.id = ?
          ORDER BY COALESCE(s.time_updated, s.time_created, 0) DESC
          LIMIT 1
        `).get(providerSessionId) as {
          sessionId?: string;
          model?: unknown;
          agent?: string | null;
          directory?: string | null;
          timeUpdated?: number | null;
          timeCreated?: number | null;
        } | undefined;

        const model = parseOpenCodeSessionModelValue(row?.model);
        if (model) {
          return {
            model,
          };
        }
      } finally {
        db.close();
      }
    } catch {
      // Fall through to the curated default when OpenCode session lookup fails.
    }

    return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
  }
}
