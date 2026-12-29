import type {
  AutoArchiveInactiveThreadsDays,
  EnvironmentId,
  OrchestrationEstimateThreadStorageResult,
  OrchestrationMeasureDeletedThreadRecoveryResult,
  OrchestrationOrphanedWorktreeEstimate,
  ProviderDriverKind,
  ProviderInstanceConfig,
  ProviderInstanceId,
  ServerSettings,
  UnifiedSettings,
} from "@threadlines/contracts";
import {
  AUTO_ARCHIVE_INACTIVE_THREADS_DAY_OPTIONS,
  defaultInstanceIdForDriver,
} from "@threadlines/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@threadlines/contracts/settings";
import { placeById, placePage, type PlaceId } from "@threadlines/shared/appPlaces";
import { agentInvitesMode } from "@threadlines/shared/serverSettings";
import * as Equal from "effect/Equal";

import { formatBytes } from "../../lib/formatBytes";
import { isRetiredProviderDriver } from "../../retiredProviders";

export const ARCHIVED_THREAD_DELETE_AGE_OPTIONS = [30, 90, 180, 365] as const;
export type ArchivedThreadDeleteAgeDays = (typeof ARCHIVED_THREAD_DELETE_AGE_OPTIONS)[number];

const MS_PER_DAY = 24 * 60 * 60 * 1_000;

/** The settings a Restore defaults can turn back on for agents. Each one's default lets them. */
const AGENT_ABILITY_PLACES = [
  "threads.enableRooms",
  "threads.agentPages",
  "threads.commandRequests",
  "threads.startWhileTyping",
  "threads.agentInvites",
  "threads.agentThreads",
  "threads.agentChatReading",
  "instructions.notesMode",
] as const satisfies ReadonlyArray<PlaceId>;

/**
 * What Restore defaults would turn back on for agents, in the words of each
 * setting's row. A choice the user set to let agents do more (Without asking)
 * isn't here: going back to its default takes reach away.
 */
function agentAbilitiesBackOn(
  settings: ServerSettings,
  pageId?: PlaceId,
): ReadonlyArray<{ readonly title: string; readonly restoredTo: string }> {
  return AGENT_ABILITY_PLACES.flatMap((id) => {
    if (pageId !== undefined && placePage(id).id !== pageId) return [];
    const { title, value } = placeById(id);
    if (value?.kind === "switch") {
      return !value.read(settings) && value.read(DEFAULT_UNIFIED_SETTINGS)
        ? [{ title, restoredTo: "On" }]
        : [];
    }
    if (value?.kind === "choice") {
      const restored = value.read(DEFAULT_UNIFIED_SETTINGS);
      // What agents can do now: invites are off while Rooms is, whatever their
      // own choice says, and restoring Rooms brings them back.
      const current =
        id === "threads.agentInvites" ? agentInvitesMode(settings) : value.read(settings);
      return current === "off" && restored !== "off"
        ? [{ title, restoredTo: value.options[restored] ?? restored }]
        : [];
    }
    return [];
  });
}

/**
 * What the Restore defaults dialog asks. What the restore gives agents back is
 * listed on its own, because a setting turned off on purpose shouldn't come
 * back on under a plain "reset".
 */
export function buildRestoreDefaultsConfirmationMessage(input: {
  readonly changedSettingLabels: ReadonlyArray<string>;
  readonly settings: ServerSettings;
  readonly pageId?: PlaceId;
}): string {
  // Filter warnings by the page being restored so effective permissions that a
  // parent setting re-enables (such as invites when Rooms turns back on) still
  // warn even when their stored value already matches the default.
  const abilities = agentAbilitiesBackOn(input.settings, input.pageId);
  const others = input.changedSettingLabels.filter(
    (label) => !abilities.some((ability) => ability.title === label),
  );
  return [
    "Restore default settings?",
    ...(abilities.length > 0
      ? [
          "",
          "Agents get these abilities back:",
          ...abilities.map((ability) => `${ability.title}: ${ability.restoredTo}`),
        ]
      : []),
    ...(others.length > 0
      ? [
          "",
          `${abilities.length > 0 ? "This will also reset" : "This will reset"}: ${others.join(", ")}.`,
        ]
      : []),
  ].join("\n");
}

