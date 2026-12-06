/**
 * Translates `@cursor/sdk` model catalog items (`Cursor.models.list()`) into
 * Threadlines `ServerProviderModel` descriptors and resolves Threadlines
 * `ModelSelection` back to `@cursor/sdk` `{ id, params, maxMode }`.
 *
 * Keeps Threadlines' canonical option IDs (`reasoning`, `contextWindow`,
 * `fastMode`, `thinking`) compatible with saved threads and UI pickers while
 * forwarding any additional SDK parameters verbatim.
 *
 * @module provider/cursorSdk/CursorSdkModels
 */
import {
  ProviderDriverKind,
  type ModelSelection,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type ServerProviderModel,
} from "@threadlines/contracts";
import { createModelCapabilities, normalizeModelSlug } from "@threadlines/shared/model";

import { buildBooleanOptionDescriptor, buildSelectOptionDescriptor } from "../providerSnapshot.ts";
import type {
  CursorSdkModelListItem,
  CursorSdkModelParameterDefinition,
  CursorSdkModelSelection,
} from "./CursorSdkProtocol.ts";

const CURSOR_DRIVER_KIND = ProviderDriverKind.make("cursor");

type CanonicalOptionId = "reasoning" | "contextWindow" | "fastMode" | "thinking";

function canonicalizeParameterId(param: CursorSdkModelParameterDefinition): string {
  const id = param.id.trim().toLowerCase();
  const name = param.displayName?.trim().toLowerCase() ?? "";
  if (
    id === "effort" ||
    id === "reasoning" ||
    id === "reasoning_effort" ||
    id === "reasoningeffort" ||
    name === "effort" ||
    name === "reasoning"
  ) {
    return "reasoning";
  }
  if (
    id === "context" ||
    id === "context_size" ||
    id === "context_window" ||
    id === "contextwindow"
  ) {
    return "contextWindow";
  }
  if (id === "fast" || id === "fast_mode" || id === "fastmode") {
    return "fastMode";
  }
  if (id === "thinking") {
    return "thinking";
  }
  return param.id.trim();
}

function isBooleanParameter(param: CursorSdkModelParameterDefinition): boolean {
  if (param.values.length !== 2) return false;
  const normalized = new Set(param.values.map((entry) => entry.value.trim().toLowerCase()));
  return normalized.has("true") && normalized.has("false");
}

function defaultParameterValues(item: CursorSdkModelListItem): ReadonlyMap<string, string> {
  const defaults = new Map<string, string>();
  const defaultVariant = item.variants?.find((variant) => variant.isDefault);
  if (!defaultVariant) return defaults;
  for (const param of defaultVariant.params) {
    defaults.set(param.id.trim(), param.value.trim());
  }
  return defaults;
}

function defaultLabelForOption(id: string, param: CursorSdkModelParameterDefinition): string {
  const explicit = param.displayName?.trim();
  if (explicit) return explicit;
  switch (id as CanonicalOptionId) {
    case "reasoning":
      return "Reasoning";
    case "contextWindow":
      return "Context Window";
    case "fastMode":
      return "Fast Mode";
    case "thinking":
      return "Thinking";
    default:
      return param.id;
  }
}

function normalizeReasoningValue(value: string | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  switch (normalized) {
    case "none":
    case "minimal":
    case "low":
    case "medium":
    case "high":
    case "max":
      return normalized;
    case "xhigh":
    case "extra-high":
    case "extra high":
      return "xhigh";
    default:
      return undefined;
  }
}

function stripBracketTraits(slug: string): string {
  const idx = slug.indexOf("[");
  return idx >= 0 ? slug.slice(0, idx).trim() : slug.trim();
}

function mapParameterToDescriptor(
  param: CursorSdkModelParameterDefinition,
  defaults: ReadonlyMap<string, string>,
): ProviderOptionDescriptor | undefined {
  if (param.values.length === 0) return undefined;
  const optionId = canonicalizeParameterId(param);
  const label = defaultLabelForOption(optionId, param);
  const defaultRaw = defaults.get(param.id.trim());

  if (isBooleanParameter(param)) {
    const currentValue = defaultRaw !== undefined ? defaultRaw.toLowerCase() === "true" : undefined;
    return buildBooleanOptionDescriptor({
      id: optionId,
      label,
      ...(currentValue !== undefined ? { currentValue } : {}),
    });
  }

  const defaultReasoning =
    optionId === "reasoning" ? normalizeReasoningValue(defaultRaw) : undefined;
  return buildSelectOptionDescriptor({
    id: optionId,
    label,
    options: param.values.map((entry) => {
      const value =
        optionId === "reasoning"
          ? (normalizeReasoningValue(entry.value) ?? entry.value)
          : entry.value;
      const isDefault =
        optionId === "reasoning"
          ? defaultReasoning !== undefined && value === defaultReasoning
          : defaultRaw !== undefined && entry.value === defaultRaw;
      return {
        value,
        label: entry.displayName?.trim() || entry.value,
        ...(isDefault ? { isDefault: true } : {}),
      };
    }),
  });
}

