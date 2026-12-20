import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import TOML from '@iarna/toml';

import { CodexProviderAuth } from '@/modules/providers/list/codex/codex-auth.provider.js';
import { createCodexProcessEnv, resolveCodexCli } from '@/modules/providers/list/codex/codex-cli.js';
import { bedrockModelsService } from '@/modules/providers/services/bedrock-models.service.js';
import { providerSettingsSourceService } from '@/modules/providers/services/provider-settings-source.service.js';
import { DEFAULT_CODEX_CONFIG_PATH, resolveCodexConfigOverrides } from '@/shared/codex-config.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import {
  applySharedModelDescriptions,
  resolveChannelFromProfileFile,
} from '@/shared/model-descriptions.js';
import type {
  BedrockTarget,
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import {
  buildDefaultProviderCurrentActiveModel,
  formatBedrockGeography,
  readObjectRecord,
  readOptionalString,
} from '@/shared/utils.js';

/** Curated Codex catalog shipped as immutable CloudCLI defaults. */
export const CODEX_PREDEFINED_MODELS: ProviderModelsDefinition = {
  // Chats run the Codex CLI installed on PATH, which takes model metadata from
  // its own built-in catalog (`codex debug models --bundled`), from a slug-prefix
  // match against that catalog, or (signed in to ChatGPT) from OpenAI's remote
  // catalog; anything else runs on fallback metadata. So every entry must be
  // one of the built-in catalog's exact slugs, which codex-models.test.ts checks.
  OPTIONS: [
    {
      value: 'gpt-6-astra',
      label: 'GPT-6 Astra',
      description: 'Our most capable model for complex, demanding work.',
      effort: {
        default: 'medium',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-6.1-sol',
      label: 'GPT-6.1 Sol',
      description: 'Latest workhorse model for coding and everyday work.',
      effort: {
        default: 'low',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-6.1-terra',
      label: 'GPT-6.1 Terra',
      description: 'Balanced agentic coding model for everyday work.',
      effort: {
        default: 'low',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-6-sol',
      label: 'GPT-6 Sol',
      description: 'Workhorse model for coding and everyday work.',
      effort: {
        default: 'medium',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-6-luna',
      label: 'GPT-6 Luna',
      description: 'Fast and affordable model for easier tasks.',
      effort: {
        default: 'medium',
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
      value: 'gpt-5.6-sol',
      label: 'GPT-5.6 Sol',
      effort: {
        default: 'low',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-5.6-terra',
      label: 'GPT-5.6 Terra',
      effort: {
        default: 'medium',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-5.6-luna',
      label: 'GPT-5.6 Luna',
      effort: {
        default: 'medium',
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
      value: 'gpt-5.5',
      label: 'GPT-5.5',
      description: 'Frontier model for complex coding, research, and real-world work.',
      effort: {
        default: 'medium',
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
      },
    },
  ],
  DEFAULT: 'gpt-5.6-sol',
};

/**
 * The subset of `~/.codex/config.toml` that describes which model Codex is
 * configured to run and where its model catalog JSON lives. CC Switch and other
 * config managers write both fields, so this is what makes the UI's Codex list
 * reflect the tool's real configuration instead of only the curated defaults.
 */
type CodexConfig = {
  model?: string;
  modelCatalogPath?: string;
  modelReasoningEffort?: string;
};

const readCodexConfig = async (configPath: string): Promise<CodexConfig | null> => {
  try {
    const raw = await readFile(configPath, 'utf8');
    const parsed = readObjectRecord(TOML.parse(raw));
    if (!parsed) {
      return null;
    }

    const model = readOptionalString(parsed.model);
    const catalogFile = readOptionalString(parsed.model_catalog_json);

    return {
      model,
      modelCatalogPath: catalogFile
        ? path.resolve(path.dirname(configPath), catalogFile)
        : undefined,
      modelReasoningEffort: readOptionalString(parsed.model_reasoning_effort),
    };
  } catch {
    return null;
  }
};

/**
 * Maps one entry of a Codex model catalog JSON (the file referenced by
 * `model_catalog_json` in `config.toml`, written by CC Switch and friends) to
 * a UI model option. `supported_reasoning_levels` becomes the effort picker
 * values so per-model reasoning limits survive into the composer.
 */
const toCatalogModelOption = (entry: unknown): ProviderModelOption | null => {
  const record = readObjectRecord(entry);
  if (!record) {
    return null;
  }

  const value = readOptionalString(record.slug);
  if (!value) {
    return null;
  }

  const label = readOptionalString(record.display_name) ?? value;
  const description = readOptionalString(record.description);
  const effortValues = (Array.isArray(record.supported_reasoning_levels)
    ? record.supported_reasoning_levels
    : []
  )
    .map((level): NonNullable<ProviderModelOption['effort']>['values'][number] | null => {
      const levelRecord = readObjectRecord(level);
      if (!levelRecord) {
        return null;
      }

      const effort = readOptionalString(levelRecord.effort);
      if (!effort) {
        return null;
      }

      return {
        value: effort,
        description: readOptionalString(levelRecord.description),
      };
    })
    .filter((level): level is NonNullable<ProviderModelOption['effort']>['values'][number] => level !== null);

  return {
    value,
    label,
    ...(description ? { description } : {}),
    ...(effortValues.length > 0 ? { effort: { values: effortValues } } : {}),
  };
};

type CodexModelCatalog = {
  options: ProviderModelOption[];
  notice?: string;
};

const readCodexCatalogModels = async (catalogPath: string): Promise<CodexModelCatalog> => {
  try {
    const raw = await readFile(catalogPath, 'utf8');
    const parsed = readObjectRecord(JSON.parse(raw) as unknown);
    const entries = Array.isArray(parsed?.models) ? parsed.models : [];
    const notice = readOptionalString(parsed?.notice);
    return {
      options: entries
        .map(toCatalogModelOption)
        .filter((option): option is ProviderModelOption => option !== null),
      ...(notice ? { notice } : {}),
    };
  } catch {
    return { options: [] };
  }
};

/** Prefix Magpie uses for the Codex-account twin of a subscription model. */
const CODEX_ACCOUNT_ROUTE_PREFIX = 'codex/';
/** Picker group for the ChatGPT subscription's own Codex models. */
const CODEX_SUBSCRIPTION_GROUP = 'ChatGPT 订阅';
/** Picker group for models reached through the Magpie gateway. */
const MAGPIE_MODEL_GROUP = 'Magpie';
/** Source suffix for Magpie's `codex/<slug>` routes. */
const CODEX_ACCOUNT_SOURCE_LABEL = 'Codex 账号';

const titleCaseWord = (word: string): string => (
  word ? `${word[0].toUpperCase()}${word.slice(1).toLowerCase()}` : word
);

/**
 * Normalizes Magpie's raw catalog display names to the curated catalog's
 * naming style: `GPT-6.3-Astra` becomes `GPT-6.3 Astra`, and raw slugs such as
 * `claude-sonnet-5-5-vip` become `Claude Sonnet 5.5 Vip`. Source suffixes after
 * ` · ` are preserved.
 */
const normalizeCodexCatalogLabel = (label: string): string => {
  const separator = label.indexOf(' · ');
  const name = separator === -1 ? label : label.slice(0, separator);
  const suffix = separator === -1 ? '' : label.slice(separator);
  const gptMatch = /^(GPT-\d+(?:\.\d+)?)-(.+)$/.exec(name);
  if (gptMatch) {
    return `${gptMatch[1]} ${gptMatch[2]}${suffix}`;
  }
  const claudeMatch = /^claude-(opus|sonnet|haiku)-(\d+)-(\d+)(?:-(.+))?$/i.exec(name);
  if (claudeMatch) {
    const [, family, major, minor, rest] = claudeMatch;
    const restLabel = rest
      ? ` ${rest.split('-').filter(Boolean).map(titleCaseWord).join(' ')}`
      : '';
    return `Claude ${titleCaseWord(family)} ${major}.${minor}${restLabel}${suffix}`;
  }
  return label;
};

/** Uses the curated label of the bare twin for Magpie's `codex/<slug>` rows. */
const resolveCodexTwinLabel = (option: ProviderModelOption): string => {
  const bareValue = option.value.slice(CODEX_ACCOUNT_ROUTE_PREFIX.length);
  const curated = CODEX_PREDEFINED_MODELS.OPTIONS.find(
    (candidate) => candidate.value === bareValue,
  );
  return curated?.label ?? normalizeCodexCatalogLabel(option.label);
};

/**
 * Splits a Magpie Codex catalog into the subscription's own models and
 * Magpie's models. The desktop catalog Magpie writes beside the Codex app
 * carries the ChatGPT backend's models under bare slugs (`gpt-...`) and the
 * same models again under Magpie's `codex/<slug>` route, plus Magpie's other
 * providers (routing groups, 午安 AI). When both forms of any model are
 * present, bare rows go under the subscription heading and every prefixed row
 * under Magpie, so both stay listed and are told apart by their provider.
 * Labels use one naming style, with `codex/<slug>` rows carrying a
 * ` · Codex 账号` source suffix like the other Magpie routes. The subscription
 * rows drop their generic provider description; every Magpie row uses the same
 * `<label> via magpie` subtitle. Other catalogs (no `codex/<slug>` twin) stay
 * ungrouped.
 */
const groupCodexCatalogSources = (options: ProviderModelOption[]): ProviderModelOption[] => {
  const values = new Set(options.map((option) => option.value));
  const hasMagpieTwin = options.some(
    (option) =>
      option.value.startsWith(CODEX_ACCOUNT_ROUTE_PREFIX)
      && values.has(option.value.slice(CODEX_ACCOUNT_ROUTE_PREFIX.length)),
  );
  if (!hasMagpieTwin) {
    return options;
  }
  return options.map((option) => {
    if (!option.value.includes('/')) {
      const subscriptionOption: ProviderModelOption = {
        ...option,
        label: normalizeCodexCatalogLabel(option.label),
        group: CODEX_SUBSCRIPTION_GROUP,
      };
      delete subscriptionOption.description;
      return subscriptionOption;
    }
    const label = option.value.startsWith(CODEX_ACCOUNT_ROUTE_PREFIX)
      ? `${resolveCodexTwinLabel(option)} · ${CODEX_ACCOUNT_SOURCE_LABEL}`
      : normalizeCodexCatalogLabel(option.label);
    return {
      ...option,
      label,
      description: `${label} via magpie`,
      group: MAGPIE_MODEL_GROUP,
    };
  });
};

const CODEX_CLI_CATALOG_TIMEOUT_MS = 30_000;
// The catalog holds each model's base instructions and runs to several hundred kilobytes.
const CODEX_CLI_CATALOG_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Asks the Codex CLI for its model catalog, as parsed JSON. Under a Bedrock
 * model provider the CLI answers with the ids that provider takes. It reads
 * them from a table it ships: the answer is the same in every Region and for
 * every account, and says nothing about what Bedrock has.
 */
const readCodexCliCatalog = (): Promise<unknown> => new Promise((resolve, reject) => {
  const cli = resolveCodexCli();
  if (!cli) {
    reject(new Error('The Codex CLI is not installed.'));
    return;
  }

  const child = execFile(
    cli.executablePath,
    ['debug', 'models'],
    {
      cwd: os.homedir(),
      env: createCodexProcessEnv(cli),
      timeout: CODEX_CLI_CATALOG_TIMEOUT_MS,
      maxBuffer: CODEX_CLI_CATALOG_MAX_BYTES,
    },
    (error, stdout) => {
      if (error) {
        reject(new Error(`The Codex CLI could not list its models: ${error.message.split('\n')[0]}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error('The Codex CLI printed a model list that is not JSON.'));
      }
    },
  );
  child.stdin?.end();
});

/**
 * Maps the Codex CLI's catalog to model options, keeping the models Bedrock
 * reports as available. `availableIds` is null when Bedrock could not be
 * asked, and every model the CLI lists is then kept.
 *
 * Label and description come from the built-in catalog's row of the same
 * model, where it has one. The label of an inference profile names its
 * geography. The effort levels are the CLI's own.
 */
const buildCodexBedrockModelOptions = (
  cliCatalog: unknown,
  availableIds: Set<string> | null,
): ProviderModelOption[] => {
  const models: unknown = readObjectRecord(cliCatalog)?.models;
  const options: ProviderModelOption[] = [];
  for (const entry of Array.isArray(models) ? models : []) {
    const model = readObjectRecord(entry);
    const id = readOptionalString(model?.slug);
    if (!id || model?.visibility !== 'list' || (availableIds && !availableIds.has(id))) {
      continue;
    }

    // `openai.gpt-6-sol` and `us.openai.gpt-6-sol` are both the built-in `gpt-6-sol`.
    const vendorIndex = id.indexOf('openai.');
    const builtInId = vendorIndex === -1 ? id : id.slice(vendorIndex + 'openai.'.length);
    const builtIn = CODEX_PREDEFINED_MODELS.OPTIONS.find((option) => option.value === builtInId);
    const label = builtIn?.label ?? readOptionalString(model?.display_name) ?? id;
    const geography = formatBedrockGeography(id, 'openai');
    const description = builtIn?.description ?? readOptionalString(model?.description);
    const effortLevels: unknown = model?.supported_reasoning_levels;
    const effortValues = (Array.isArray(effortLevels) ? effortLevels : [])
      .map((level) => readOptionalString(readObjectRecord(level)?.effort))
      .filter((value): value is string => Boolean(value));
    const defaultEffort = readOptionalString(model?.default_reasoning_level);
    options.push({
      value: id,
      label: geography ? `${label} (${geography})` : label,
      ...(description ? { description } : {}),
      ...(effortValues.length > 0
        ? {
          effort: {
            ...(defaultEffort ? { default: defaultEffort } : {}),
            values: effortValues.map((value) => ({ value })),
          },
        }
        : {}),
    });
  }
  return options;
};

/** The neighbours this adapter reads Amazon Bedrock through, replaceable in tests. */
type CodexProviderModelsDependencies = {
  /** Overrides the config.toml path; the string constructor form sets this too. */
  configPath?: string;
  readBedrockTarget?: () => Promise<BedrockTarget | null>;
  loadBedrockCatalog?: typeof bedrockModelsService.loadCatalog;
  readCliCatalog?: () => Promise<unknown>;
  readConfiguredModel?: () => Promise<string | undefined>;
};

/** Provider registry model adapter for Codex config-driven, Bedrock, and predefined models. */
export class CodexProviderModels implements IProviderModels {
  private readonly configPath: string | null;
  private readonly readBedrockTarget: () => Promise<BedrockTarget | null>;
  private readonly loadBedrockCatalog: typeof bedrockModelsService.loadCatalog;
  private readonly readCliCatalog: () => Promise<unknown>;
  private readonly readConfiguredModel: () => Promise<string | undefined>;

  constructor(configPathOrDependencies: string | CodexProviderModelsDependencies = {}) {
    const dependencies = typeof configPathOrDependencies === 'string'
      ? { configPath: configPathOrDependencies }
      : configPathOrDependencies;
    // A dependency object that names no config path is a test seam: callers
    // replacing the Bedrock neighbours expect the built-in catalog, not
    // whatever happens to be in the developer's ~/.codex/config.toml.
    const configDriven = typeof configPathOrDependencies === 'string'
      || Object.keys(dependencies).length === 0;
    this.configPath = dependencies.configPath
      ?? (configDriven ? DEFAULT_CODEX_CONFIG_PATH : null);
    this.readBedrockTarget = dependencies.readBedrockTarget
      ?? (() => new CodexProviderAuth().readBedrockTarget());
    this.loadBedrockCatalog = dependencies.loadBedrockCatalog ?? bedrockModelsService.loadCatalog;
    this.readCliCatalog = dependencies.readCliCatalog ?? readCodexCliCatalog;
    this.readConfiguredModel = dependencies.readConfiguredModel
      ?? (async () => (await this.readEffectiveConfig())?.model);
  }

  /**
   * The base `config.toml` plus whatever the user's selected profile overrides.
   *
   * The profile is read through the same `-c` overrides the runtime hands the
   * CLI, so the catalog the composer shows and the process that actually runs
   * agree on which endpoint and model are in effect. Falls back to the base
   * config when no profile is selected or the file contributes nothing.
   */
  private async readEffectiveConfig(): Promise<CodexConfig | null> {
    if (!this.configPath) {
      return null;
    }

    const base = await readCodexConfig(this.configPath);
    const profilePath = providerSettingsSourceService.resolveActiveSettingsFile('codex');
    if (!profilePath) {
      return base;
    }

    const overrides = await resolveCodexConfigOverrides(profilePath, this.configPath);
    if (!overrides) {
      return base;
    }

    // A relative `model_catalog_json` is already resolved against the declaring
    // file by resolveCodexConfigOverrides, matching how readCodexConfig resolves
    // the base value against this.configPath.
    const model = readOptionalString(overrides.model) ?? base?.model;
    const modelCatalogPath = readOptionalString(overrides.model_catalog_json) ?? base?.modelCatalogPath;
    const modelReasoningEffort = readOptionalString(overrides.model_reasoning_effort)
      ?? base?.modelReasoningEffort;

    return model ? { model, modelCatalogPath, modelReasoningEffort } : base;
  }

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    return this.readCatalog(false);
  }

  /** Lists Amazon Bedrock's models again and returns the catalog built from them. */
  async refreshSupportedModels(): Promise<ProviderModelsDefinition> {
    return this.readCatalog(true);
  }

  /**
   * The config-driven catalog, or while config.toml selects a Bedrock model
   * provider the models the CLI lists for that provider and Bedrock reports
   * as available. The built-in ids are OpenAI's own and Bedrock takes none of
   * them. They stand in only when the CLI cannot list its models at all.
   */
  private async readCatalog(refresh: boolean): Promise<ProviderModelsDefinition> {
    const target = await this.readBedrockTarget();
    if (target) {
      return this.readBedrockCatalog(target, refresh);
    }
    return this.readConfiguredCatalog();
  }

  /** The catalog `config.toml`/CC Switch describes, merged over the curated defaults. */
  private async readConfiguredCatalog(): Promise<ProviderModelsDefinition> {
    const config = await this.readEffectiveConfig();
    if (!config) {
      return CODEX_PREDEFINED_MODELS;
    }

    // Curated entries always win over a CC Switch catalog copy of the same
    // model, so an overlap keeps the maintained label and effort metadata
    // instead of surfacing the raw catalog entry again.
    const predefinedByValue = new Map(
      CODEX_PREDEFINED_MODELS.OPTIONS.map((option) => [option.value, option] as const),
    );

    // Catalog JSON entries that are not duplicates of a curated model, ordered
    // like the catalog file and deduped by slug.
    const configOptions: ProviderModelOption[] = [];
    let catalogNotice: string | undefined;
    const addedValues = new Set<string>();
    const pushUnique = (option: ProviderModelOption): void => {
      if (addedValues.has(option.value)) {
        return;
      }
      addedValues.add(option.value);
      configOptions.push(option);
    };

    if (config.modelCatalogPath) {
      const catalog = await readCodexCatalogModels(config.modelCatalogPath);
      catalogNotice = catalog.notice;
      for (const option of catalog.options) {
        pushUnique(predefinedByValue.get(option.value) ?? option);
      }
    }

    // A configured model the curated catalog already knows needs no extra row:
    // it renders in place from the curated list. Only a model outside that
    // catalog (e.g. a third-party one switched in via CC Switch) gets a leading
    // entry so "what is Codex set to?" stays visible.
    if (config.model && !predefinedByValue.has(config.model)) {
      const existingIndex = configOptions.findIndex((option) => option.value === config.model);
      if (existingIndex >= 0) {
        const [activeOption] = configOptions.splice(existingIndex, 1);
        configOptions.unshift(activeOption);
      } else {
        configOptions.unshift({
          value: config.model,
          label: config.model,
          description: 'Configured in ~/.codex/config.toml',
        });
      }
    }

    // A configured catalog is the complete list the provider serves: the
    // curated rows only lend metadata to its slugs and are not appended after
    // it. A curated configured model the catalog omits is still kept, so the
    // default never points at a missing row. A configured catalog that yields
    // no rows at all (missing or unreadable file) without a configured model
    // falls back to the curated list instead of leaving the picker empty.
    if (config.model && config.modelCatalogPath && predefinedByValue.has(config.model)) {
      const predefined = predefinedByValue.get(config.model);
      if (predefined && !addedValues.has(config.model)) {
        configOptions.unshift(predefined);
        addedValues.add(config.model);
      }
    }

    const remainingPredefined = config.modelCatalogPath && configOptions.length > 0
      ? []
      : CODEX_PREDEFINED_MODELS.OPTIONS.filter(
        (option) => !addedValues.has(option.value),
      );
    const options = [...configOptions, ...remainingPredefined];

    // Mirror `model_reasoning_effort` from config.toml as the default reasoning
    // effort of whichever entry represents the configured model, when the value
    // is among that model's supported levels.
    if (config.model && config.modelReasoningEffort) {
      const configuredIndex = options.findIndex((option) => option.value === config.model);
      if (configuredIndex >= 0) {
        const configuredOption = options[configuredIndex];
        const effortValues = configuredOption.effort?.values ?? [];
        if (
          effortValues.length > 0
          && effortValues.some((level) => level.value === config.modelReasoningEffort)
        ) {
          options[configuredIndex] = {
            ...configuredOption,
            effort: {
              ...(configuredOption.effort ?? { values: effortValues }),
              default: config.modelReasoningEffort,
            },
          };
        }
      }
    }

    // Like Claude, Codex runs one vendor at a time; the active config profile
    // (`config-ark.toml`) names it.
    const channel = resolveChannelFromProfileFile(
      providerSettingsSourceService.resolveActiveSettingsFile('codex'),
    );
    const fallbackDefault = CODEX_PREDEFINED_MODELS.DEFAULT;
    const defaultModel = config.model
      ?? (options.some((option) => option.value === fallbackDefault)
        ? fallbackDefault
        : options[0]?.value ?? fallbackDefault);
    const groupedOptions = groupCodexCatalogSources(applySharedModelDescriptions(options));
    return {
      OPTIONS: groupedOptions.map((option) =>
        channel ? { ...option, group: channel } : option,
      ),
      DEFAULT: defaultModel,
      ...(catalogNotice ? { notice: catalogNotice } : {}),
    };
  }

  /** The models the CLI lists for the configured Bedrock provider, filtered by what Bedrock offers. */
  private async readBedrockCatalog(
    target: BedrockTarget,
    refresh: boolean,
  ): Promise<ProviderModelsDefinition> {
    const { options, source } = await this.loadBedrockCatalog({
      provider: 'codex',
      target,
      refresh,
      build: async (bedrock) => {
        const cliCatalog = await this.readCliCatalog();
        try {
          const availableIds = target.endpoint === 'mantle'
            ? await bedrock.listMantleModelIds()
            : (await bedrock.listInferenceProfiles()).map((profile) => profile.id);
          return { options: buildCodexBedrockModelOptions(cliCatalog, new Set(availableIds)) };
        } catch (error) {
          // The CLI's list still names ids its Bedrock provider takes.
          return {
            options: buildCodexBedrockModelOptions(cliCatalog, null),
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    });
    if (!options) {
      return { ...CODEX_PREDEFINED_MODELS, BEDROCK: source };
    }

    const configuredModel = await this.readConfiguredModel();
    return {
      OPTIONS: options,
      DEFAULT: options.find((option) => option.value === configuredModel)?.value ?? options[0].value,
      BEDROCK: source,
    };
  }

  async getCurrentActiveModel(): Promise<ProviderCurrentActiveModel> {
    const config = await this.readEffectiveConfig();
    if (config?.model) {
      return {
        model: config.model,
      };
    }

    return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
  }
}