function collapseOtelSignalsUrl(input: {
  readonly tracesUrl: string;
  readonly metricsUrl: string;
}): string | null {
  const tracesSuffix = "/traces";
  const metricsSuffix = "/metrics";
  if (!input.tracesUrl.endsWith(tracesSuffix) || !input.metricsUrl.endsWith(metricsSuffix)) {
    return null;
  }

  const tracesBase = input.tracesUrl.slice(0, -tracesSuffix.length);
  const metricsBase = input.metricsUrl.slice(0, -metricsSuffix.length);
  if (tracesBase !== metricsBase) {
    return null;
  }

  return `${tracesBase}/{traces,metrics}`;
}

export function formatDiagnosticsDescription(input: {
  readonly localTracingEnabled: boolean;
  readonly otlpTracesEnabled: boolean;
  readonly otlpTracesUrl?: string | undefined;
  readonly otlpMetricsEnabled: boolean;
  readonly otlpMetricsUrl?: string | undefined;
}): string {
  const mode = input.localTracingEnabled ? "Local trace file" : "Terminal logs only";
  const tracesUrl = input.otlpTracesEnabled ? input.otlpTracesUrl : undefined;
  const metricsUrl = input.otlpMetricsEnabled ? input.otlpMetricsUrl : undefined;

  if (tracesUrl && metricsUrl) {
    const collapsedUrl = collapseOtelSignalsUrl({ tracesUrl, metricsUrl });
    return collapsedUrl
      ? `${mode}. Exporting OTEL to ${collapsedUrl}.`
      : `${mode}. Exporting OTEL traces to ${tracesUrl} and metrics to ${metricsUrl}.`;
  }

  if (tracesUrl) {
    return `${mode}. Exporting OTEL traces to ${tracesUrl}.`;
  }

  if (metricsUrl) {
    return `${mode}. Exporting OTEL metrics to ${metricsUrl}.`;
  }

  return `${mode}.`;
}

type ProviderSettingsState = Pick<ServerSettings, "providers" | "providerInstances">;
type LegacyProviderSettings = ServerSettings["providers"][keyof ServerSettings["providers"]];

export interface ProviderSettingsRow {
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly driver: ProviderDriverKind;
  readonly isDefault: boolean;
  readonly isDirty?: boolean;
}

function readLegacyProviderConfig(
  settings: ProviderSettingsState,
  driver: ProviderDriverKind,
): LegacyProviderSettings | undefined {
  const legacyProviders = settings.providers as Record<string, LegacyProviderSettings | undefined>;
  return legacyProviders[driver];
}

function readDefaultLegacyProviderConfig(
  driver: ProviderDriverKind,
): LegacyProviderSettings | undefined {
  const defaultLegacyProviders = DEFAULT_UNIFIED_SETTINGS.providers as Record<
    string,
    LegacyProviderSettings | undefined
  >;
  return defaultLegacyProviders[driver];
}

/**
 * The reset-to-defaults control is for real changes: binary path, custom
 * models, name, color, environment. The on/off switch shows its own state, so
 * turning an opt-in provider (fx, Cursor) on or off alone is not a change.
 */
function withoutEnabled(config: unknown): unknown {
  if (typeof config !== "object" || config === null) {
    return config;
  }
  const { enabled: _enabled, ...rest } = config as Record<string, unknown>;
  return rest;
}

function isDefaultEquivalentInstance(
  instance: ProviderInstanceConfig,
  defaultConfig: LegacyProviderSettings | undefined,
): boolean {
  const { driver: _driver, enabled: _enabled, config, ...extras } = instance;
  return (
    Object.values(extras).every((value) => value === undefined) &&
    defaultConfig !== undefined &&
    Equal.equals(withoutEnabled(config ?? {}), withoutEnabled(defaultConfig))
  );
}

