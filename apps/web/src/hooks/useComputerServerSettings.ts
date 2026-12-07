/**
 * Computer-targeted server settings reads and writes.
 *
 * Reads and writes `ServerSettings`, providers, descriptor, and readiness for
 * whichever computer is selected: this app's primary backend or any connected
 * saved computer in Fleet (including a phone's paired saved computer).
 *
 * @module useComputerServerSettings
 */
import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@threadlines/contracts";
import type { UnifiedSettings } from "@threadlines/contracts/settings";
import { applyServerSettingsPatch } from "@threadlines/shared/serverSettings";
import { useCallback, useMemo } from "react";

import { readEnvironmentApi, useEnvironmentApiAvailable } from "../environmentApi";
import {
  readPrimaryEnvironmentDescriptor,
  usePrimaryEnvironmentDescriptor,
  usePrimaryEnvironmentId,
} from "../environments/primary";
import { isProviderComputerThisOne } from "../environments/providerComputer";
import {
  readEnvironmentConnection,
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../environments/runtime";
import type { SavedEnvironmentConnectionState } from "../environments/runtime/catalog";
import { getServerConfig, useServerConfig } from "../rpc/serverState";
import { useStore } from "../store";
import { updateSettingsAndPersist, useSettings } from "./useSettings";

const EMPTY_PROVIDERS: ReadonlyArray<ServerProvider> = [];

const savedWriteSeqByEnvironment = new Map<EnvironmentId, number>();

function nextSavedWriteSeq(environmentId: EnvironmentId): number {
  const next = (savedWriteSeqByEnvironment.get(environmentId) ?? 0) + 1;
  savedWriteSeqByEnvironment.set(environmentId, next);
  return next;
}

function latestSavedWriteSeq(environmentId: EnvironmentId): number {
  return savedWriteSeqByEnvironment.get(environmentId) ?? 0;
}

export function __resetComputerServerSettingsWriteStateForTests(): void {
  savedWriteSeqByEnvironment.clear();
}

export interface ComputerServerSettingsWriteOptions {
  /**
   * Whether to apply the patch in memory immediately before the RPC settles.
   * Pass `false` for server-validated path inputs so rejected values never
   * appear saved.
   */
  readonly optimistic?: boolean;
}

function resolveImperativeTarget(environmentId: EnvironmentId | null | undefined): {
  readonly targetEnvironmentId: EnvironmentId | null;
  readonly useSavedBackend: boolean;
} {
  const primaryEnvironmentId = readPrimaryEnvironmentDescriptor()?.environmentId ?? null;
  const activeEnvironmentId = useStore.getState().activeEnvironmentId;
  const appConfigEnvironmentId = getServerConfig()?.environment.environmentId ?? null;
  const targetEnvironmentId =
    environmentId ?? primaryEnvironmentId ?? activeEnvironmentId ?? appConfigEnvironmentId;
  const hasSavedEntry =
    targetEnvironmentId !== null &&
    (useSavedEnvironmentRuntimeStore.getState().byId[targetEnvironmentId] !== undefined ||
      useSavedEnvironmentRegistryStore.getState().byId[targetEnvironmentId] !== undefined);
  const useSavedBackend =
    targetEnvironmentId !== null && targetEnvironmentId !== primaryEnvironmentId && hasSavedEntry;
  return { targetEnvironmentId, useSavedBackend };
}

/**
 * Persists a `ServerSettingsPatch` to the specified computer (or the primary /
 * active backend when omitted). Refuses writes while a computer is offline or
 * waiting for a fresh config snapshot after reconnecting.
 */
export async function updateComputerServerSettingsAndPersist(
  environmentId: EnvironmentId | null | undefined,
  patch: ServerSettingsPatch,
  options?: ComputerServerSettingsWriteOptions,
): Promise<void> {
  const { targetEnvironmentId, useSavedBackend } = resolveImperativeTarget(environmentId);

  if (!useSavedBackend) {
    if (getServerConfig() === null) {
      throw new Error("Computer settings are not ready yet.");
    }
    await updateSettingsAndPersist(patch, options);
    return;
  }

  if (targetEnvironmentId === null) {
    throw new Error("No computer is selected.");
  }

  const runtime = useSavedEnvironmentRuntimeStore.getState().byId[targetEnvironmentId];
  if (
    !runtime ||
    runtime.connectionState !== "connected" ||
    runtime.serverConfig === null ||
    runtime.serverConfigStale
  ) {
    throw new Error("Computer settings are not ready yet.");
  }

  const api = readEnvironmentApi(targetEnvironmentId);
  if (!api) {
    throw new Error("This computer is not connected.");
  }

  const startStreamVersion = runtime.serverConfigStreamVersion ?? 0;
  const writeSeq = nextSavedWriteSeq(targetEnvironmentId);
  const preOptimisticSettings = runtime.serverConfig.settings;
  const optimistic = options?.optimistic !== false;

  if (optimistic) {
    const optimisticSettings = applyServerSettingsPatch(preOptimisticSettings, patch);
    useSavedEnvironmentRuntimeStore.getState().patch(targetEnvironmentId, {
      serverConfig: {
        ...runtime.serverConfig,
        settings: optimisticSettings,
      },
    });
  }

  try {
    const updated = await api.settings.update(patch);
    const latest = useSavedEnvironmentRuntimeStore.getState().byId[targetEnvironmentId];
    // Only apply the RPC reply if neither a newer config stream event nor a
    // newer local write has landed since this request started.
    if (
      latest &&
      latest.serverConfig !== null &&
      !latest.serverConfigStale &&
      (latest.serverConfigStreamVersion ?? 0) === startStreamVersion &&
      latestSavedWriteSeq(targetEnvironmentId) === writeSeq
    ) {
      useSavedEnvironmentRuntimeStore.getState().patch(targetEnvironmentId, {
        serverConfig: {
          ...latest.serverConfig,
          settings: updated,
        },
      });
    }
  } catch (error) {
    const latest = useSavedEnvironmentRuntimeStore.getState().byId[targetEnvironmentId];
    if (
      optimistic &&
      latest &&
      latest.serverConfig !== null &&
      !latest.serverConfigStale &&
      (latest.serverConfigStreamVersion ?? 0) === startStreamVersion &&
      latestSavedWriteSeq(targetEnvironmentId) === writeSeq
    ) {
      const connection = readEnvironmentConnection(targetEnvironmentId);
      let recoveredFromServer = false;
      if (connection) {
        try {
          const freshConfig = await connection.client.server.getConfig();
          const afterFetch = useSavedEnvironmentRuntimeStore.getState().byId[targetEnvironmentId];
          if (
            afterFetch &&
            !afterFetch.serverConfigStale &&
            (afterFetch.serverConfigStreamVersion ?? 0) === startStreamVersion &&
            latestSavedWriteSeq(targetEnvironmentId) === writeSeq
          ) {
            useSavedEnvironmentRuntimeStore.getState().patch(targetEnvironmentId, {
              descriptor: freshConfig.environment,
              serverConfig: freshConfig,
            });
          }
          recoveredFromServer = true;
        } catch {
          // Fall back to pre-optimistic settings below if still current.
        }
      }
      if (!recoveredFromServer) {
        const afterFailure = useSavedEnvironmentRuntimeStore.getState().byId[targetEnvironmentId];
        if (
          afterFailure &&
          afterFailure.serverConfig !== null &&
          !afterFailure.serverConfigStale &&
          (afterFailure.serverConfigStreamVersion ?? 0) === startStreamVersion &&
          latestSavedWriteSeq(targetEnvironmentId) === writeSeq
        ) {
          useSavedEnvironmentRuntimeStore.getState().patch(targetEnvironmentId, {
            serverConfig: {
              ...afterFailure.serverConfig,
              settings: preOptimisticSettings,
            },
          });
        }
      }
    }
    throw error;
  }
}

/** Fire-and-forget wrapper around `updateComputerServerSettingsAndPersist`. */
export function updateComputerServerSettings(
  environmentId: EnvironmentId | null | undefined,
  patch: ServerSettingsPatch,
  options?: ComputerServerSettingsWriteOptions,
): void {
  void updateComputerServerSettingsAndPersist(environmentId, patch, options).catch(() => undefined);
}

export interface ComputerServerSettingsState {
  readonly environmentId: EnvironmentId | null;
  readonly isPrimaryBackend: boolean;
  /** True only when the target computer is this local desktop app's own server. */
  readonly isLocalDesktopComputer: boolean;
  readonly descriptor: ExecutionEnvironmentDescriptor | null;
  readonly settings: ServerSettings;
  /**
   * Selected computer's server settings combined with this device's client
   * settings (such as `providerModelPreferences` for model pickers).
   */
  readonly unifiedSettings: UnifiedSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly connectionState: SavedEnvironmentConnectionState;
  readonly isConnected: boolean;
  readonly isConfigStale: boolean;
  readonly isConfigReady: boolean;
  readonly updateSettings: (
    patch: ServerSettingsPatch,
    options?: ComputerServerSettingsWriteOptions,
  ) => void;
  readonly updateSettingsAndPersist: (
    patch: ServerSettingsPatch,
    options?: ComputerServerSettingsWriteOptions,
  ) => Promise<void>;
}

/**
 * Reactive server settings, providers, descriptor, and write helpers scoped to
 * `environmentId` (defaulting to the primary computer, or the active paired
 * computer on hosted phone sessions).
 */
export function useComputerServerSettings(
  environmentId?: EnvironmentId | null,
): ComputerServerSettingsState {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryDescriptor = usePrimaryEnvironmentDescriptor();
  const appServerConfig = useServerConfig();
  const activeEnvironmentId = useStore((state) => state.activeEnvironmentId);
  const deviceUnifiedSettings = useSettings();

  const targetEnvironmentId =
    environmentId ??
    primaryEnvironmentId ??
    activeEnvironmentId ??
    appServerConfig?.environment.environmentId ??
    null;

  const savedRuntime = useSavedEnvironmentRuntimeStore((state) =>
    targetEnvironmentId ? state.byId[targetEnvironmentId] : undefined,
  );
  const savedRecord = useSavedEnvironmentRegistryStore((state) =>
    targetEnvironmentId ? state.byId[targetEnvironmentId] : undefined,
  );
  const environmentApiAvailable = useEnvironmentApiAvailable(targetEnvironmentId);

  const hasSavedEntry = savedRuntime !== undefined || savedRecord !== undefined;
  const useSavedBackend =
    targetEnvironmentId !== null && targetEnvironmentId !== primaryEnvironmentId && hasSavedEntry;

  const descriptor: ExecutionEnvironmentDescriptor | null = useSavedBackend
    ? (savedRuntime?.descriptor ?? savedRuntime?.serverConfig?.environment ?? null)
    : (primaryDescriptor ?? appServerConfig?.environment ?? null);

  const settings: ServerSettings = useSavedBackend
    ? (savedRuntime?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS)
    : (appServerConfig?.settings ?? DEFAULT_SERVER_SETTINGS);

  const providers: ReadonlyArray<ServerProvider> = useSavedBackend
    ? (savedRuntime?.serverConfig?.providers ?? EMPTY_PROVIDERS)
    : (appServerConfig?.providers ?? EMPTY_PROVIDERS);

  const connectionState: SavedEnvironmentConnectionState = useSavedBackend
    ? (savedRuntime?.connectionState ?? "disconnected")
    : appServerConfig !== null
      ? "connected"
      : "connecting";

  const isConnected = useSavedBackend
    ? savedRuntime?.connectionState === "connected" && environmentApiAvailable
    : appServerConfig !== null;

  const isConfigStale = useSavedBackend && savedRuntime?.serverConfigStale === true;

  const isConfigReady = useSavedBackend
    ? isConnected && savedRuntime?.serverConfig !== null && !isConfigStale
    : appServerConfig !== null;

  const isLocalDesktopComputer = !useSavedBackend && isProviderComputerThisOne(targetEnvironmentId);

  const unifiedSettings = useMemo<UnifiedSettings>(
    () => ({
      ...deviceUnifiedSettings,
      ...settings,
    }),
    [deviceUnifiedSettings, settings],
  );

  const updateSettings = useCallback(
    (patch: ServerSettingsPatch, options?: ComputerServerSettingsWriteOptions) => {
      updateComputerServerSettings(targetEnvironmentId, patch, options);
    },
    [targetEnvironmentId],
  );

  const updateSettingsAndPersistCallback = useCallback(
    (patch: ServerSettingsPatch, options?: ComputerServerSettingsWriteOptions) =>
      updateComputerServerSettingsAndPersist(targetEnvironmentId, patch, options),
    [targetEnvironmentId],
  );

  return {
    environmentId: targetEnvironmentId,
    isPrimaryBackend: !useSavedBackend,
    isLocalDesktopComputer,
    descriptor,
    settings,
    unifiedSettings,
    providers,
    connectionState,
    isConnected,
    isConfigStale,
    isConfigReady,
    updateSettings,
    updateSettingsAndPersist: updateSettingsAndPersistCallback,
  };
}