/** Convert `@cursor/sdk` `Cursor.models.list()` output into Threadlines model descriptors. */
export function mapCursorSdkModelsToServerModels(
  items: ReadonlyArray<CursorSdkModelListItem>,
): ReadonlyArray<ServerProviderModel> {
  const seen = new Set<string>();
  const models: Array<ServerProviderModel> = [];
  const hasExplicitDefault = items.some((item) => item.id === "default" || item.id === "auto");

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    const slug = item.id.trim();
    if (slug.length === 0 || seen.has(slug)) continue;
    seen.add(slug);

    const defaults = defaultParameterValues(item);
    const optionDescriptors: Array<ProviderOptionDescriptor> = [];
    const seenOptionIds = new Set<string>();
    for (const param of item.parameters ?? []) {
      const descriptor = mapParameterToDescriptor(param, defaults);
      if (!descriptor || seenOptionIds.has(descriptor.id)) continue;
      seenOptionIds.add(descriptor.id);
      optionDescriptors.push(descriptor);
    }

    const isDefault = hasExplicitDefault
      ? slug === "default" || (slug === "auto" && !items.some((entry) => entry.id === "default"))
      : index === 0;

    models.push({
      slug,
      name: item.displayName.trim() || slug,
      ...(item.description?.trim() ? { description: item.description.trim() } : {}),
      isCustom: false,
      ...(isDefault ? { isDefault: true } : {}),
      capabilities: createModelCapabilities({
        optionDescriptors,
        inputModalities: ["text", "image"],
      }),
    });
  }

  return models;
}

/** Find a catalog item matching a requested slug (exact ID, alias, or legacy alias). */
export function findCursorSdkModelItem(
  slug: string,
  catalog: ReadonlyArray<CursorSdkModelListItem>,
): CursorSdkModelListItem | undefined {
  const trimmed = stripBracketTraits(slug);
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  const normalized = normalizeModelSlug(trimmed, CURSOR_DRIVER_KIND)?.trim().toLowerCase() ?? lower;

  const exact = catalog.find((item) => item.id.toLowerCase() === lower);
  if (exact) return exact;

  const byAlias = catalog.find((item) =>
    item.aliases?.some((alias) => alias.trim().toLowerCase() === lower),
  );
  if (byAlias) return byAlias;

  if (normalized !== lower) {
    const byNormalized = catalog.find(
      (item) =>
        item.id.toLowerCase() === normalized ||
        item.aliases?.some((alias) => alias.trim().toLowerCase() === normalized),
    );
    if (byNormalized) return byNormalized;
  }

  // Legacy Threadlines default was "auto"; SDK catalog uses "default" (sometimes aliasing "auto").
  if (lower === "auto") {
    return catalog.find((item) => item.id.toLowerCase() === "default");
  }

  return undefined;
}

function findMatchingOptionValue(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  canonicalId: string,
  rawId: string,
): string | boolean | undefined {
  if (!options || options.length === 0) return undefined;
  const match = options.find((opt) => {
    const id = opt.id.trim();
    return (
      id === canonicalId ||
      id === rawId ||
      (canonicalId === "reasoning" && (id === "reasoningEffort" || id === "effort"))
    );
  });
  return match?.value;
}

/**
 * Resolve a Threadlines `ModelSelection` to the `{ id, params, maxMode }` shape
 * expected by `@cursor/sdk`.
 */
export function resolveCursorSdkModelSelection(
  selection: Pick<ModelSelection, "model" | "options"> | undefined,
  catalog: ReadonlyArray<CursorSdkModelListItem>,
): CursorSdkModelSelection {
  const rawSlug = stripBracketTraits(selection?.model ?? "") || "default";
  const matched = findCursorSdkModelItem(rawSlug, catalog);
  const id = matched?.id ?? (rawSlug.toLowerCase() === "auto" ? "default" : rawSlug);

  if (!matched || !matched.parameters || matched.parameters.length === 0) {
    return { id };
  }

  const params: Array<{ readonly id: string; readonly value: string }> = [];
  for (const param of matched.parameters) {
    const canonicalId = canonicalizeParameterId(param);
    const chosen = findMatchingOptionValue(selection?.options, canonicalId, param.id);
    if (chosen === undefined) continue;

    if (typeof chosen === "boolean") {
      if (isBooleanParameter(param)) {
        const target = chosen ? "true" : "false";
        const exactVal = param.values.find((entry) => entry.value.trim().toLowerCase() === target);
        if (exactVal) params.push({ id: param.id, value: exactVal.value });
      }
      continue;
    }

    const chosenLower = chosen.trim().toLowerCase();
    const chosenReasoning =
      canonicalId === "reasoning" ? normalizeReasoningValue(chosen) : undefined;
    const exactVal = param.values.find(
      (entry) =>
        entry.value.trim().toLowerCase() === chosenLower ||
        entry.displayName?.trim().toLowerCase() === chosenLower ||
        (chosenReasoning !== undefined &&
          (normalizeReasoningValue(entry.value) === chosenReasoning ||
            normalizeReasoningValue(entry.displayName) === chosenReasoning)),
    );
    if (exactVal) {
      params.push({ id: param.id, value: exactVal.value });
    }
  }

  const matchingVariants =
    params.length > 0 && matched.variants
      ? matched.variants.filter((variant) =>
          params.every((param) =>
            variant.params.some(
              (vp) => vp.id.trim() === param.id.trim() && vp.value.trim() === param.value.trim(),
            ),
          ),
        )
      : [];
  const maxMode =
    matchingVariants.length > 0 && matchingVariants.every((variant) => variant.isMaxMode === true);

  return {
    id,
    ...(params.length > 0 ? { params } : {}),
    ...(maxMode ? { maxMode: true } : {}),
  };
}