export function deriveProviderSettingsRows(input: {
  readonly settings: ProviderSettingsState;
  readonly maintainedDriverKinds: ReadonlyArray<ProviderDriverKind>;
}): ReadonlyArray<ProviderSettingsRow> {
  const visibleDriverKinds = [...input.maintainedDriverKinds];

  const instancesByDriver = new Map<
    ProviderDriverKind,
    Array<[ProviderInstanceId, ProviderInstanceConfig]>
  >();
  for (const [rawId, instance] of Object.entries(input.settings.providerInstances ?? {})) {
    const driver = instance.driver;
    const list = instancesByDriver.get(driver) ?? [];
    list.push([rawId as ProviderInstanceId, instance]);
    instancesByDriver.set(driver, list);
  }

  const rows: ProviderSettingsRow[] = [];

  for (const driver of visibleDriverKinds) {
    const defaultInstanceId = defaultInstanceIdForDriver(driver);
    const explicitInstance = input.settings.providerInstances?.[defaultInstanceId];
    const legacyConfig = readLegacyProviderConfig(input.settings, driver);
    const defaultLegacyConfig = readDefaultLegacyProviderConfig(driver);

    const effectiveInstance =
      explicitInstance ??
      (legacyConfig !== undefined
        ? ({
            driver,
            enabled: legacyConfig.enabled,
            config: legacyConfig,
          } satisfies ProviderInstanceConfig)
        : undefined);
    // A driver with no row of its own (community agents) still lists the
    // instances it has.
    if (effectiveInstance !== undefined) {
      const isDirty =
        explicitInstance !== undefined
          ? !isDefaultEquivalentInstance(explicitInstance, defaultLegacyConfig)
          : legacyConfig !== undefined &&
            defaultLegacyConfig !== undefined &&
            !Equal.equals(withoutEnabled(legacyConfig), withoutEnabled(defaultLegacyConfig));

      rows.push({
        instanceId: defaultInstanceId,
        instance: effectiveInstance,
        driver,
        isDefault: true,
        isDirty,
      });
    }

    for (const [id, instance] of instancesByDriver.get(driver) ?? []) {
      if (id === defaultInstanceId) continue;
      rows.push({ instanceId: id, instance, driver: instance.driver, isDefault: false });
    }
  }

  return rows;
}

/**
 * Explicit `providerInstances` entries belonging to retired drivers (such as
 * legacy Grok CLI accounts or explicit `providerInstances.grok` overrides).
 * Never synthesizes rows from `settings.providers.grok`.
 */
export function deriveRetiredProviderSettingsRows(
  settings: ProviderSettingsState,
): ReadonlyArray<ProviderSettingsRow> {
  const rows: ProviderSettingsRow[] = [];
  for (const [rawId, instance] of Object.entries(settings.providerInstances ?? {})) {
    if (!isRetiredProviderDriver(instance.driver)) continue;
    rows.push({
      instanceId: rawId as ProviderInstanceId,
      instance,
      driver: instance.driver,
      isDefault: false,
    });
  }
  return rows;
}

export function buildProviderInstanceUpdatePatch(input: {
  readonly settings: Pick<ServerSettings, "providers" | "providerInstances">;
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly driver: ProviderDriverKind;
  readonly isDefault: boolean;
  readonly textGenerationModelSelection?:
    | ServerSettings["textGenerationModelSelection"]
    | undefined;
  readonly textGenerationBackupModelSelection?:
    | ServerSettings["textGenerationBackupModelSelection"]
    | undefined;
}): Partial<UnifiedSettings> {
  type LegacyProviderSettings = ServerSettings["providers"][keyof ServerSettings["providers"]];
  const legacyProviderDefaults = DEFAULT_UNIFIED_SETTINGS.providers as Record<
    string,
    LegacyProviderSettings | undefined
  >;
  const legacyProviderDefault = input.isDefault ? legacyProviderDefaults[input.driver] : undefined;
  return {
    ...(legacyProviderDefault !== undefined
      ? {
          providers: {
            ...input.settings.providers,
            [input.driver]: legacyProviderDefault,
          } as ServerSettings["providers"],
        }
      : {}),
    providerInstances: {
      ...input.settings.providerInstances,
      [input.instanceId]: input.instance,
    },
    ...(input.textGenerationModelSelection !== undefined
      ? { textGenerationModelSelection: input.textGenerationModelSelection }
      : {}),
    ...(input.textGenerationBackupModelSelection !== undefined
      ? { textGenerationBackupModelSelection: input.textGenerationBackupModelSelection }
      : {}),
  };
}

