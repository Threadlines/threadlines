import {
  ACP_REGISTRY_DRIVER_KIND,
  DEFAULT_GIT_TEXT_GENERATION_MODEL,
  DEFAULT_GIT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  defaultInstanceIdForDriver,
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@threadlines/contracts";
import {
  createModelSelection,
  normalizeModelSlug,
  resolveSelectableModel,
} from "@threadlines/shared/model";
import { getComposerProviderState } from "./components/chat/composerProviderState.logic";
import { modelMetaLabel } from "./modelRetirement";
import { UnifiedSettings } from "@threadlines/contracts/settings";
import {
  getBackupModels,
  getDefaultServerModel,
  getProviderModels,
  resolveSelectableProvider,
} from "./providerModels";
import { ModelEsque } from "./components/chat/providerIconUtils";
import { type ProviderInstanceEntry, deriveProviderInstanceEntries } from "./providerInstances";
import { sortModelsForProviderInstance } from "./modelOrdering";

const MAX_CUSTOM_MODEL_COUNT = 32;
export const MAX_CUSTOM_MODEL_LENGTH = 256;
const DEFAULT_TEXT_GENERATION_INSTANCE_ID = ProviderInstanceId.make("codex");

/**
 * Resolve the custom-model list for a given instance, preferring the
 * instance's own `providerInstances[id].config.customModels` blob when
 * present and falling back to the legacy per-kind
 * `settings.providers[kind].customModels` bucket for default instances only.
 *
 * The Settings UI promotes the legacy bucket into an explicit
 * `providerInstances[defaultId]` entry on every edit (the "migrate on
 * first write" scheme documented in
 * `ProviderInstanceRegistryHydration`), so this helper exists primarily
 * so readers pick up that promotion immediately — and so first-time
 * viewers on pre-migration settings still see their legacy list on
 * default slots. Custom instances intentionally do not read the legacy
 * per-driver bucket; otherwise one custom model added to `claude_openrouter`
 * can appear on the stock `claudeAgent` instance.
 */
function readInstanceCustomModels(
  settings: UnifiedSettings,
  instanceId: ProviderInstanceId,
  driverKind: ProviderDriverKind,
): ReadonlyArray<string> {
  const instance = settings.providerInstances?.[instanceId];
  const config = instance?.config;
  if (config !== null && typeof config === "object") {
    const value = (config as Record<string, unknown>).customModels;
    if (Array.isArray(value)) {
      return value.filter((entry): entry is string => typeof entry === "string");
    }
  }
  const defaultInstanceId = defaultInstanceIdForDriver(driverKind);
  if (instanceId !== defaultInstanceId) {
    return [];
  }
  const legacyProviders = settings.providers as Record<
    string,
    { readonly customModels: ReadonlyArray<string> } | undefined
  >;
  return legacyProviders[driverKind]?.customModels ?? [];
}

export interface AppModelOption {
  slug: string;
  name: string;
  shortName?: string;
  subProvider?: string;
  metaLabel?: string;
  promoLabel?: string;
  isCustom: boolean;
  isDefault?: boolean;
  /** Other names the provider gives this model right now (`opus`). */
  aliases?: ReadonlyArray<string>;
}

/**
 * Whether `selectedModel` is a pick of this model, a row the provider stopped
 * listing. Such a row stays for whoever already picked it, however the pick
 * was spelled (`fable-5.3` for `claude-fable-5-3`).
 */
function isKeptPick(
  model: ServerProvider["models"][number],
  selectedModel: string | null | undefined,
  provider: ProviderDriverKind,
): boolean {
  if (model.keptForExistingPicks !== true) return false;
  const selected = selectedModel?.trim();
  return (
    selected !== undefined &&
    selected.length > 0 &&
    (model.slug === selected || model.slug === normalizeModelSlug(selected, provider))
  );
}

/**
 * Whether a provider's model is offered in a list. A hidden one is not, with
 * one exception: a model the provider stopped listing is offered where it is
 * the current pick.
 */
function isOfferedModel(
  model: ServerProvider["models"][number],
  selectedModel: string | null | undefined,
  provider: ProviderDriverKind,
): boolean {
  return model.isHidden !== true || isKeptPick(model, selectedModel, provider);
}

/**
 * The option for a model the provider stopped listing, when `model` is a pick
 * of it on this instance. A picker adds it to its own list, so the thread, the
 * room agent or the setting already on it keeps it and nothing else is
 * offered it.
 */
export function getKeptModelOptionForPick(
  entry: ProviderInstanceEntry,
  model: string | null | undefined,
): AppModelOption | undefined {
  const kept = entry.models.find((candidate) => isKeptPick(candidate, model, entry.driverKind));
  return kept ? toAppModelOption(kept) : undefined;
}

function toAppModelOption(model: ServerProvider["models"][number]): AppModelOption {
  const option: AppModelOption = {
    slug: model.slug,
    name: model.name,
    isCustom: model.isCustom,
  };
  if (model.shortName) option.shortName = model.shortName;
  if (model.subProvider) option.subProvider = model.subProvider;
  const metaLabel = modelMetaLabel(model);
  if (metaLabel) option.metaLabel = metaLabel;
  if (model.promoLabel) option.promoLabel = model.promoLabel;
  if (model.isDefault !== undefined) option.isDefault = model.isDefault;
  if (model.aliases && model.aliases.length > 0) option.aliases = model.aliases;
  return option;
}

function readInstanceModelPreferences(
  settings: UnifiedSettings,
  instanceId: ProviderInstanceId,
): { readonly hiddenModels: ReadonlyArray<string>; readonly modelOrder: ReadonlyArray<string> } {
  return (
    settings.providerModelPreferences?.[instanceId] ?? {
      hiddenModels: [],
      modelOrder: [],
    }
  );
}

function applyInstanceModelPreferences(
  options: ReadonlyArray<AppModelOption>,
  preferences: {
    readonly hiddenModels: ReadonlyArray<string>;
    readonly modelOrder: ReadonlyArray<string>;
  },
): AppModelOption[] {
  const hiddenModels = new Set(preferences.hiddenModels);
  return sortModelsForProviderInstance(
    options.filter((option) => option.isCustom || !hiddenModels.has(option.slug)),
    { modelOrder: preferences.modelOrder },
  );
}

export function normalizeCustomModelSlugs(
  models: Iterable<string | null | undefined>,
  builtInModelSlugs: ReadonlySet<string>,
  provider: ProviderDriverKind = ProviderDriverKind.make("codex"),
): string[] {
  const normalizedModels: string[] = [];
  const seen = new Set<string>();

  for (const candidate of models) {
    const normalized = normalizeModelSlug(candidate, provider);
    if (
      !normalized ||
      normalized.length > MAX_CUSTOM_MODEL_LENGTH ||
      builtInModelSlugs.has(normalized) ||
      seen.has(normalized)
    ) {
      continue;
    }

    seen.add(normalized);
    normalizedModels.push(normalized);
    if (normalizedModels.length >= MAX_CUSTOM_MODEL_COUNT) {
      break;
    }
  }

  return normalizedModels;
}

export function getAppModelOptions(
  settings: UnifiedSettings,
  providers: ReadonlyArray<ServerProvider>,
  provider: ProviderDriverKind,
  selectedModel?: string | null,
): AppModelOption[] {
  const options: AppModelOption[] = getProviderModels(providers, provider)
    .filter((model) => isOfferedModel(model, selectedModel, provider))
    .map(toAppModelOption);
  const seen = new Set(options.map((option) => option.slug));
  const builtInModelSlugs = new Set(
    getProviderModels(providers, provider)
      .filter((model) => !model.isCustom)
      .map((model) => model.slug),
  );

  // Read from the default instance's config first (that's where edits
  // now land), falling back to the legacy per-kind bucket so unmigrated
  // settings and the initial render before the first write both still
  // see the user's authored custom models.
  const defaultInstanceId = defaultInstanceIdForDriver(provider);
  const customModels = readInstanceCustomModels(settings, defaultInstanceId, provider);
  for (const slug of normalizeCustomModelSlugs(customModels, builtInModelSlugs, provider)) {
    if (seen.has(slug)) {
      continue;
    }

    seen.add(slug);
    options.push({
      slug,
      name: slug,
      isCustom: true,
    });
  }

  return applyInstanceModelPreferences(
    options,
    readInstanceModelPreferences(settings, defaultInstanceId),
  );
}

/**
 * Instance-scoped variant of {@link getAppModelOptions}. Built-in models
 * come from the instance's own `entry.models` snapshot (rather than the
 * first-matching-kind fallback in `getProviderModels`), so each custom
 * instance gets the precise model list its driver reported. Custom model
 * slugs come from the instance's own `providerInstances[id].config.customModels`
 * when present, falling back to the legacy per-kind
 * `settings.providers[driverKind].customModels` bucket for default
 * instances only. This keeps two instances of the same kind from leaking
 * custom slugs into each other.
 *
 * `selectedModel` is a pick to resolve on this instance, when there is one. A
 * model the provider no longer lists is offered only to a pick of it. Lists
 * shown to the user leave it out and let each picker add its own current
 * pick ({@link getKeptModelOptionForPick}).
 */
export function getAppModelOptionsForInstance(
  settings: UnifiedSettings,
  entry: ProviderInstanceEntry,
  selectedModel?: string | null,
): AppModelOption[] {
  const options: AppModelOption[] = entry.models
    .filter((model) => isOfferedModel(model, selectedModel, entry.driverKind))
    .map(toAppModelOption);
  const seen = new Set(options.map((option) => option.slug));
  // A model the provider stopped listing is not one of its models any more:
  // adding its id by hand makes it the user's own entry.
  const builtInModelSlugs = new Set(
    entry.models
      .filter((model) => !model.isCustom && model.keptForExistingPicks !== true)
      .map((model) => model.slug),
  );

  const customModels = readInstanceCustomModels(settings, entry.instanceId, entry.driverKind);
  const normalizer = entry.driverKind;
  for (const slug of normalizeCustomModelSlugs(customModels, builtInModelSlugs, normalizer)) {
    if (seen.has(slug)) {
      continue;
    }

    seen.add(slug);
    options.push({ slug, name: slug, isCustom: true });
  }

  return applyInstanceModelPreferences(
    options,
    readInstanceModelPreferences(settings, entry.instanceId),
  );
}

// An existing pick can still name a listed model through an alias. Don't
// replace an unknown pick with a default just because it is first in the list.
export function resolveListedModelForInstance(
  settings: UnifiedSettings,
  entry: ProviderInstanceEntry,
  model: string,
): string | null {
  const options = getAppModelOptionsForInstance(settings, entry, model);
  return resolveSelectableModel(entry.driverKind, model, options);
}

export function resolveAppModelSelection(
  provider: ProviderDriverKind,
  settings: UnifiedSettings,
  providers: ReadonlyArray<ServerProvider>,
  selectedModel: string | null | undefined,
): string {
  const resolvedProvider = resolveSelectableProvider(providers, provider);
  const options = getAppModelOptions(settings, providers, resolvedProvider, selectedModel);
  return (
    resolveSelectableModel(resolvedProvider, selectedModel, options) ??
    getDefaultServerModel(providers, resolvedProvider)
  );
}

export function resolveAppModelSelectionForInstance(
  instanceId: ProviderInstanceId,
  settings: UnifiedSettings,
  providers: ReadonlyArray<ServerProvider>,
  selectedModel: string | null | undefined,
): string | null {
  const entry = deriveProviderInstanceEntries(providers).find(
    (candidate) => candidate.instanceId === instanceId,
  );
  if (!entry) return null;
  const options = getAppModelOptionsForInstance(settings, entry, selectedModel);
  const visibleBuiltInOptions = options.filter((option) => !option.isCustom);
  const liveDefault = visibleBuiltInOptions.find((option) => option.isDefault === true)?.slug;
  const backup = getBackupModels(entry.driverKind)
    .map((slug) => resolveSelectableModel(entry.driverKind, slug, visibleBuiltInOptions))
    .find((slug) => slug !== null);
  return (
    resolveSelectableModel(entry.driverKind, selectedModel, options) ??
    liveDefault ??
    backup ??
    options[0]?.slug ??
    entry.models[0]?.slug ??
    null
  );
}

/**
 * Instance-keyed model options map. Each configured instance gets its own
 * option list so the model picker can show the same driver's built-in and
 * custom instances side by side without collapsing them.
 */
export function getCustomModelOptionsByInstance(
  settings: UnifiedSettings,
  providers: ReadonlyArray<ServerProvider>,
  _selectedInstanceId?: ProviderInstanceId | null,
  _selectedModel?: string | null,
): ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>> {
  const out = new Map<ProviderInstanceId, ReadonlyArray<ModelEsque>>();
  for (const entry of deriveProviderInstanceEntries(providers)) {
    out.set(entry.instanceId, getAppModelOptionsForInstance(settings, entry));
  }
  return out;
}

/**
 * The providers a writing model (thread titles, commit messages) can come
 * from. A community agent is never one: the server won't write with an
 * agent Threadlines hasn't tested, so it is neither offered nor fallen
 * back to.
 */
export function writingModelProviders(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ServerProvider> {
  return providers.filter((provider) => provider.driver !== ACP_REGISTRY_DRIVER_KIND);
}

export function resolveAppModelSelectionState(
  settings: UnifiedSettings,
  allProviders: ReadonlyArray<ServerProvider>,
): ModelSelection {
  const providers = writingModelProviders(allProviders);
  const selection = settings.textGenerationModelSelection ?? {
    instanceId: DEFAULT_TEXT_GENERATION_INSTANCE_ID,
    model: DEFAULT_GIT_TEXT_GENERATION_MODEL,
  };
  const entries = deriveProviderInstanceEntries(providers);
  const selectedEntry = entries.find(
    (entry) => entry.instanceId === selection.instanceId && entry.enabled && entry.isAvailable,
  );
  const entry =
    selectedEntry ?? entries.find((candidate) => candidate.enabled && candidate.isAvailable);
  if (entry) {
    // When the instance changed due to fallback (e.g. selected instance was disabled),
    // don't carry over the old instance's model — use the fallback instance's default.
    const selectedModel = selectedEntry ? selection.model : null;
    const model =
      resolveAppModelSelectionForInstance(entry.instanceId, settings, providers, selectedModel) ??
      entry.models[0]?.slug ??
      DEFAULT_GIT_TEXT_GENERATION_MODEL_BY_PROVIDER[entry.driverKind];
    if (!model) {
      return createModelSelection(entry.instanceId, "", []);
    }
    const provider = entry.driverKind;
    const { modelOptionsForDispatch } = getComposerProviderState({
      provider,
      model,
      models: entry.models,
      prompt: "",
      modelOptions: selectedEntry ? selection.options : undefined,
    });

    return createModelSelection(entry.instanceId, model, modelOptionsForDispatch);
  }

  const provider = resolveSelectableProvider(providers, null);
  const keptSelectedProvider = false;

  // When the provider changed due to fallback (e.g. selected provider was disabled),
  // don't carry over the old provider's model — use the fallback provider's default.
  const selectedModel = keptSelectedProvider ? selection.model : null;
  const model = resolveAppModelSelection(provider, settings, providers, selectedModel);
  const { modelOptionsForDispatch } = getComposerProviderState({
    provider,
    model,
    models: getProviderModels(providers, provider),
    prompt: "",
    modelOptions: keptSelectedProvider ? selection.options : undefined,
  });

  return createModelSelection(defaultInstanceIdForDriver(provider), model, modelOptionsForDispatch);
}

function resolveModelSelectionForEntry(input: {
  readonly entry: ProviderInstanceEntry;
  readonly selectedEntry: ProviderInstanceEntry | null;
  readonly selectedModel: string | null | undefined;
  readonly selectedOptions: ModelSelection["options"] | undefined;
  readonly settings: UnifiedSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
}): ModelSelection | null {
  const model =
    resolveAppModelSelectionForInstance(
      input.entry.instanceId,
      input.settings,
      input.providers,
      input.selectedEntry ? input.selectedModel : null,
    ) ??
    input.entry.models[0]?.slug ??
    DEFAULT_GIT_TEXT_GENERATION_MODEL_BY_PROVIDER[input.entry.driverKind];
  if (!model) {
    return null;
  }

  const { modelOptionsForDispatch } = getComposerProviderState({
    provider: input.entry.driverKind,
    model,
    models: input.entry.models,
    prompt: "",
    modelOptions: input.selectedEntry ? input.selectedOptions : undefined,
  });

  return createModelSelection(input.entry.instanceId, model, modelOptionsForDispatch);
}

function resolveBackupTextGenerationModelSelection(input: {
  readonly settings: UnifiedSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly primarySelection: ModelSelection;
  readonly backupSelection: ModelSelection | null;
}): ModelSelection | null {
  const entries = deriveProviderInstanceEntries(writingModelProviders(input.providers));
  const primaryEntry = entries.find(
    (entry) => entry.instanceId === input.primarySelection.instanceId,
  );
  const eligibleEntries = entries.filter(
    (entry) =>
      entry.enabled &&
      entry.isAvailable &&
      (primaryEntry ? entry.driverKind !== primaryEntry.driverKind : true),
  );
  const selectedEntry =
    input.backupSelection === null
      ? null
      : (eligibleEntries.find((entry) => entry.instanceId === input.backupSelection?.instanceId) ??
        null);
  const entry = selectedEntry ?? eligibleEntries[0] ?? null;
  if (!entry) {
    return null;
  }

  return resolveModelSelectionForEntry({
    entry,
    selectedEntry,
    selectedModel: input.backupSelection?.model,
    selectedOptions: input.backupSelection?.options,
    settings: input.settings,
    providers: input.providers,
  });
}

export function resolveTextGenerationBackupModelSelectionState(
  settings: UnifiedSettings,
  providers: ReadonlyArray<ServerProvider>,
  primarySelection: ModelSelection = resolveAppModelSelectionState(settings, providers),
): ModelSelection | null {
  const backupSelection = settings.textGenerationBackupModelSelection;
  if (backupSelection === null) {
    return null;
  }
  return resolveBackupTextGenerationModelSelection({
    settings,
    providers,
    primarySelection,
    backupSelection,
  });
}

/**
 * The dedicated source control writer selection, resolved against the
 * available providers exactly like the primary text generation selection.
 * `null` means source control text uses the primary selection.
 */
export function resolveSourceControlWriterModelSelectionState(
  settings: UnifiedSettings,
  providers: ReadonlyArray<ServerProvider>,
): ModelSelection | null {
  const selection = settings.sourceControlWriterModelSelection ?? null;
  if (selection === null) {
    return null;
  }
  return resolveAppModelSelectionState(
    { ...settings, textGenerationModelSelection: selection },
    providers,
  );
}

export function resolveDefaultTextGenerationBackupModelSelectionState(
  settings: UnifiedSettings,
  providers: ReadonlyArray<ServerProvider>,
  primarySelection: ModelSelection = resolveAppModelSelectionState(settings, providers),
): ModelSelection | null {
  return resolveBackupTextGenerationModelSelection({
    settings,
    providers,
    primarySelection,
    backupSelection: null,
  });
}
