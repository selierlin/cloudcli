import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

import {
  buildAntigravityEnv,
  getAntigravitySettingsPath,
  resolveAntigravityCommand,
} from '@/modules/providers/list/antigravity/antigravity-auth.provider.js';
import { applySharedModelDescriptions } from '@/shared/model-descriptions.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import {
  buildDefaultProviderCurrentActiveModel,
  readObjectRecord,
  readOptionalString,
} from '@/shared/utils.js';

/**
 * Reasoning levels the ACP `thought_level` config option accepts.
 *
 * `session/new` advertises exactly `low` and `high` for every session, even
 * though some models' `availableModels` entries also carry `medium`/`xhigh`
 * spellings: those are model ids, not settable levels. Advertising only the two
 * the option accepts is what keeps every level in the picker usable.
 */
const ANTIGRAVITY_EFFORT: NonNullable<ProviderModelOption['effort']> = {
  values: [{ value: 'low' }, { value: 'high' }],
};

/**
 * The model families `agy` (1.5.32 and 1.6.0) advertises, used when the CLI
 * cannot be queried (not installed, not authenticated).
 *
 * These are the `model` config-option values ACP accepts — a `session/new`
 * replies with exactly these eight, and `set_config_option` rejects every other
 * spelling. They are listed as a fallback only: {@link loadAntigravityModels}
 * reads the live list from the CLI whenever it can.
 */
export const ANTIGRAVITY_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    { value: 'gemini-4-neon', label: 'Gemini 4 Neon', effort: ANTIGRAVITY_EFFORT },
    { value: 'gemini-4-carbon', label: 'Gemini 4 Carbon', effort: ANTIGRAVITY_EFFORT },
    { value: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', effort: ANTIGRAVITY_EFFORT },
    { value: 'gemini-4-argon', label: 'Gemini 4 Argon', effort: ANTIGRAVITY_EFFORT },
    { value: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', effort: ANTIGRAVITY_EFFORT },
    { value: 'gemini-3.7-flash', label: 'Gemini 3.7 Flash', effort: ANTIGRAVITY_EFFORT },
    { value: 'gemini-3.6-flash', label: 'Gemini 3.6 Flash', effort: ANTIGRAVITY_EFFORT },
    { value: 'gemini-3.1-pro', label: 'Gemini 3.1 Pro', effort: ANTIGRAVITY_EFFORT },
  ],
  DEFAULT: 'gemini-3.1-pro',
};

/**
 * The family ACP starts a fresh session on (`currentModelId`
 * `gemini-3.1-pro-low`), so it is the least surprising default.
 */
const ANTIGRAVITY_PREFERRED_DEFAULT = 'gemini-3.1-pro';

/** `agy models` prints `<id>\t<label>`; the id carries the effort as a suffix. */
const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh)$/;

/** One `agy models` row, reduced to what the adapter uses. */
type AntigravityModelRow = { id: string; label: string };

/**
 * Parses `agy models` output.
 *
 * A row's id is a model *variant* (`gemini-4-neon-high`); the ACP config option
 * takes the family (`gemini-4-neon`) and applies the effort separately. Custom
 * models keyed to a family still leave that family's own rows in place, so
 * stripping the suffix and deduplicating recovers exactly the settable values.
 */
function parseModelRows(stdout: string): AntigravityModelRow[] {
  const rows: AntigravityModelRow[] = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('Fetching')) {
      continue;
    }
    const [rawId, ...rest] = trimmed.split('\t');
    const id = rawId?.trim();
    if (!id) {
      continue;
    }
    rows.push({ id, label: rest.join('\t').trim() || id });
  }
  return rows;
}

/**
 * Folds variant rows into the families the ACP `model` option accepts.
 *
 * A family is the id with its effort suffix removed. The label is the first
 * row's label with its own ` (Effort)` suffix dropped, so the picker reads
 * "Gemini 4 Neon" and the effort control supplies the level.
 */
