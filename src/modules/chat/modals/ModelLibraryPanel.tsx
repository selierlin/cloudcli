import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeft,
  Check,
  EyeOff,
  Loader2,
  LockKeyhole,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';

import { Badge, Button, Input, LLMProviderLogo } from '@/shared/ui';
import type {
  CustomProviderModelInput,
  LLMProvider,
  ProviderModelActions,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types';

const PROVIDERS: Array<{ id: LLMProvider; label: string }> = [
  { id: 'claude', label: 'Claude' },
  { id: 'codex', label: 'Codex' },
  { id: 'cursor', label: 'Cursor' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'dsh', label: 'DeepSeek Harness' },
  { id: 'pi', label: 'Pi' },
  { id: 'omp', label: 'OMP' },
  { id: 'openclaw', label: 'OpenClaw' },
  { id: 'workbuddy', label: 'WorkBuddy' },
  { id: 'traecli', label: 'TRAE' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'zcode', label: 'ZCode' },
];

type ModelLibraryPanelProps = {
  initialProvider: LLMProvider;
  providerModelCatalog: Partial<Record<LLMProvider, ProviderModelsDefinition>>;
  actions: ProviderModelActions;
  onDone?: () => void;
};

/**
 * Rendered by chat's ProviderSelectionEmptyState and CommandResultModal so the
 * user can browse each provider's model catalog and add or remove custom models.
 *
 * It is dialog body rather than a dialog — it opens no overlay of its own, and
 * each consumer supplies the Dialog around it. That is why it sits in modals/
 * with no Dialog in the file.
 */
export default function ModelLibraryPanel({
  initialProvider,
  providerModelCatalog,
  actions,
  onDone,
}: ModelLibraryPanelProps) {
  const { t } = useTranslation('chat');
  const [selectedProvider, setSelectedProvider] = useState(initialProvider);
  const [editing, setEditing] = useState<ProviderModelOption | null>(null);
  const [model, setModel] = useState('');
  const [modelId, setModelId] = useState('');
  // Effort levels ticked in the form; they become the custom model's declared
  // levels, which is what makes the composer offer Reasoning for it.
  const [effortLevels, setEffortLevels] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [deletingRecordId, setDeletingRecordId] = useState<number | null>(null);
  const [confirmDeleteRecordId, setConfirmDeleteRecordId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Providers whose "use only my models" change is still saving. Their
  // checkbox cannot fire a second request before the server's catalog comes
  // back. Kept per provider: the user can switch tabs mid-request, and the
  // other tabs' checkboxes must stay usable.
  const [customModelsOnlySavingProviders, setCustomModelsOnlySavingProviders] = useState<LLMProvider[]>([]);
  // The last failed change per provider, shown next to that provider's
  // checkbox rather than in the add/edit form, whose own error belongs to the
  // model being edited. A failure that lands after a tab switch waits on the
  // tab that issued it.
  const [customModelsOnlyErrors, setCustomModelsOnlyErrors] = useState<Partial<Record<LLMProvider, string>>>({});
  // Bedrock refreshes under way and their last failures, per provider, as for
  // "use only my models": a refresh that settles after a tab switch belongs to
  // the tab that issued it.
  const [bedrockRefreshingProviders, setBedrockRefreshingProviders] = useState<LLMProvider[]>([]);
  const [bedrockRefreshErrors, setBedrockRefreshErrors] = useState<Partial<Record<LLMProvider, string>>>({});

  useEffect(() => {
    setSelectedProvider(initialProvider);
  }, [initialProvider]);

  const options = useMemo(
    () => providerModelCatalog[selectedProvider]?.OPTIONS ?? [],
    [providerModelCatalog, selectedProvider],
  );
  const customModels = useMemo(
    () => options.filter((option) => option.isCustom),
    [options],
  );
  const predefinedModels = useMemo(
    () => options.filter((option) => !option.isCustom),
    [options],
  );
  // Levels a custom model of this provider may declare, weakest first, exactly
  // as the server validates them. They come with the catalog rather than from
  // its built-in models, whose effort metadata depends on which upstream
  // providers this machine has connected (OpenCode). Empty for providers
  // without effort support, which hides the section entirely.
  const providerEffortLevels = providerModelCatalog[selectedProvider]?.EFFORT_LEVELS ?? [];
  const selectedProviderLabel = PROVIDERS.find((entry) => entry.id === selectedProvider)?.label;
  const customModelsOnly = providerModelCatalog[selectedProvider]?.CUSTOM_MODELS_ONLY === true;
  // The server only hides the built-ins while a custom model exists.
  const builtInModelsHidden = customModelsOnly && customModels.length > 0;
  const savingCustomModelsOnly = customModelsOnlySavingProviders.includes(selectedProvider);
  const customModelsOnlyError = customModelsOnlyErrors[selectedProvider];
  // Present while the provider's CLI runs on Amazon Bedrock: the rows below
  // that are not custom are then Bedrock's own models.
  const bedrockSource = providerModelCatalog[selectedProvider]?.BEDROCK;
  const refreshingBedrock = bedrockRefreshingProviders.includes(selectedProvider);
  const bedrockRefreshError = bedrockRefreshErrors[selectedProvider];

  const resetForm = () => {
    setEditing(null);
    setModel('');
    setModelId('');
    setEffortLevels([]);
    setError(null);
  };

  const selectProvider = (provider: LLMProvider) => {
    setSelectedProvider(provider);
    setConfirmDeleteRecordId(null);
    setNotice(null);
    resetForm();
  };

  /** Refreshes the provider whose tab issued it, and keeps the outcome with that provider. */
  const handleBedrockRefresh = async (provider: LLMProvider) => {
    setBedrockRefreshingProviders((current) => [...current, provider]);
    setBedrockRefreshErrors((current) => ({ ...current, [provider]: undefined }));
    try {
      await actions.refresh(provider);
    } catch (refreshError) {
      setBedrockRefreshErrors((current) => ({
        ...current,
        [provider]: refreshError instanceof Error ? refreshError.message : t('chat:modelLibrary.bedrockRefreshFailed'),
      }));
    } finally {
      setBedrockRefreshingProviders((current) => current.filter((entry) => entry !== provider));
    }
  };

  /** Saves the flag for the provider whose tab issued it, even if the user has since switched tabs. */
  const handleCustomModelsOnlyChange = async (provider: LLMProvider, enabled: boolean) => {
    setCustomModelsOnlySavingProviders((current) => [...current, provider]);
    setCustomModelsOnlyErrors((current) => ({ ...current, [provider]: undefined }));
    try {
      await actions.setCustomModelsOnly(provider, enabled);
    } catch {
      setCustomModelsOnlyErrors((current) => ({
        ...current,
        [provider]: t('chat:modelLibrary.customModelsOnlyFailed'),
      }));
    } finally {
      setCustomModelsOnlySavingProviders((current) => current.filter((entry) => entry !== provider));
    }
  };

  const startEditing = (option: ProviderModelOption) => {
    setEditing(option);
    setModel(option.label);
    setModelId(option.value);
    setEffortLevels(option.effort?.values.map((level) => level.value) ?? []);
    setConfirmDeleteRecordId(null);
    setNotice(null);
    setError(null);
  };

  const toggleEffortLevel = (level: string) => {
    setEffortLevels((current) => (
      current.includes(level) ? current.filter((value) => value !== level) : [...current, level]
    ));
  };

  /**
   * Effort part of the save payload. Omitted for providers without effort
   * support; otherwise the ticked levels in display order, or `null` to clear
   * them. A default set earlier (e.g. through the API) survives while its
   * level stays ticked.
   */
  const buildEffortInput = (): CustomProviderModelInput['effort'] => {
    if (providerEffortLevels.length === 0) {
      return undefined;
    }

    const values = providerEffortLevels.filter((level) => effortLevels.includes(level));
    if (values.length === 0) {
      return null;
    }

    const previousDefault = editing?.effort?.default;
    return previousDefault && values.includes(previousDefault)
      ? { values, default: previousDefault }
      : { values };
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const normalizedModel = model.trim();
    const normalizedId = modelId.trim();
    if (!normalizedModel || !normalizedId) {
      setError(t('modelLibrary.enterBothError'));
      return;
    }
    // Same rule as the server: some gateways name models with spaces.
    if (/[^\S ]/.test(normalizedId)) {
      setError(t('modelLibrary.noSpacesError'));
      return;
    }

    const effort = buildEffortInput();
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      if (editing) {
        await actions.update(selectedProvider, editing, {
          model: normalizedModel,
          id: normalizedId,
          ...(effort === undefined ? {} : { effort }),
        });
        setNotice(t('modelLibrary.updatedNotice', { model: normalizedModel }));
      } else {
        await actions.create(selectedProvider, {
          model: normalizedModel,
          id: normalizedId,
          ...(effort === undefined ? {} : { effort }),
        });
        setNotice(t('modelLibrary.addedNotice', { model: normalizedModel }));
      }
      resetForm();
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : t('modelLibrary.saveFailedError'));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (option: ProviderModelOption) => {
    if (!option.recordId) {
      return;
    }

    setDeletingRecordId(option.recordId);
    setError(null);
    setNotice(null);
    try {
      await actions.remove(selectedProvider, option);
      if (editing?.recordId === option.recordId) {
        resetForm();
      }
      setConfirmDeleteRecordId(null);
      setNotice(t('modelLibrary.deletedNotice', { model: option.label }));
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : t('modelLibrary.deleteFailedError'));
    } finally {
      setDeletingRecordId(null);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <div className="flex shrink-0 flex-col gap-3 border-b border-border/70 pb-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-primary/25 bg-primary/10 text-primary">
              <Plus className="h-4 w-4" />
            </span>
            <div>
              <p className="text-base font-semibold tracking-tight text-foreground">{t('modelLibrary.title')}</p>
              <p className="text-xs leading-5 text-muted-foreground">
                {t('modelLibrary.description')}
              </p>
            </div>
          </div>
        </div>
        {onDone && (
          <Button type="button" variant="outline" size="sm" onClick={onDone} className="shrink-0 rounded-xl">
            <ArrowLeft className="h-3.5 w-3.5" />
            {t('modelLibrary.backToModels')}
          </Button>
        )}
      </div>

      <div className="scrollbar-thin flex shrink-0 gap-1 overflow-x-auto rounded-xl border border-border/70 bg-muted/25 p-1">
        {PROVIDERS.map((provider) => {
          const selected = provider.id === selectedProvider;
          return (
            <button
              key={provider.id}
              type="button"
              onClick={() => selectProvider(provider.id)}
              aria-pressed={selected}
              className={`flex min-w-fit flex-1 items-center justify-center gap-2 rounded-lg px-3 py-2 text-xs font-semibold transition-all ${
                selected
                  ? 'bg-background text-foreground shadow-sm ring-1 ring-border/70'
                  : 'text-muted-foreground hover:bg-background/60 hover:text-foreground'
              }`}
            >
              <LLMProviderLogo provider={provider.id} className="h-4 w-4" />
              {provider.label}
            </button>
          );
        })}
      </div>

      <div className="scrollbar-thin grid min-h-0 flex-1 items-start gap-4 overflow-y-auto pr-1 lg:grid-cols-[minmax(16rem,0.8fr)_minmax(20rem,1.2fr)]">
        <form
          onSubmit={handleSubmit}
          className="h-fit rounded-2xl border border-border/70 bg-muted/20 p-4 shadow-sm"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-sm font-semibold text-foreground">
                {editing ? t('modelLibrary.editCustomModel') : t('modelLibrary.addCustomModel')}
              </p>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                {t('modelLibrary.idSentNote', {
                  provider: PROVIDERS.find((entry) => entry.id === selectedProvider)?.label,
                })}
              </p>
            </div>
            {editing && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={resetForm}
                className="h-8 w-8 rounded-lg"
                aria-label={t('modelLibrary.cancelEditingAria')}
              >
                <X className="h-4 w-4" />
              </Button>
            )}
          </div>

          <label className="mt-4 block text-xs font-semibold text-foreground" htmlFor="custom-model-name">
            {t('modelLibrary.modelName')}
          </label>
          <Input
            id="custom-model-name"
            value={model}
            onChange={(event) => setModel(event.target.value)}
            maxLength={80}
            placeholder={t('modelLibrary.modelNamePlaceholder')}
            autoComplete="off"
            className="mt-1.5 h-10 rounded-xl bg-background"
          />

          <label className="mt-4 block text-xs font-semibold text-foreground" htmlFor="custom-model-id">
            {t('modelLibrary.modelId')}
          </label>
          <Input
            id="custom-model-id"
            value={modelId}
            onChange={(event) => setModelId(event.target.value)}
            maxLength={200}
            placeholder={t('modelLibrary.modelIdPlaceholder')}
            autoComplete="off"
            spellCheck={false}
            className="mt-1.5 h-10 rounded-xl bg-background font-mono"
          />
          <p className="mt-1.5 text-[11px] leading-4 text-muted-foreground">
            {t('modelLibrary.idHint')}
          </p>

          {selectedProvider === 'zcode' && (
            // A ZCode run resolves the channel from the id's `<provider>/`
            // prefix, so the prefix is what makes a custom id runnable.
            <p className="mt-2 rounded-xl border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[11px] leading-4 text-amber-700 dark:text-amber-300">
              {t('modelLibrary.zcodeChannelPrefix', {
                defaultValue:
                  'Use <channel>/<model> (for example ark/glm-5.3). ZCode takes the endpoint and API key from that channel in ~/.zcode/cli/config.json.',
              })}
            </p>
          )}
          {selectedProvider === 'antigravity' && (
            // ACP's `model` option only accepts the eight built-in family ids;
            // a custom id is skipped by the runtime, so say so before saving.
            <p className="mt-2 rounded-xl border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[11px] leading-4 text-amber-700 dark:text-amber-300">
              {t('modelLibrary.antigravityModelIdHint', {
                defaultValue:
                  'Antigravity only accepts its eight built-in model ids (gemini-4-neon, gemini-4-carbon, gemini-4-hydrogen, gemini-4-argon, gemini-3.8-flash, gemini-3.7-flash, gemini-3.6-flash, gemini-3.1-pro). Configure custom aliases in magpie instead; any other id is ignored.',
              })}
            </p>
          )}
          {providerEffortLevels.length > 0 && (
            <fieldset className="mt-4">
              <legend className="text-xs font-semibold text-foreground">
                {t('chat:modelLibrary.effortLevels')}
              </legend>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {providerEffortLevels.map((level) => {
                  const selected = effortLevels.includes(level);
                  return (
                    <button
                      key={level}
                      type="button"
                      onClick={() => toggleEffortLevel(level)}
                      aria-pressed={selected}
                      className={`rounded-lg border px-2.5 py-1 font-mono text-[11px] transition-colors ${
                        selected
                          ? 'border-primary/40 bg-primary/10 text-foreground'
                          : 'border-border/70 bg-background text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {level}
                    </button>
                  );
                })}
              </div>
              <p className="mt-1.5 text-[11px] leading-4 text-muted-foreground">
                {t('chat:modelLibrary.effortLevelsHint')}
              </p>
            </fieldset>
          )}

          {error && (
            <div role="alert" className="mt-3 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          )}
          {notice && !error && (
            <div className="mt-3 flex items-center gap-2 rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
              <Check className="h-3.5 w-3.5" />
              {notice}
            </div>
          )}

          <Button type="submit" disabled={saving} className="mt-4 w-full rounded-xl">
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : editing ? <Check className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
            {saving ? t('modelLibrary.saving') : editing ? t('modelLibrary.saveChanges') : t('modelLibrary.addModel')}
          </Button>
        </form>

        <div className="min-h-0 space-y-4">
          <section>
            <div className="mb-2 flex items-center justify-between gap-3 px-1">
              <div>
                <p className="text-xs font-semibold uppercase tracking-[0.14em] text-foreground">{t('modelLibrary.yourModels')}</p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">{t('modelLibrary.storedInAuthDb')}</p>
              </div>
              <Badge variant="secondary" className="rounded-full text-[10px]">{customModels.length}</Badge>
            </div>

            <label className="mb-2 flex cursor-pointer items-start gap-3 rounded-2xl border border-border/70 bg-background/70 px-3 py-2.5">
              <input
                type="checkbox"
                checked={customModelsOnly}
                disabled={savingCustomModelsOnly}
                onChange={(event) => void handleCustomModelsOnlyChange(selectedProvider, event.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 rounded border-border accent-primary"
              />
              <span className="min-w-0">
                <span className="block text-xs font-semibold text-foreground">
                  {t('chat:modelLibrary.customModelsOnly')}
                </span>
                <span className="mt-0.5 block text-[11px] leading-4 text-muted-foreground">
                  {t('chat:modelLibrary.customModelsOnlyHint', { provider: selectedProviderLabel })}
                </span>
              </span>
            </label>
            {customModelsOnlyError && (
              <div role="alert" className="mb-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {customModelsOnlyError}
              </div>
            )}

            {customModels.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-border bg-background/60 px-4 py-7 text-center">
                <p className="text-sm font-medium text-foreground">{t('modelLibrary.noCustomModels')}</p>
                <p className="mt-1 text-xs text-muted-foreground">{t('modelLibrary.noCustomModelsHint')}</p>
              </div>
            ) : (
              <div className="space-y-2">
                {customModels.map((option) => {
                  const confirming = confirmDeleteRecordId === option.recordId;
                  const deleting = deletingRecordId === option.recordId;
                  return (
                    <div key={option.recordId ?? option.value} className="rounded-2xl border border-primary/20 bg-primary/[0.04] p-3">
                      <div className="flex items-start gap-3">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="truncate text-sm font-semibold text-foreground">{option.label}</p>
                            <Badge className="rounded-full px-2 py-0 text-[9px]">{t('modelLibrary.custom')}</Badge>
                          </div>
                          <p className="mt-1 break-all font-mono text-[11px] text-muted-foreground">{option.value}</p>
                          {option.effort && option.effort.values.length > 0 && (
                            <p className="mt-0.5 text-[11px] text-muted-foreground">
                              {t('chat:modelLibrary.effortSummary', {
                                levels: option.effort.values.map((level) => level.value).join(' · '),
                              })}
                            </p>
                          )}
                        </div>
                        {!confirming && (
                          <div className="flex shrink-0 items-center gap-1">
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              onClick={() => startEditing(option)}
                              className="h-8 w-8 rounded-lg"
                              aria-label={t('modelLibrary.editAria', { model: option.label })}
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              onClick={() => setConfirmDeleteRecordId(option.recordId ?? null)}
                              className="h-8 w-8 rounded-lg text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                              aria-label={t('modelLibrary.deleteAria', { model: option.label })}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        )}
                      </div>
                      {confirming && (
                        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
                          <p className="text-xs text-muted-foreground">{t('modelLibrary.deleteConfirm')}</p>
                          <div className="flex items-center gap-2">
                            <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmDeleteRecordId(null)} className="h-8 rounded-lg">
                              {t('modelLibrary.cancel')}
                            </Button>
                            <Button type="button" variant="destructive" size="sm" disabled={deleting} onClick={() => void handleDelete(option)} className="h-8 rounded-lg">
                              {deleting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                              {t('modelLibrary.delete')}
                            </Button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section>
            <div className="mb-2 flex items-center justify-between gap-3 px-1">
              <div>
                <p className="text-xs font-semibold uppercase tracking-[0.14em] text-foreground">{t('modelLibrary.builtInModels')}</p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {bedrockSource?.refreshedAt
                    ? t('modelLibrary.bedrockModelsHint')
                    : t('modelLibrary.maintainedByCloudCLI')}
                </p>
              </div>
              {!builtInModelsHidden && (
                <Badge variant="secondary" className="rounded-full text-[10px]">{predefinedModels.length}</Badge>
              )}
            </div>
            {bedrockSource && (
              <div className="mb-2 rounded-2xl border border-border/70 bg-background/70 px-3 py-2.5">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-foreground">
                      {t('chat:modelLibrary.bedrockSource', { region: bedrockSource.region })}
                    </p>
                    <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">
                      {bedrockSource.refreshedAt
                        ? t('chat:modelLibrary.bedrockListedAt', {
                          time: new Date(bedrockSource.refreshedAt).toLocaleString(),
                        })
                        : t('chat:modelLibrary.bedrockNotListed')}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={refreshingBedrock}
                    onClick={() => void handleBedrockRefresh(selectedProvider)}
                    className="h-8 shrink-0 rounded-lg"
                  >
                    {refreshingBedrock
                      ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                      : <RefreshCw className="mr-1.5 h-3.5 w-3.5" />}
                    {t('chat:modelLibrary.bedrockRefresh')}
                  </Button>
                </div>
                {(bedrockRefreshError ?? bedrockSource.error) && (
                  <p role="alert" className="mt-2 break-words text-[11px] leading-4 text-destructive">
                    {bedrockRefreshError ?? bedrockSource.error}
                  </p>
                )}
              </div>
            )}
            {builtInModelsHidden ? (
              <div className="flex items-center gap-2 rounded-2xl border border-dashed border-border bg-background/60 px-4 py-3 text-xs text-muted-foreground">
                <EyeOff className="h-3.5 w-3.5 shrink-0" />
                {t('chat:modelLibrary.builtInModelsHidden')}
              </div>
            ) : (
              <div className="overflow-hidden rounded-2xl border border-border/70 bg-background/70">
                {predefinedModels.map((option) => (
                  <div key={option.recordId ?? option.value} className="flex items-center gap-3 border-b border-border/60 px-3 py-2.5 last:border-b-0">
                    <LockKeyhole className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-medium text-foreground">{option.label}</p>
                      <p className="truncate font-mono text-[10px] text-muted-foreground">{option.value}</p>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
