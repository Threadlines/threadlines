/**
 * Each computer's latest stall, as its server reports it once it answers
 * again (`subscribeServerStalls`): a freeze, or a sleep. Kept per computer
 * while the app runs, timed on this app's clock, never stored. The notice
 * (ComputerStallNotices) and Fleet's note beside the computer read it here.
 */
import { type ReceivedComputerStall, receiveComputerStall } from "@threadlines/client-runtime";
import type { EnvironmentId, ServerStall } from "@threadlines/contracts";
import { create } from "zustand";

import { startComputerStreams, withoutForgotten } from "../computerStreams";
import { readPrimaryEnvironmentDescriptor } from "../primary";
import { readLocalEnvironmentId, useSavedEnvironmentRegistryStore } from "../runtime";

interface ComputerStallsState {
  readonly byEnvironmentId: Readonly<Partial<Record<EnvironmentId, ReceivedComputerStall>>>;
}

export const useComputerStallsStore = create<ComputerStallsState>(() => ({
  byEnvironmentId: {},
}));

/** Records a report. A resubscribe repeats the latest one, which keeps its first timing. */
export function receiveServerStall(
  environmentId: EnvironmentId,
  stall: ServerStall,
  receivedAtMs = Date.now(),
): void {
  const { byEnvironmentId } = useComputerStallsStore.getState();
  if (byEnvironmentId[environmentId]?.stall.id === stall.id) return;
  useComputerStallsStore.setState({
    byEnvironmentId: {
      ...byEnvironmentId,
      [environmentId]: receiveComputerStall(stall, receivedAtMs),
    },
  });
}

/** A computer as a stall notice names it, and whether it is the one the app runs on. */
export function readStallComputer(environmentId: EnvironmentId): {
  readonly name: string;
  readonly thisComputer: boolean;
} {
  const primary = readPrimaryEnvironmentDescriptor();
  const name =
    useSavedEnvironmentRegistryStore.getState().byId[environmentId]?.label ??
    (primary?.environmentId === environmentId ? primary.label : null) ??
    "A computer";
  return { name, thisComputer: readLocalEnvironmentId() === environmentId };
}

/**
 * Keeps a `subscribeServerStalls` stream open to every connected computer
 * whose server reports stalls, for as long as it stays connected. The
 * transport resubscribes after a reconnect, and the server answers with its
 * latest stall: the one that dropped the connection. Started once, with the
 * environment connections.
 */
export function startComputerStallsSync(): () => void {
  return startComputerStreams({
    capability: "stallReports",
    open: (environmentId, client) =>
      client.server.subscribeStalls((stall) => receiveServerStall(environmentId, stall)),
    keepOnly: (known) => {
      const { byEnvironmentId } = useComputerStallsStore.getState();
      const kept = withoutForgotten(byEnvironmentId, known);
      if (kept !== byEnvironmentId) useComputerStallsStore.setState({ byEnvironmentId: kept });
    },
  });
}
