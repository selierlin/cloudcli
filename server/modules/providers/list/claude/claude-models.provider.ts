import { readFile } from 'node:fs/promises';

import { sessionsDb } from '@/modules/database/index.js';
import { ClaudeProviderAuth } from '@/modules/providers/list/claude/claude-auth.provider.js';
import { bedrockModelsService } from '@/modules/providers/services/bedrock-models.service.js';
import { claudeModelRestrictionsService } from '@/modules/providers/services/claude-model-restrictions.service.js';
import type { ClaudeModelRestrictions } from '@/modules/providers/services/claude-model-restrictions.service.js';
import { providerSettingsSourceService } from '@/modules/providers/services/provider-settings-source.service.js';
import { readClaudeSettingsEnv } from '@/shared/claude-settings.js';
import { resolveChannelFromProfileFile } from '@/shared/model-descriptions.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  BedrockFoundationModel,
  BedrockInferenceProfile,
  BedrockTarget,
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import {
  buildDefaultProviderCurrentActiveModel,
  formatBedrockGeography,
  isPlaceholderProviderModel,
  stripAnsiSequences,
} from '@/shared/utils.js';

/**
 * Ultracode is not one of the SDK's reasoning-effort levels. Selecting it runs the turn at
 * `xhigh` effort with standing dynamic-workflow orchestration, which the Claude runtime
 * translates into the session-scoped `ultracode` setting. It is therefore only offered on
 * models this catalog already marks as xhigh-capable.
 */
export const CLAUDE_ULTRACODE_EFFORT = 'ultracode';

const ULTRACODE_EFFORT_OPTION = {
  value: CLAUDE_ULTRACODE_EFFORT,
  description: 'Highest effort plus standing workflow orchestration.',
};

const EFFORT_LEVELS_WITH_XHIGH = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
// Opus 4.6 and Sonnet 4.6 predate the xhigh level; Claude Code rejects it for them.
const EFFORT_LEVELS_WITHOUT_XHIGH = ['low', 'medium', 'high', 'max'] as const;

/**
 * Builds the effort control for one pinned model version. The levels and default mirror the
 * ones Claude Code's own model picker declares for that version, so an unchanged control sends
 * the effort Claude Code would have used anyway. Ultracode is appended when asked for: Claude
 * Code honours it only on xhigh-capable models. Arrays are built per call so options never
 * share them.
 */
const buildPinnedModelEffort = (
  defaultEffort: string,
  levels: readonly string[],
  { ultracode }: { ultracode: boolean },
): NonNullable<ProviderModelOption['effort']> => ({
  default: defaultEffort,
  values: [
    ...levels.map((value) => ({ value })),
    ...(ultracode ? [ULTRACODE_EFFORT_OPTION] : []),
  ],
});

/**
 * Exact model versions, listed after the aliases above. An alias such as `opus` follows
 * whichever release is newest; these stay on one release, which is what a user picks them for.
 * The set matches the versions Claude Code's own model picker offers.
 */