export function formatThreadCount(count: number): string {
  return count === 1 ? "1 thread" : `${count} threads`;
}

export function formatAutoArchiveDaysLabel(days: AutoArchiveInactiveThreadsDays): string {
  return days === 0 ? "Off" : `${days} days`;
}

export function formatAutoArchiveCandidateSummary(
  count: number,
  days: AutoArchiveInactiveThreadsDays,
) {
  if (days === 0) {
    return `${formatThreadCount(count)} inactive for 30+ days.`;
  }
  return `${formatThreadCount(count)} inactive for ${days}+ days.`;
}

export function parseAutoArchiveDays(value: string): AutoArchiveInactiveThreadsDays | null {
  const parsed = Number(value);
  return AUTO_ARCHIVE_INACTIVE_THREADS_DAY_OPTIONS.includes(
    parsed as AutoArchiveInactiveThreadsDays,
  )
    ? (parsed as AutoArchiveInactiveThreadsDays)
    : null;
}

export function formatArchivedThreadDeleteAgeLabel(days: ArchivedThreadDeleteAgeDays): string {
  return `${days}+ days`;
}

export function parseArchivedThreadDeleteAgeDays(
  value: string,
): ArchivedThreadDeleteAgeDays | null {
  const parsed = Number(value);
  return ARCHIVED_THREAD_DELETE_AGE_OPTIONS.includes(parsed as ArchivedThreadDeleteAgeDays)
    ? (parsed as ArchivedThreadDeleteAgeDays)
    : null;
}

export function isArchivedThreadOlderThan(input: {
  readonly archivedAt: string | null;
  readonly olderThanDays: ArchivedThreadDeleteAgeDays;
  readonly nowMs?: number;
}): boolean {
  if (input.archivedAt === null) {
    return false;
  }

  const archivedAtMs = Date.parse(input.archivedAt);
  if (!Number.isFinite(archivedAtMs)) {
    return false;
  }

  return archivedAtMs <= (input.nowMs ?? Date.now()) - input.olderThanDays * MS_PER_DAY;
}

export const ARCHIVED_THREADS_PAGE_SIZE = 50;

/** Newest archive first; threads without an archive time fall back to creation time. */
export function compareArchivedThreadsNewestFirst(
  left: { readonly id: string; readonly archivedAt: string | null; readonly createdAt: string },
  right: { readonly id: string; readonly archivedAt: string | null; readonly createdAt: string },
): number {
  const leftKey = left.archivedAt ?? left.createdAt;
  const rightKey = right.archivedAt ?? right.createdAt;
  return rightKey.localeCompare(leftKey) || right.id.localeCompare(left.id);
}

/**
 * Narrows the archive list by project and search text. Every word in the query must
 * appear in the thread title or its project name, case-insensitively.
 */
export function filterArchivedThreads<
  T extends {
    readonly title: string;
    readonly project: { readonly key: string; readonly name: string };
  },
