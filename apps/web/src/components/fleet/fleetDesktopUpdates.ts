import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query";
import { hasPendingIdleUpdate } from "@threadlines/contracts";
import { pendingRestart, rememberRestart } from "./fleetRestart";
import type { EnvironmentId, FleetUpdateRequest } from "@threadlines/contracts";
import {
  type ProviderUpdateCandidate,
  formatProviderList,
} from "../ProviderUpdateLaunchNotification.logic";
import { isUncertainDispatchFailure } from "../../rpc/transportError";
import { readEnvironmentApi } from "../../environmentApi";
import { fleetDesktopQueryKey } from "../desktop/waitingRestart";
import { failureNotice, toastManager } from "../ui/toast";
import { readReadyFleetConfig, updateFleetAgent } from "./fleetSoftware";

type Command = FleetUpdateRequest["command"];

export async function sendDesktopCommand(
  environmentId: EnvironmentId,
  command: Command,
  options?: {
    readonly keepThreads?: string[];
    readonly force?: boolean;
    readonly expectContinueAfterRestart?: boolean;
  },
) {
  const run = readEnvironmentApi(environmentId)?.fleetUpdate;
  const config = readReadyFleetConfig(environmentId);
  const idleCommand = command.action === "schedule" || command.action === "cancelIdle";
  const supported = idleCommand
    ? config?.fleetIdleUpdates
    : config?.fleetUpdateProtocol === 1 ||
      (command.action === "status" && config?.fleetIdleUpdates);
  if (!supported || !run) {
    throw new Error("Reconnect to this computer and review its updates again.");
  }
  const result = await run({
    environmentId,
    command,
    ...(options?.keepThreads?.length ? { keepThreads: options.keepThreads } : {}),
    ...(options?.force ? { force: true } : {}),
    ...(options?.expectContinueAfterRestart ? { expectContinueAfterRestart: true } : {}),
  });
  if (command.action !== "status" && !result)
    throw new Error("The desktop updater isn't available.");
  return result;
}

export function desktopQuery(id: EnvironmentId, enabled = true) {
  return queryOptions({
    queryKey: fleetDesktopQueryKey(id),
    queryFn: () => sendDesktopCommand(id, { action: "status" }),
    enabled,
    retry: false,
    gcTime: 0,
    networkMode: "always",
    refetchInterval: ({ state }) => {
      const stage = state.data?.desktop?.stage;
      if (hasPendingIdleUpdate(state.data?.idleUpdate)) return 5000;
      if (state.data?.desktop?.checking) return 1500;
      if (stage === "downloading" || stage === "checking" || stage === "restarting") return 1500;
      return stage === "downloaded" ? 5000 : 30000;
    },
  });
}

export function useDesktopCommand(id: EnvironmentId, label: string) {
  const client = useQueryClient();
  const queryKey = desktopQuery(id).queryKey;
  return useMutation({
    mutationKey: ["fleet-desktop-command", id],
    retry: false,
    networkMode: "always",
    mutationFn: async ({
      command,
      keepThreads,
      force,
      expectContinueAfterRestart,
      agents = [],
    }: {
      command: Command;
      keepThreads?: string[];
      force?: boolean;
      expectContinueAfterRestart?: boolean;
      agents?: ProviderUpdateCandidate[];
    }) => {
      const result = await sendDesktopCommand(id, command, {
        ...(keepThreads ? { keepThreads } : {}),
        ...(force ? { force } : {}),
        ...(expectContinueAfterRestart ? { expectContinueAfterRestart } : {}),
      });
      await client.cancelQueries({ queryKey });
      client.setQueryData(queryKey, (previous) => {
        if (
          (command.action === "schedule" || command.action === "cancelIdle") &&
          previous &&
          result
        ) {
          const next = { ...previous };
          if (result.idleUpdate) next.idleUpdate = result.idleUpdate;
          else delete next.idleUpdate;
          return next;
        }
        return command.action === "access" && previous && result?.grants
          ? {
              ...previous,
              grants: result.grants,
              ...(result.forceGrants !== undefined ? { forceGrants: result.forceGrants } : {}),
            }
          : result;
      });
      if (command.action !== "download" || agents.length === 0) return;
      // Only proceed after this host confirms this download. Never resume a
      // combined run on reconnect, or restart automatically after an agent.
      const deadline = Date.now() + 15 * 60_000;
      let status = result;
      while (status?.desktop?.stage === "downloading" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        status = await client.fetchQuery(desktopQuery(id));
      }
      if (status?.desktop?.stage !== "downloaded" || status.desktop.version !== command.version) {
        throw new Error("Couldn't confirm the download. No agent updates started.");
      }
      for (const agent of agents) {
        const updated = await updateFleetAgent(id, agent);
        if (updated?.updateState?.status !== "succeeded") {
          throw new Error(
            `Check ${formatProviderList([agent])} before restarting. ${updated?.updateState?.message ?? "Couldn't confirm the update."}`,
          );
        }
      }
    },
    onError: (error, { command }) => {
      if (command.action === "restart") {
        if (isUncertainDispatchFailure(error)) return;
        if (pendingRestart(id)?.requestId === command.requestId) rememberRestart(id, null);
      }
      toastManager.add(
        failureNotice({
          title:
            command.action === "access"
              ? "Couldn't change update access"
              : command.action === "cancelIdle"
                ? `Couldn't confirm cancellation on ${label}. Check the request.`
                : command.action === "schedule"
                  ? `Couldn't confirm the request on ${label}. Check Fleet before trying again.`
                  : `Couldn't update ${label}`,
          error,
        }),
      );
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey });
    },
  });
}
