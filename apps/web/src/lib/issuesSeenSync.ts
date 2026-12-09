/**
 * Keeps an `issues.subscribeSeen` stream open to every connected computer
 * whose server supports `issuesSeenSync`. Syncs workspace unread watermarks
 * across desktop, phone, and browsers, and immediately evicts cached issues
 * and open tabs when another device switches or clears source-control or Jira
 * credentials (`authEpoch` bump).
 */
import type { QueryClient } from "@tanstack/react-query";
import type { EnvironmentId } from "@threadlines/contracts";

import {
  knownComputerIds,
  readConnectedComputerCapability,
} from "../environments/computerCapabilities";
import { subscribePrimaryEnvironmentDescriptor } from "../environments/primary";
import {
  readEnvironmentConnection,
  subscribeEnvironmentConnections,
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../environments/runtime";
import { applySyncedIssueSnapshot } from "./issuesReactQuery";
import { useIssuesUnreadStore } from "./issuesUnreadStore";

export function startIssuesSeenSync(queryClient: QueryClient): () => void {
  const streams = new Map<EnvironmentId, () => void>();

  const reconcile = () => {
    const known = knownComputerIds();
    const wanted = new Set(
      known.filter(
        (environmentId) =>
          readConnectedComputerCapability(environmentId, "issuesSeenSync") &&
          readEnvironmentConnection(environmentId) !== null,
      ),
    );
    for (const [environmentId, stop] of streams) {
      if (wanted.has(environmentId)) continue;
      stop();
      streams.delete(environmentId);
      useIssuesUnreadStore.getState().detachServerSync(environmentId);
    }
    for (const environmentId of wanted) {
      if (streams.has(environmentId)) continue;
      const connection = readEnvironmentConnection(environmentId);
      if (connection === null) continue;
      streams.set(
        environmentId,
        connection.client.issues.subscribeSeen((snapshot) => {
          const { legacyUpsertsToMigrate } = applySyncedIssueSnapshot(
            queryClient,
            environmentId,
            snapshot,
          );

          if (legacyUpsertsToMigrate.length > 0) {
            void connection.client.issues
              .updateSeen({
                authEpoch: snapshot.authEpoch,
                upserts: [...legacyUpsertsToMigrate],
              })
              .then((confirmed) => {
                applySyncedIssueSnapshot(queryClient, environmentId, confirmed);
              })
              .catch(() => undefined);
          }
        }),
      );
    }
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