const CLAUDE_PINNED_MODEL_OPTIONS: ProviderModelOption[] = [
  {
    value: 'claude-fable-5-2',
    label: 'Fable 5.2',
    description: 'Pinned to Fable 5.2, the current Fable release.',
    effort: buildPinnedModelEffort('medium', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-fable-5-1',
    label: 'Fable 5.1',
    description: 'Pinned to Fable 5.1.',
    effort: buildPinnedModelEffort('high', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-fable-5',
    label: 'Fable 5',
    description: 'Pinned to Fable 5.',
    effort: buildPinnedModelEffort('high', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-opus-5-6',
    label: 'Opus 5.6',
    description: 'Pinned to Opus 5.6, the current Opus release.',
    effort: buildPinnedModelEffort('medium', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-opus-5-5',
    label: 'Opus 5.5',
    description: 'Pinned to Opus 5.5.',
    effort: buildPinnedModelEffort('medium', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-opus-5',
    label: 'Opus 5',
    description: 'Pinned to Opus 5.',
    effort: buildPinnedModelEffort('high', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-opus-4-8',
    label: 'Opus 4.8',
    description: 'Pinned to Opus 4.8.',
    effort: buildPinnedModelEffort('high', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-opus-4-7',
    label: 'Opus 4.7',
    description: 'Pinned to Opus 4.7.',
    effort: buildPinnedModelEffort('xhigh', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-opus-4-6',
    label: 'Opus 4.6',
    description: 'Pinned to Opus 4.6.',
    effort: buildPinnedModelEffort('high', EFFORT_LEVELS_WITHOUT_XHIGH, { ultracode: false }),
  },
  {
    value: 'claude-sonnet-5-6',
    label: 'Sonnet 5.6',
    description: 'Pinned to Sonnet 5.6, the current Sonnet release.',
    effort: buildPinnedModelEffort('medium', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-sonnet-5-5',
    label: 'Sonnet 5.5',
    description: 'Pinned to Sonnet 5.5.',
    effort: buildPinnedModelEffort('medium', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-sonnet-5',
    label: 'Sonnet 5',
    description: 'Pinned to Sonnet 5.',
    effort: buildPinnedModelEffort('high', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-sonnet-4-6',
    label: 'Sonnet 4.6',
    description: 'Pinned to Sonnet 4.6.',
    effort: buildPinnedModelEffort('high', EFFORT_LEVELS_WITHOUT_XHIGH, { ultracode: false }),
  },
  {
    value: 'claude-haiku-5-5',
    label: 'Haiku 5.5',
    description: 'Pinned to Haiku 5.5, the current Haiku release.',
    // Ultracode is left out for the same reason as on the `haiku` alias.
    effort: buildPinnedModelEffort('medium', EFFORT_LEVELS_WITH_XHIGH, { ultracode: false }),
  },
  {
    // Claude Code's picker sends the dated id for this release, so the catalog does too.
    value: 'claude-haiku-4-5-20251001',
    label: 'Haiku 4.5',
    description: 'Pinned to Haiku 4.5. Has no effort control.',
  },
];

/**
 * Whether an id names a model Anthropic serves itself (official API or
 * Bedrock, including cross-region inference-profile prefixes and ARNs).
 */
const isOfficialClaudeModelId = (modelId: string): boolean => (
  /^claude-/i.test(modelId) || /(?:^|[./:])anthropic\./i.test(modelId)
);

/**
 * Whether the host routes at least one alias to a model outside Anthropic's
 * family, i.e. Claude Code runs through a third-party gateway. In that setup
 * `readCatalog` keeps only the rows such a host can still resolve.
 */
const usesThirdPartyClaudeModelMappings = (mappings: ClaudeModelMappings): boolean => (
  Object.values(mappings).some(
    (model) => typeof model === 'string' && model.length > 0 && !isOfficialClaudeModelId(model),
  )
);

export const CLAUDE_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    {
      value: 'default',
      label: 'Default (recommended)',
      description: 'Use the model set in your Claude settings, or the recommended one for your account.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'max' },
        ],
      },
    },
    {
      value: 'best',
      label: 'Best available',
      description: 'Use Fable when available, otherwise the latest Opus model.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'fable',
      label: 'Fable',
      description: 'Most capable Claude model for the hardest, longest-running tasks.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'sonnet',
      label: 'Sonnet',
      description: 'Latest Sonnet model for everyday coding tasks.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'sonnet[1m]',
      label: 'Sonnet (1M context)',
      description: 'Latest Sonnet model with a 1M context window.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'opus',
      label: 'Opus',
      description: 'Latest Opus model for complex reasoning and coding tasks.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'opus[1m]',
      label: 'Opus (1M context)',
      description: 'Latest Opus model with a 1M context window.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'haiku',
      label: 'Haiku',
      description: 'Fast and efficient Claude model for simple tasks.',
      // `medium` is the level Claude Code already runs Haiku at when none is sent, so
      // sessions that predate this control keep the effort they have been running with.
      // Ultracode is left out: standing workflow orchestration is not what Haiku is for.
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
      value: 'opusplan',
      label: 'Opus Plan',
      description: 'Use Opus while planning, then switch to Sonnet for execution.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    ...CLAUDE_PINNED_MODEL_OPTIONS,
  ],
  DEFAULT: 'default',
};

export const findClaudeModelOption = (model: string | undefined | null): ProviderModelOption | null => {
  const normalizedModel = typeof model === 'string' ? model.trim() : '';
  if (!normalizedModel) {
    return null;
  }

  return CLAUDE_PREDEFINED_MODELS.OPTIONS.find((option) => option.value === normalizedModel) ?? null;
};

/**
 * Claude alias a model-mapping environment variable overrides, keyed the way
 * the predefined catalog names it. `default` follows `ANTHROPIC_MODEL`, the
 * others follow the `ANTHROPIC_DEFAULT_*_MODEL` variables Claude Code itself
 * consumes to translate aliases at run time.
 */
export type ClaudeModelAlias = 'default' | 'opus' | 'sonnet' | 'haiku';

/** Effective alias → concrete model id mapping read from configuration. */
export type ClaudeModelMappings = Partial<Record<ClaudeModelAlias, string>>;

const CLAUDE_MODEL_ENV_KEYS: Record<ClaudeModelAlias, string> = {
  default: 'ANTHROPIC_MODEL',
  opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
  sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
};

/** Catalog options sharing an alias: the `[1m]` variants map to the same model. */
const CLAUDE_MAPPED_OPTION_ALIASES: Record<string, ClaudeModelAlias> = {
  default: 'default',
  opus: 'opus',
  'opus[1m]': 'opus',
  sonnet: 'sonnet',
  'sonnet[1m]': 'sonnet',
  haiku: 'haiku',
};

/** Ids of the built-in catalog rows; rows listed from outside (Bedrock) stay untouched. */
const CLAUDE_PREDEFINED_OPTION_VALUES = new Set(
  CLAUDE_PREDEFINED_MODELS.OPTIONS.map((option) => option.value),
);

/**
 * Whether one catalog row stays listed when the host routes Claude Code
 * through a third-party gateway. The pinned release rows and the aliases no
 * environment variable can fill (`best`, `fable`) only name official Anthropic
 * models, so they are hidden. `default` stays as the catalog fallback, the
 * mapped aliases stay, and so does `opusplan` (when either of its Opus/Sonnet
 * targets is mapped). The `[1m]` variants are dropped: they only duplicate the
 * mapped alias for an Anthropic-only 1M context window. Rows from outside the
 * built-in catalog are left as they are.
 */
const isVisibleWithThirdPartyMappings = (
  option: ProviderModelOption,
  mappings: ClaudeModelMappings,
): boolean => {
  if (!CLAUDE_PREDEFINED_OPTION_VALUES.has(option.value) || option.value === 'default') {
    return true;
  }
  if (option.value === 'opusplan') {
    return Boolean(mappings.opus || mappings.sonnet);
  }
  if (option.value.endsWith('[1m]')) {
    return false;
  }
  const alias = CLAUDE_MAPPED_OPTION_ALIASES[option.value];
  return Boolean(alias && mappings[alias]);
};

/** Claude tier a mapped option stands for, kept in its rewritten description. */
const CLAUDE_MAPPED_OPTION_TIERS: Record<string, string> = {
  default: 'Default',
  opus: 'Opus',
  'opus[1m]': 'Opus',
  sonnet: 'Sonnet',
  'sonnet[1m]': 'Sonnet',
  haiku: 'Haiku',
  opusplan: 'Opus Plan',
};

/**
 * Picks the effective alias → model mapping from settings `env` sources given
 * in priority order: the first source that defines an alias's environment
 * variable wins. Pure and exported for tests.
 */
export const pickClaudeModelMappings = (
  ...sources: Record<string, unknown>[]
): ClaudeModelMappings => {
  const mappings: ClaudeModelMappings = {};

  for (const [alias, envKey] of Object.entries(CLAUDE_MODEL_ENV_KEYS) as [ClaudeModelAlias, string][]) {
    for (const source of sources) {
      const value = source[envKey];
      const normalized = typeof value === 'string' ? value.trim() : '';
      if (normalized) {
        mappings[alias] = normalized;
        break;
      }
    }
  }

  return mappings;
};

/**
 * Resolves the effective alias → model mapping from host configuration.
 *
 * Sources in priority order, matching how the claude runtime feeds Claude Code:
 *   1. real environment variables of the server process;
 *   2. the per-provider custom settings file configured in CloudCLI settings
 *      (forwarded to every run as `--settings`);
 *   3. the host user settings (`~/.claude/settings.json`), which Claude Code
 *      always loads.
 * Unset aliases are omitted so the predefined catalog copy stays
 * authoritative for them.
 */
const resolveClaudeModelMappings = async (): Promise<ClaudeModelMappings> => {
  const activeSettingsFile = providerSettingsSourceService.resolveActiveSettingsFile('claude');
  const [activeFileEnv, userSettingsEnv] = await Promise.all([
    activeSettingsFile ? readClaudeSettingsEnv(activeSettingsFile) : Promise.resolve({}),
    readClaudeSettingsEnv(),
  ]);

  return pickClaudeModelMappings(process.env, activeFileEnv, userSettingsEnv);
};

/**
 * Rewrites the predefined catalog's display strings for aliases that the host
 * configuration maps to a concrete model: the row is labelled with the model
 * itself (`doubao-seed-2.1-turbo`) and its description becomes just the Claude
 * tier it stands for (`Sonnet`), so a login-free setup shows what it actually
 * runs and still tells the tiers apart.
 *
 * Only `label` and `description` change. `value` keeps the alias because the
 * Claude runtime resolves aliases through the same environment variables, and
 * downstream lookups (session restore, custom-model uniqueness, effort
 * options) are all built on the alias set. Effort levels are kept as-is.
 *
 * Exported for tests.
 */
export const applyClaudeModelMappings = (
  definition: ProviderModelsDefinition,
  mappings: ClaudeModelMappings,
): ProviderModelsDefinition => {
  const annotate = (
    option: ProviderModelOption,
    tier: string,
    mappedModels: string[],
    oneMillion = false,
  ): ProviderModelOption => {
    const model = mappedModels.join(' / ');
    return {
      ...option,
      // The 1M variants share their alias's model, so keep the marker or the
      // two rows would read as the same entry.
      label: oneMillion ? `${model} (1M context)` : model,
      description: tier,
    };
  };

  return {
    ...definition,
    OPTIONS: definition.OPTIONS.map((option) => {
      // `opusplan` plans with Opus and executes with Sonnet, so it shows every
      // one of the two aliases that has a configured mapping.
      if (option.value === 'opusplan') {
        const mappedModels = [mappings.opus, mappings.sonnet].filter(
          (model): model is string => Boolean(model),
        );

        if (mappedModels.length > 0) {
          return annotate(option, CLAUDE_MAPPED_OPTION_TIERS.opusplan, mappedModels);
        }

        return option;
      }

      const alias = CLAUDE_MAPPED_OPTION_ALIASES[option.value];
      const mappedModel = alias ? mappings[alias] : undefined;
      if (!alias || !mappedModel) {
        return option;
      }

      return annotate(
        option,
        CLAUDE_MAPPED_OPTION_TIERS[option.value] ?? option.label,
        [mappedModel],
        option.value.endsWith('[1m]'),
      );
    }),
  };
};
type ClaudeInitEvent = {
  sessionId?: string;
  session_id?: string;
  type?: string;
  subtype?: string;
  model?: string;
  message?: {
    content?: unknown;
    model?: string;
  };
};

/** Exported for tests. */
export const extractClaudeEventModel = (event: ClaudeInitEvent, sessionId: string): string | null => {
  const eventSessionId = event.sessionId ?? event.session_id;
  if (eventSessionId && eventSessionId !== sessionId) {
    return null;
  }

  const contentModel = extractClaudeModelFromMessageContent(event.message?.content);
  if (contentModel) {
    return contentModel;
  }

  const directModel = event.model?.trim();
  if (directModel && !isPlaceholderProviderModel(directModel)) {
    return directModel;
  }

  const messageModel = event.message?.model?.trim();
  return messageModel && !isPlaceholderProviderModel(messageModel) ? messageModel : null;
};

const extractTaggedContent = (content: string, tagName: string): string | null => {
  const escapedTagName = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`<${escapedTagName}>([\\s\\S]*?)<\\/${escapedTagName}>`).exec(content);
  return match ? match[1] : null;
};

const extractClaudeModelFromTextContent = (content: string): string | null => {
  const localCommandStdout = extractTaggedContent(content, 'local-command-stdout');
  if (localCommandStdout !== null) {
    const cleanedStdout = stripAnsiSequences(localCommandStdout).replace(/\s+/g, ' ').trim();
    const changedModel = /(?:set|changed|switched)\s+model\s+to\s+(.+?)\.?$/i.exec(cleanedStdout);
    const stdoutModel = changedModel?.[1]?.trim();
    // A placeholder stdout hit must not shadow a real <model> tag further down.
    if (stdoutModel && !isPlaceholderProviderModel(stdoutModel)) {
      return stdoutModel;
    }
  }

  const modelTag = extractTaggedContent(content, 'model')?.trim();
  return modelTag && !isPlaceholderProviderModel(modelTag) ? modelTag : null;
};

const extractClaudeModelFromMessageContent = (content: unknown): string | null => {
  if (typeof content === 'string') {
    return extractClaudeModelFromTextContent(content);
  }

  if (!Array.isArray(content)) {
    return null;
  }

  for (const part of content) {
    if (!part || typeof part !== 'object' || !('text' in part) || typeof part.text !== 'string') {
      continue;
    }

    // extractClaudeModelFromTextContent rejects placeholders, so a placeholder
    // part yields null here and a later part can still supply the real model.
    const model = extractClaudeModelFromTextContent(part.text);
    if (model) {
      return model;
    }
  }

  return null;
};

const readClaudeSessionModelFromJsonl = async (
  sessionId: string,
  jsonlPath: string,
): Promise<ProviderCurrentActiveModel | null> => {
  const content = await readFile(jsonlPath, 'utf8');
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const event = JSON.parse(lines[index]) as ClaudeInitEvent;
      const model = extractClaudeEventModel(event, sessionId);
      if (model) {
        return { model };
      }
    } catch {
      // Skip malformed JSONL lines that can happen during concurrent writes.
    }
  }

  return null;
};

/**
 * Alias rows of the built-in catalog. Claude Code resolves each of them itself,
 * on Amazon Bedrock through the ids pinned in its settings
 * (`ANTHROPIC_DEFAULT_OPUS_MODEL` and its siblings). They stay listed there.
 */
const CLAUDE_ALIAS_MODEL_OPTIONS = CLAUDE_PREDEFINED_MODELS.OPTIONS.filter(
  (option) => !CLAUDE_PINNED_MODEL_OPTIONS.includes(option),
);

/**
 * The id the built-in catalog pins a release under, from Bedrock's foundation
 * model id: `anthropic.claude-opus-4-6-v1` gives `claude-opus-4-6`.
 */
const toClaudePinnedModelId = (foundationModelId: string): string => (
  foundationModelId.replace(/^anthropic\./, '').replace(/-v\d+(:\d+)?$/, '')
);

/**
 * Builds the exact-version rows of a Bedrock catalog: one per inference
 * profile whose foundation model Bedrock lists for Anthropic. That join drops
 * the other vendors' profiles and the profiles of retired models, which
 * Bedrock keeps listing. A row takes the effort control of the same release in
 * the built-in catalog, and has none when the built-in catalog lacks the release.
 *
 * Releases follow the built-in catalog's order. The rest come after, newest first.
 */
const buildClaudeBedrockModelOptions = (
  profiles: BedrockInferenceProfile[],
  models: BedrockFoundationModel[],
): ProviderModelOption[] => {
  const modelsById = new Map(models.map((model) => [model.id, model]));
  const newestProfileByModel = new Map<string, string>();
  const rows = profiles.flatMap((profile) => {
    const model = modelsById.get(profile.modelId);
    if (!model) {
      return [];
    }

    if (profile.createdAt > (newestProfileByModel.get(model.id) ?? '')) {
      newestProfileByModel.set(model.id, profile.createdAt);
    }
    const pinnedIndex = CLAUDE_PINNED_MODEL_OPTIONS.findIndex(
      (option) => option.value === toClaudePinnedModelId(model.id),
    );
    return [{ profile, model, pinnedIndex: pinnedIndex === -1 ? Number.MAX_SAFE_INTEGER : pinnedIndex }];
  });
  rows.sort((left, right) => (
    left.pinnedIndex - right.pinnedIndex
    || (newestProfileByModel.get(right.model.id) ?? '').localeCompare(newestProfileByModel.get(left.model.id) ?? '')
    || left.model.id.localeCompare(right.model.id)
    || left.profile.id.localeCompare(right.profile.id)
  ));

  return rows.map(({ profile, model, pinnedIndex }) => {
    const name = model.name.replace(/^Claude /, '');
    const geography = formatBedrockGeography(profile.id, 'anthropic');
    const description = [profile.description, model.legacy ? 'Legacy on Amazon Bedrock.' : '']
      .filter(Boolean)
      .join(' ');
    const effort = CLAUDE_PINNED_MODEL_OPTIONS[pinnedIndex]?.effort;
    return {
      value: profile.id,
      label: geography ? `${name} (${geography})` : name,
      ...(description ? { description } : {}),
      // Copied: the two profiles of one release must not share the arrays.
      ...(effort ? { effort: structuredClone(effort) } : {}),
    };
  });
};

/** The neighbours this adapter reads Amazon Bedrock through, replaceable in tests. */
type ClaudeProviderModelsDependencies = {
  readBedrockTarget?: () => Promise<BedrockTarget | null>;
  loadBedrockCatalog?: typeof bedrockModelsService.loadCatalog;
  /** Resolves the host's alias → model overrides; tests inject an empty map. */
  resolveModelMappings?: () => Promise<ClaudeModelMappings>;
  readModelRestrictions?: () => Promise<ClaudeModelRestrictions | null>;
};

export class ClaudeProviderModels implements IProviderModels {
  private readonly readBedrockTarget: () => Promise<BedrockTarget | null>;
  private readonly loadBedrockCatalog: typeof bedrockModelsService.loadCatalog;
  private readonly resolveModelMappings: () => Promise<ClaudeModelMappings>;
  private readonly readModelRestrictions: () => Promise<ClaudeModelRestrictions | null>;

  constructor(dependencies: ClaudeProviderModelsDependencies = {}) {
    this.readBedrockTarget = dependencies.readBedrockTarget
      ?? (() => new ClaudeProviderAuth().readBedrockTarget());
    this.loadBedrockCatalog = dependencies.loadBedrockCatalog ?? bedrockModelsService.loadCatalog;
    this.resolveModelMappings = dependencies.resolveModelMappings ?? resolveClaudeModelMappings;
    this.readModelRestrictions = dependencies.readModelRestrictions
      ?? (() => claudeModelRestrictionsService.read());
  }

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    return this.readCatalog(false);
  }

  /** Lists Amazon Bedrock's Claude models again and returns the catalog built from them. */
  async refreshSupportedModels(): Promise<ProviderModelsDefinition> {
    return this.readCatalog(true);
  }

  /**
   * The CLI's model restrictions as a filter for rows from outside this
   * adapter's catalog: the Providers service applies it to the user's own models.
   */
  async readModelFilter(): Promise<(options: ProviderModelOption[]) => ProviderModelOption[]> {
    const restrictions = await this.readModelRestrictions();
    return (options) => claudeModelRestrictionsService.filterOptions(options, restrictions);
  }

  /**
   * The base catalog, annotated with the alias → model mappings configured on
   * the host (ANTHROPIC_MODEL and ANTHROPIC_DEFAULT_*_MODEL), then grouped by
   * the active settings profile's vendor, and finally filtered by the CLI's
   * own model restrictions (`availableModels`, `deniedModels`). Querying the
   * SDK instead would start a real Claude Code session and leave a stray jsonl
   * session file behind, so the predefined set is never replaced, only relabelled.
   */
  private async readCatalog(refresh: boolean): Promise<ProviderModelsDefinition> {
    const base = await this.readBaseCatalog(refresh);
    const mappings = await this.resolveModelMappings();
    // A gateway setup cannot serve the official Anthropic ids, so rows it
    // cannot resolve are left out; the mapped aliases stay and are relabelled
    // below with the mapped models.
    const visibleBase = !base.BEDROCK && usesThirdPartyClaudeModelMappings(mappings)
      ? {
        ...base,
        OPTIONS: base.OPTIONS.filter((option) => isVisibleWithThirdPartyMappings(option, mappings)),
      }
      : base;
    // No host override: answer the built-in (or Bedrock) catalog object itself,
    // so callers comparing identity keep seeing the shared definition.
    const definition = Object.keys(mappings).length === 0
      ? visibleBase
      : applyClaudeModelMappings(visibleBase, mappings);
    // Claude configures one vendor at a time; the active settings profile's
    // name is the vendor signal (`settings-wuanai-glm.json` -> group `wuanai`).
    const channel = resolveChannelFromProfileFile(
      providerSettingsSourceService.resolveActiveSettingsFile('claude'),
    );
    const grouped = channel
      ? {
        ...definition,
        OPTIONS: definition.OPTIONS.map((option) => ({ ...option, group: channel })),
      }
      : definition;
    // The catalog the picker shows: every model CloudCLI knows, less the ones
    // the CLI's own model restrictions rule out.
    const restrictions = await this.readModelRestrictions();
    return restrictions
      ? { ...grouped, OPTIONS: claudeModelRestrictionsService.filterOptions(grouped.OPTIONS, restrictions) }
      : grouped;
  }

  /**
   * The built-in catalog, or while the CLI runs on Amazon Bedrock the alias
   * rows followed by the models Bedrock lists. Until a listing has succeeded
   * the built-in catalog stands in.
   */
  private async readBaseCatalog(refresh: boolean): Promise<ProviderModelsDefinition> {
    const target = await this.readBedrockTarget();
    if (!target) {
      return CLAUDE_PREDEFINED_MODELS;
    }

    const { options, source } = await this.loadBedrockCatalog({
      provider: 'claude',
      target,
      refresh,
      build: async (bedrock) => ({
        options: buildClaudeBedrockModelOptions(
          await bedrock.listInferenceProfiles(),
          await bedrock.listFoundationModels('Anthropic'),
        ),
      }),
    });
    return {
      OPTIONS: options ? [...CLAUDE_ALIAS_MODEL_OPTIONS, ...options] : CLAUDE_PREDEFINED_MODELS.OPTIONS,
      DEFAULT: CLAUDE_PREDEFINED_MODELS.DEFAULT,
      BEDROCK: source,
    };
  }

  async getCurrentActiveModel(sessionId?: string): Promise<ProviderCurrentActiveModel> {
    if (!sessionId?.trim()) {
      return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
    }

    try {
      const jsonlPath = sessionsDb.getSessionById(sessionId)?.jsonl_path;
      const activeModel = jsonlPath
        ? await readClaudeSessionModelFromJsonl(sessionId, jsonlPath)
        : null;
      if (activeModel?.model) {
        return activeModel;
      }
    } catch {
      // Fall through to the provider default when the session-backed lookup fails.
    }

    return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
  }
}
