import type {
  ModelSelection,
  OrchestrationThreadParticipant,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProvider,
} from "@threadlines/contracts";
import { activeParticipants } from "@threadlines/shared/threadParticipants";

import type { ProviderInstanceEntry } from "./providerInstances";
import { ownAgentSession } from "./rooms";

export const RETIRED_GROK_DRIVER_KIND = "grok";
export const GROK_BUILD_INSTANCE_ID = "cursor";

type ProviderLookupLike =
  | Pick<ServerProvider, "instanceId" | "driver" | "availability">
  | Pick<ProviderInstanceEntry, "instanceId" | "driverKind" | "isAvailable">;

function providerDriverOf(entry: ProviderLookupLike): string {
  return "driver" in entry ? String(entry.driver) : String(entry.driverKind);
}

function providerAvailableOf(entry: ProviderLookupLike): boolean {
  return "isAvailable" in entry
    ? entry.isAvailable !== false
    : entry.availability !== "unavailable";
}

/** True when a provider driver kind has been retired from active use. */
export function isRetiredProviderDriver(
  driver: string | ProviderDriverKind | null | undefined,
): boolean {
  return driver !== null && driver !== undefined && String(driver) === RETIRED_GROK_DRIVER_KIND;
}

/**
 * True when an instance id belongs to the retired Grok CLI driver.
 *
 * Checks live/unavailable snapshots first so a non-Grok instance is never
 * misclassified, then falls back to the reserved `"grok"` / `"grok_*"` naming
 * when no snapshot exists (for example, legacy `providers.grok` threads after
 * removing `GrokDriver` from `BUILT_IN_DRIVERS`).
 */
export function isRetiredProviderInstanceId(
  instanceId: string | ProviderInstanceId | null | undefined,
  providers?: ReadonlyArray<ProviderLookupLike>,
): boolean {
  if (!instanceId) return false;
  const id = String(instanceId);
  const match = providers?.find((candidate) => String(candidate.instanceId) === id);
  if (match) {
    return isRetiredProviderDriver(providerDriverOf(match));
  }
  return id === RETIRED_GROK_DRIVER_KIND || id.startsWith(`${RETIRED_GROK_DRIVER_KIND}_`);
}

/**
 * True when an instance cannot receive new turns because its driver is retired
 * or its server snapshot is marked unavailable.
 */
export function isUnavailableOrRetiredInstanceId(
  instanceId: string | ProviderInstanceId | null | undefined,
  providers?: ReadonlyArray<ProviderLookupLike>,
): boolean {
  if (!instanceId) return false;
  if (isRetiredProviderInstanceId(instanceId, providers)) return true;
  const id = String(instanceId);
  const match = providers?.find((candidate) => String(candidate.instanceId) === id);
  return match !== undefined && !providerAvailableOf(match);
}

export interface LegacyGrokThreadLike {
  readonly modelSelection: ModelSelection;
  readonly session?:
    | {
        readonly provider?: string | null | undefined;
        readonly providerInstanceId?: ProviderInstanceId | null | undefined;
        readonly participantId?: string | null | undefined;
      }
    | null
    | undefined;
  readonly participants?: ReadonlyArray<OrchestrationThreadParticipant> | undefined;
}

/**
 * True when a persisted thread's own agent belongs to the retired Grok CLI
 * driver AND there are no live non-retired room participants that can keep the
 * thread active. Such threads stay read-only until the user explicitly chooses
 * an in-place handoff (Grok Build or another live agent) or continues in a new
 * thread.
 */
export function isRetiredLegacyGrokThread(input: {
  readonly thread: LegacyGrokThreadLike | null | undefined;
  readonly providers?: ReadonlyArray<ProviderLookupLike>;
  readonly roomsEnabled?: boolean;
}): boolean {
  const { thread, providers, roomsEnabled = false } = input;
  if (!thread) return false;

  const ownSession = ownAgentSession(
    thread as {
      readonly session?: {
        readonly provider?: string | null | undefined;
        readonly providerInstanceId?: ProviderInstanceId | null | undefined;
        readonly participantId?: null;
      } | null;
    },
  );
  const ownAgentIsRetiredGrok =
    ownSession !== null
      ? ownSession.provider !== undefined && ownSession.provider !== null
        ? isRetiredProviderDriver(ownSession.provider)
        : isRetiredProviderInstanceId(
            ownSession.providerInstanceId ?? thread.modelSelection.instanceId,
            providers,
          )
      : isRetiredProviderInstanceId(thread.modelSelection.instanceId, providers);

  if (!ownAgentIsRetiredGrok) {
    return false;
  }

  if (roomsEnabled) {
    const hasLiveParticipant = activeParticipants({
      participants: thread.participants ?? [],
    }).some(
      (participant) =>
        !isUnavailableOrRetiredInstanceId(participant.modelSelection.instanceId, providers),
    );
    if (hasLiveParticipant) {
      return false;
    }
  }

  return true;
}

export interface RetiredGrokHandoffOptions {
  /** Enabled, available Grok Build (`cursor`) instance if ready for direct handoff. */
  readonly grokBuildEntry: ProviderInstanceEntry | null;
  /** Other enabled, available live provider instances besides `grokBuildEntry`. */
  readonly otherLiveEntries: ReadonlyArray<ProviderInstanceEntry>;
  /** Best default live instance for continuing in a new thread or in place. */
  readonly preferredEntry: ProviderInstanceEntry | null;
}

export function resolveRetiredGrokHandoffOptions(
  entries: ReadonlyArray<ProviderInstanceEntry>,
): RetiredGrokHandoffOptions {
  const liveEnabled = entries.filter(
    (entry) => entry.enabled && entry.isAvailable && !isRetiredProviderDriver(entry.driverKind),
  );
  const grokBuildEntry =
    liveEnabled.find((entry) => String(entry.instanceId) === GROK_BUILD_INSTANCE_ID) ??
    liveEnabled.find((entry) => String(entry.driverKind) === GROK_BUILD_INSTANCE_ID) ??
    null;
  const otherLiveEntries = liveEnabled.filter(
    (entry) => grokBuildEntry === null || entry.instanceId !== grokBuildEntry.instanceId,
  );
  return {
    grokBuildEntry,
    otherLiveEntries,
    preferredEntry: grokBuildEntry ?? otherLiveEntries[0] ?? null,
  };
}
