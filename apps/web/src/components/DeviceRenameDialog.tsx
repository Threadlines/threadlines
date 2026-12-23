/**
 * Renaming a computer, or a phone, tablet or browser using this one.
 *
 * A computer's name lives on that computer (its `computerName` setting), so
 * every device and linked computer sees the same one; it is saved through
 * this app's connection to it. A device's name lives on the computer it uses
 * (its sign-in there), saved through this computer's own server. Either way
 * an empty name goes back to the default: the name the computer's system
 * gives it, or what the device called itself.
 *
 * Every entry point asks through openComputerRenameDialog or
 * openDeviceRenameDialog; the host mounted once at the root shows it. Its body
 * is a chunk of its own (DeviceRenameDialogContent.tsx).
 */
import type {
  AuthSessionId,
  EnvironmentId,
  ExecutionEnvironmentPlatformOs,
  ServerConfig,
} from "@threadlines/contracts";
import { Suspense } from "react";
import { create } from "zustand";

import { isEnvironmentApiAvailable, useEnvironmentApiAvailable } from "../environmentApi";
import { useSavedEnvironmentRuntimeStore } from "../environments/runtime";
import { lazyWithPreload } from "../lib/lazyWithPreload";
import { getServerConfig, useServerConfig } from "../rpc/serverState";
import {
  getWsConnectionStatus,
  getWsConnectionUiState,
  useWsConnectionStatus,
} from "../rpc/wsConnectionState";
import { Dialog } from "./ui/dialog";

const DeviceRenameDialogContent = lazyWithPreload(() =>
  import("./DeviceRenameDialogContent").then((module) => module.DeviceRenameDialogContent),
);

/** Fetches the dialog's body ahead of its first open. */
export const preloadDeviceRenameDialog = DeviceRenameDialogContent.preload;

/** A computer that can be renamed from here right now, as the dialog needs it. */
export interface ComputerNaming {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** The name its system gives it, which an empty name goes back to. */
  readonly systemLabel: string;
  readonly os: ExecutionEnvironmentPlatformOs;
}

export type DeviceRenameRequest =
  | ({ readonly id: number; readonly kind: "computer" } & ComputerNaming)
  | {
      readonly id: number;
      readonly kind: "device";
      readonly sessionId: AuthSessionId;
      /** How the list shows it, which can add when it paired. */
      readonly shownAs: string;
      /** Its name now. */
      readonly label: string;
      /** What it called itself, which an empty name goes back to. */
      readonly deviceLabel: string;
    };

type DeviceRenameAsk =
  | ({ readonly kind: "computer" } & ComputerNaming)
  | Omit<Extract<DeviceRenameRequest, { kind: "device" }>, "id">;

const useDeviceRenameDialogStore = create<{ request: DeviceRenameRequest | null }>(() => ({
  request: null,
}));

/** Never reused, so a save that lands late can't close a later ask. */
let lastRequestId = 0;

function open(ask: DeviceRenameAsk): void {
  lastRequestId += 1;
  useDeviceRenameDialogStore.setState({
    request: { ...ask, id: lastRequestId } as DeviceRenameRequest,
  });
}

/** Opens the rename dialog for a computer, as useComputerNaming describes it. */
export function openComputerRenameDialog(computer: ComputerNaming): void {
  open({ kind: "computer", ...computer });
}

/** Opens the rename dialog for a device using this computer. */
export function openDeviceRenameDialog(device: {
  readonly sessionId: AuthSessionId;
  readonly shownAs: string;
  readonly label: string;
  readonly deviceLabel: string;
}): void {
  open({ kind: "device", ...device });
}

/** Closes the dialog; with `requestId`, only if it still shows that ask. */
export function closeDeviceRenameDialog(requestId?: number): void {
  const { request } = useDeviceRenameDialogStore.getState();
  if (requestId !== undefined && request?.id !== requestId) return;
  useDeviceRenameDialogStore.setState({ request: null });
}

/**
 * The computer as its Rename needs it, or null when it can't be renamed from
 * here now: not connected, or a server too old to take a name.
 */
export function useComputerNaming(environmentId: EnvironmentId | null): ComputerNaming | null {
  const primaryConfig = useServerConfig();
  const primaryLink = useWsConnectionStatus();
  const saved = useSavedEnvironmentRuntimeStore((state) =>
    environmentId === null ? undefined : state.byId[environmentId],
  );
  const reachable = useEnvironmentApiAvailable(environmentId);
  if (environmentId === null) return null;
  const primary = primaryConfig?.environment.environmentId === environmentId;
  return computerNamingOf(
    primary ? primaryConfig : (saved?.serverConfig ?? null),
    reachable &&
      (primary
        ? getWsConnectionUiState(primaryLink) === "connected"
        : saved?.connectionState === "connected"),
  );
}

/** useComputerNaming, read once: for a menu, as the computer is when it opens. */
export function readComputerNaming(environmentId: EnvironmentId): ComputerNaming | null {
  const primaryConfig = getServerConfig();
  const primary = primaryConfig?.environment.environmentId === environmentId;
  const saved = useSavedEnvironmentRuntimeStore.getState().byId[environmentId];
  return computerNamingOf(
    primary ? primaryConfig : (saved?.serverConfig ?? null),
    isEnvironmentApiAvailable(environmentId) &&
      (primary
        ? getWsConnectionUiState(getWsConnectionStatus()) === "connected"
        : saved?.connectionState === "connected"),
  );
}

/** Whether this computer's phones, tablets and browsers can be renamed from here. */
export function readDeviceNamesAvailable(): boolean {
  return getServerConfig()?.environment.capabilities.deviceNames === true;
}

/** `connected`: this app reaches the computer now, so the new name can be saved there. */
function computerNamingOf(config: ServerConfig | null, connected: boolean): ComputerNaming | null {
  if (config === null || !connected || config.environment.capabilities.deviceNames !== true) {
    return null;
  }
  const { environment } = config;
  return {
    environmentId: environment.environmentId,
    label: environment.label,
    systemLabel: environment.systemLabel ?? environment.label,
    os: environment.platform.os,
  };
}

/** Mounted once at the root; shows whatever the open functions ask. */
export function DeviceRenameDialogHost() {
  const request = useDeviceRenameDialogStore((state) => state.request);
  return (
    <Dialog
      open={request !== null}
      onOpenChange={(next) => {
        if (!next) closeDeviceRenameDialog();
      }}
    >
      {request ? (
        <Suspense fallback={null}>
          <DeviceRenameDialogContent.Component key={request.id} request={request} />
        </Suspense>
      ) : null}
    </Dialog>
  );
}