function buildFamilyOptions(rows: AntigravityModelRow[]): ProviderModelOption[] {
  const byFamily = new Map<string, ProviderModelOption>();
  for (const row of rows) {
    // A settable row is a variant of an ACP family and ends with its effort
    // suffix. 1.6.0 also appends a gateway custom-model label as a row of its
    // own (`Magpie DeepSeek V4.1 Flash`): no suffix, and ACP rejects it.
    if (!EFFORT_SUFFIX_RE.test(row.id)) {
      continue;
    }
    const family = row.id.replace(EFFORT_SUFFIX_RE, '');
    if (byFamily.has(family)) {
      continue;
    }
    const label = row.label.replace(/\s*\((?:Low|Medium|High|XHigh)\)$/i, '').trim() || family;
    byFamily.set(family, { value: family, label, effort: ANTIGRAVITY_EFFORT });
  }
  return [...byFamily.values()];
}

/**
 * Reads the live model catalog with `agy models`.
 *
 * Returns null when the CLI is missing or refuses to answer (not
 * authenticated), so the caller falls back to
 * {@link ANTIGRAVITY_PREDEFINED_MODELS}. This deliberately does not create an
 * ACP session: `session/new` persists a conversation, and a model list must not
 * litter the user's history.
 */
export function loadAntigravityModels(): ProviderModelsDefinition | null {
  const { command, baseArgs } = resolveAntigravityCommand();
  if (!command) {
    return null;
  }

  let stdout: string;
  try {
    stdout = execFileSync(command, [...baseArgs, 'models'], {
      encoding: 'utf8',
      timeout: 15_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: buildAntigravityEnv(),
    });
  } catch {
    return null;
  }

  const options = buildFamilyOptions(parseModelRows(stdout));
  if (options.length === 0) {
    return null;
  }

  const values = new Set(options.map((option) => option.value));
  return {
    OPTIONS: options,
    DEFAULT: values.has(ANTIGRAVITY_PREFERRED_DEFAULT)
      ? ANTIGRAVITY_PREFERRED_DEFAULT
      : options[0]!.value,
  };
}

/**
 * The model family `settings.json` names, or null.
 *
 * The CLI saves the selection under `model`; a custom model keyed to a family
 * stores that family id, while a label-keyed custom model stores its label and
 * cannot be matched here (it is not an ACP value either, so it is skipped).
 */
function readConfiguredModel(): string | null {
  let raw: string;
  try {
    raw = fs.readFileSync(getAntigravitySettingsPath(), 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed = readObjectRecord(JSON.parse(raw));
    return readOptionalString(parsed?.model) ?? null;
  } catch {
    return null;
  }
}

/**
 * Provider registry model adapter for the Antigravity CLI.
 *
 * Consumed by `providerModelsService` (`GET /api/providers/antigravity/models`
 * and the composer's model picker).
 */
export class AntigravityProviderModels implements IProviderModels {
  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    const catalog = loadAntigravityModels() ?? ANTIGRAVITY_PREDEFINED_MODELS;
    return { ...catalog, OPTIONS: applySharedModelDescriptions(catalog.OPTIONS) };
  }

  async refreshSupportedModels(): Promise<ProviderModelsDefinition> {
    return this.getSupportedModels();
  }

  async getCurrentActiveModel(sessionId?: string): Promise<ProviderCurrentActiveModel> {
    // The CLI records no per-conversation model — its own metadata cache holds
    // title, workspace and timestamps only — so the saved selection in
    // `settings.json` is the only answer, and it covers every conversation.
    // A session the app has a model recorded for already wins at the service
    // layer before this is asked.
    void sessionId;
    const configured = readConfiguredModel();
    const supported = await this.getSupportedModels();
    if (configured) {
      const family = configured.replace(EFFORT_SUFFIX_RE, '');
      if (supported.OPTIONS.some((option) => option.value === family)) {
        return { model: family };
      }
    }
    return buildDefaultProviderCurrentActiveModel(supported);
  }
}
