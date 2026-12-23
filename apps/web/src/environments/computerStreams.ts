/**
 * One stream to every connected computer whose server offers it. A stream
 * stays open for as long as its computer stays connected. The transport
 * resubscribes after a reconnect.
 */
import type { EnvironmentId, ExecutionEnvironmentCapabilities } from "@threadlines/contracts";

import type { WsRpcClient } from "../rpc/wsRpcClient";
import { knownComputerIds, readConnectedComputerCapability } from "./computerCapabilities";
import { subscribePrimaryEnvironmentDescriptor } from "./primary";
import {
  readEnvironmentConnection,
  subscribeEnvironmentConnections,
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "./runtime";

export function startComputerStreams({
  capability,
  open,
  keepOnly,
}: {
  readonly capability: keyof ExecutionEnvironmentCapabilities;
  /** Subscribes to one computer and returns how to stop. */
  readonly open: (environmentId: EnvironmentId, client: WsRpcClient) => () => void;
  /** Called with the computers this app still knows, to forget the others. */
  readonly keepOnly: (known: ReadonlyArray<EnvironmentId>) => void;
}): () => void {
  const streams = new Map<EnvironmentId, () => void>();

  const reconcile = () => {
    const known = knownComputerIds();
    const wanted = new Set(
      known.filter(
        (environmentId) =>
          readConnectedComputerCapability(environmentId, capability) &&
          readEnvironmentConnection(environmentId) !== null,
      ),
    );
    for (const [environmentId, stop] of streams) {
      if (wanted.has(environmentId)) continue;
      stop();
      streams.delete(environmentId);
    }
    for (const environmentId of wanted) {
      if (streams.has(environmentId)) continue;
      const connection = readEnvironmentConnection(environmentId);
      if (connection === null) continue;
      streams.set(environmentId, open(environmentId, connection.client));
    }
    keepOnly(known);
  };

  reconcile();
  const unsubscribers = [
    subscribeEnvironmentConnections(reconcile),
    subscribePrimaryEnvironmentDescriptor(reconcile),
    useSavedEnvironmentRuntimeStore.subscribe(reconcile),
    useSavedEnvironmentRegistryStore.subscribe(reconcile),
  ];
  return () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
    for (const stop of streams.values()) stop();
    streams.clear();
  };
}

/** `byId` without the computers this app no longer knows. The same object when none left. */
export function withoutForgotten<Value>(
  byId: Readonly<Partial<Record<EnvironmentId, Value>>>,
  known: ReadonlyArray<EnvironmentId>,
): Readonly<Partial<Record<EnvironmentId, Value>>> {
  const forgotten = (Object.keys(byId) as EnvironmentId[]).filter((id) => !known.includes(id));
  if (forgotten.length === 0) return byId;
  const next = { ...byId };
  for (const id of forgotten) delete next[id];
  return next;
}