>(
  threads: ReadonlyArray<T>,
  filter: { readonly query: string; readonly projectKey: string | null },
): ReadonlyArray<T> {
  const terms = filter.query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0 && filter.projectKey === null) {
    return threads;
  }
  return threads.filter((thread) => {
    if (filter.projectKey !== null && thread.project.key !== filter.projectKey) {
      return false;
    }
    const haystack = `${thread.title} ${thread.project.name}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

export function buildArchivedThreadBulkDeleteConfirmationMessage(input: {
  readonly days: ArchivedThreadDeleteAgeDays;
  readonly groups: ReadonlyArray<{ readonly projectName: string | null; readonly count: number }>;
}): string {
  const count = input.groups.reduce((total, group) => total + group.count, 0);
  const projectLines = input.groups.slice(0, 6).map((group) => {
    const projectName = group.projectName ?? "Unknown project";
    return `- ${projectName}: ${formatThreadCount(group.count)}`;
  });
  const remainingProjectCount = input.groups.length - projectLines.length;

  return [
    `Delete ${formatThreadCount(count)} archived for ${input.days}+ days?`,
    "This permanently clears conversation history for these archived threads.",
    "This cannot be undone.",
    "",
    ...projectLines,
    ...(remainingProjectCount > 0 ? [`- ${remainingProjectCount} more projects`] : []),
  ].join("\n");
}

export interface ArchivedStorageWorktreeEntry extends OrchestrationOrphanedWorktreeEstimate {
  readonly environmentId: EnvironmentId;
  readonly environmentName: string | null;
}

export interface AggregatedArchivedStorageEstimate {
  readonly coveredEnvironmentCount: number;
  readonly uncoveredEnvironmentNames: ReadonlyArray<string>;
  readonly fileBytes: number;
  readonly databaseBytes: number;
  readonly databaseBytesPartial: boolean;
  readonly anyDatabaseWithoutAutoReclaim: boolean;
  readonly unmeasuredProviderCount: number;
  readonly orphanedWorktrees: ReadonlyArray<ArchivedStorageWorktreeEntry>;
  readonly worktreeBytesKnown: number;
  readonly worktreeBytesPartial: boolean;
  readonly worktreeBytesUnmeasuredCount: number;
}

export function formatStorageByteCount(bytes: number, partial = false): string {
  const formatted = formatBytes(Math.max(0, bytes));
  if (!partial) return formatted;
  const spaceIndex = formatted.indexOf(" ");
  if (spaceIndex === -1) return `${formatted}+`;
  return `${formatted.slice(0, spaceIndex)}+ ${formatted.slice(spaceIndex + 1)}`;
}

export function formatWorktreeCount(count: number): string {
  return count === 1 ? "1 orphaned worktree" : `${count} orphaned worktrees`;
}

export function isArchiveChangedRefusalError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("refusal" in error && (error as { refusal?: unknown }).refusal === "archive_changed") {
    return true;
  }
  if ("cause" in error) {
    return isArchiveChangedRefusalError((error as { cause?: unknown }).cause);
  }
  return false;
}

export function aggregateArchivedStorageEstimates(input: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly environmentName: string | null;
    readonly estimate: OrchestrationEstimateThreadStorageResult | null;
  }>;
}): AggregatedArchivedStorageEstimate {
  let coveredEnvironmentCount = 0;
  const uncoveredEnvironmentNames: Array<string> = [];
  let fileBytes = 0;
  let databaseBytes = 0;
  let databaseBytesPartial = false;
  let anyDatabaseWithoutAutoReclaim = false;
  let unmeasuredProviderCount = 0;
  const orphanedWorktrees: Array<ArchivedStorageWorktreeEntry> = [];
  let worktreeBytesKnown = 0;
  let worktreeBytesPartial = false;
  let worktreeBytesUnmeasuredCount = 0;

  for (const env of input.environments) {
    if (env.estimate === null) {
      uncoveredEnvironmentNames.push(env.environmentName ?? env.environmentId);
      continue;
    }
    coveredEnvironmentCount += 1;
    fileBytes += env.estimate.fileBytes;
    databaseBytes += env.estimate.databaseBytes;
    if (env.estimate.databaseBytesPartial) databaseBytesPartial = true;
    if (!env.estimate.databaseAutoReclaimsSpace) anyDatabaseWithoutAutoReclaim = true;
    unmeasuredProviderCount += env.estimate.unmeasuredProviderCount;

    for (const wt of env.estimate.orphanedWorktrees) {
      orphanedWorktrees.push({
        ...wt,
        environmentId: env.environmentId,
        environmentName: env.environmentName,
      });
      if (wt.bytes === null) {
        worktreeBytesUnmeasuredCount += 1;
      } else {
        worktreeBytesKnown += wt.bytes;
        if (wt.bytesPartial) worktreeBytesPartial = true;
      }
    }
  }

  return {
    coveredEnvironmentCount,
    uncoveredEnvironmentNames,
    fileBytes,
    databaseBytes,
    databaseBytesPartial,
    anyDatabaseWithoutAutoReclaim,
    unmeasuredProviderCount,
    orphanedWorktrees,
    worktreeBytesKnown,
    worktreeBytesPartial,
    worktreeBytesUnmeasuredCount,
  };
}

export function formatArchivedDeleteRowStatus(input: {
  readonly threadCount: number;
  readonly days: ArchivedThreadDeleteAgeDays;
  readonly isEstimating: boolean;
  readonly estimate: AggregatedArchivedStorageEstimate | null;
}): string {
  const base = `${formatThreadCount(input.threadCount)} archived for ${input.days}+ days.`;
  if (input.threadCount === 0) {
    return base;
  }
  if (
    input.isEstimating &&
    (input.estimate === null || input.estimate.coveredEnvironmentCount === 0)
  ) {
    return `${base} Estimating space...`;
  }
  if (input.estimate === null || input.estimate.coveredEnvironmentCount === 0) {
    return base;
  }

  const parts: Array<string> = [];
  if (input.estimate.fileBytes > 0) {
    parts.push(`~${formatStorageByteCount(input.estimate.fileBytes)} files`);
  }
  if (input.estimate.databaseBytes > 0) {
    parts.push(
      `~${formatStorageByteCount(input.estimate.databaseBytes, input.estimate.databaseBytesPartial)} database`,
    );
  }
  if (input.estimate.orphanedWorktrees.length > 0) {
    parts.push(formatWorktreeCount(input.estimate.orphanedWorktrees.length));
  }

  if (parts.length === 0) {
    if (input.estimate.unmeasuredProviderCount > 0) {
      return `${base} External agent history size unavailable.`;
    }
    return base;
  }

  const suffix =
    input.estimate.uncoveredEnvironmentNames.length > 0
      ? ` (excludes ${input.estimate.uncoveredEnvironmentNames.length === 1 ? "1 computer" : `${input.estimate.uncoveredEnvironmentNames.length} computers`})`
      : "";
  return `${base} ${parts.join(", ")}${suffix}.`;
}

export function formatArchivedBulkDeleteRecoverySummary(input: {
  readonly days: ArchivedThreadDeleteAgeDays;
  readonly recoveries: ReadonlyArray<OrchestrationMeasureDeletedThreadRecoveryResult>;
  readonly uncoveredEnvironmentCount: number;
  readonly skippedCount: number;
  readonly requestedWorktreesRemoved: number;
}): string {
  const verified = input.recoveries.filter((entry) => entry.verified);
  if (verified.length === 0) {
    const fallbackParts = [`Deleted threads archived for ${input.days}+ days.`];
    if (input.requestedWorktreesRemoved > 0) {
      fallbackParts.push(
        `Removed ${input.requestedWorktreesRemoved === 1 ? "1 orphaned worktree" : `${input.requestedWorktreesRemoved} orphaned worktrees`}.`,
      );
    }
    if (input.skippedCount > 0) {
      fallbackParts.push(
        `Skipped ${formatThreadCount(input.skippedCount)} that changed before deletion.`,
      );
    }
    return fallbackParts.join(" ");
  }

  let freedFileBytes = 0;
  let pendingFileBytes = 0;
  let remainingFileBytes = 0;
  let clearedDatabaseBytes = 0;
  let queuedDatabaseBytes = 0;
  let databaseBytesPartial = false;
  let anyDatabaseWithoutAutoReclaim = false;
  let removedWorktreeCount = 0;
  let removedWorktreeBytes = 0;
  let removedWorktreeBytesPartial = false;
  let removedWorktreeBytesUnknownCount = 0;
  let unmeasuredProviderCount = 0;

  for (const item of verified) {
    freedFileBytes += item.freedFileBytes;
    pendingFileBytes += item.pendingFileBytes;
    remainingFileBytes += item.remainingFileBytes;
    clearedDatabaseBytes += item.clearedDatabaseBytes;
    queuedDatabaseBytes += item.queuedDatabaseBytes;
    if (item.databaseBytesPartial) databaseBytesPartial = true;
    if (!item.databaseAutoReclaimsSpace) anyDatabaseWithoutAutoReclaim = true;
    removedWorktreeCount += item.removedWorktreeCount;
    removedWorktreeBytes += item.removedWorktreeBytes;
    if (item.removedWorktreeBytesPartial) removedWorktreeBytesPartial = true;
    removedWorktreeBytesUnknownCount += item.removedWorktreeBytesUnknownCount;
    unmeasuredProviderCount += item.unmeasuredProviderCount;
  }

  const sentences: Array<string> = [];
  const totalFreedDiskBytes = freedFileBytes + removedWorktreeBytes;
  const diskPartial = removedWorktreeBytesPartial;

  if (totalFreedDiskBytes > 0 && removedWorktreeCount > 0) {
    const worktreePhrase =
      removedWorktreeBytesUnknownCount > 0
        ? `including ${removedWorktreeCount} ${removedWorktreeCount === 1 ? "worktree" : "worktrees"} (${removedWorktreeBytesUnknownCount} unmeasured)`
        : `including ${removedWorktreeCount} ${removedWorktreeCount === 1 ? "worktree" : "worktrees"}`;
    sentences.push(
      `Freed ~${formatStorageByteCount(totalFreedDiskBytes, diskPartial)} on disk (${worktreePhrase}).`,
    );
  } else if (totalFreedDiskBytes > 0) {
    sentences.push(`Freed ~${formatStorageByteCount(totalFreedDiskBytes, diskPartial)} on disk.`);
  } else if (removedWorktreeCount > 0) {
    sentences.push(
      `Removed ${removedWorktreeCount === 1 ? "1 orphaned worktree" : `${removedWorktreeCount} orphaned worktrees`}.`,
    );
  }

  if (clearedDatabaseBytes > 0) {
    sentences.push(`Cleared ~${formatStorageByteCount(clearedDatabaseBytes)} in database rows.`);
  }
  if (queuedDatabaseBytes > 0) {
    const formatted = formatStorageByteCount(queuedDatabaseBytes, databaseBytesPartial);
    sentences.push(
      anyDatabaseWithoutAutoReclaim
        ? `~${formatted} of database history queued for cleanup (reused inside state.sqlite until compacted).`
        : `~${formatted} of database history queued for background cleanup.`,
    );
  }
  if (pendingFileBytes > 0) {
    sentences.push(
      `~${formatStorageByteCount(pendingFileBytes)} of page files queued for cleanup.`,
    );
  }
  if (remainingFileBytes > 0) {
    sentences.push(`~${formatStorageByteCount(remainingFileBytes)} of files remained on disk.`);
  }
  if (unmeasuredProviderCount > 0) {
    sentences.push("Excludes external agent history.");
  }
  if (input.uncoveredEnvironmentCount > 0) {
    sentences.push(
      `Excludes ${input.uncoveredEnvironmentCount === 1 ? "1 computer" : `${input.uncoveredEnvironmentCount} computers`} without storage reporting.`,
    );
  }
  if (input.skippedCount > 0) {
    sentences.push(
      `Skipped ${formatThreadCount(input.skippedCount)} that changed before deletion.`,
    );
  }

  if (sentences.length === 0) {
    return `Deleted threads archived for ${input.days}+ days.`;
  }
  return sentences.join(" ");
}
