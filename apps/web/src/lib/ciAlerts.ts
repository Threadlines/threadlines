/**
 * Failed CI runs in the app: keeps a `ci.subscribeAlerts` stream open to every
 * connected computer whose server has the CI page, and says when main or a
 * release fails. What counts as new, and what goes on to other computers, is
 * ciAlerts.logic.ts. Loaded after first paint (routes/__root.tsx) and with the
 * CI page; the CI button reads only ciAlertsStore.ts.
 */
import type { CiFailure, EnvironmentId } from "@threadlines/contracts";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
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
import { getClientSettings } from "../hooks/useSettings";
import { playAlertSound } from "./alertSoundPlayer";
import { ciFailureName, ciRunPath, createCiAlerts } from "./ciAlerts.logic";
import { type CiAlertsView, useCiAlertsStore } from "./ciAlertsStore";
import { isPageAttended, onPageAttentionChange } from "./pageAttention";
import { showSystemNotification } from "./systemNotification";

/** How this module reaches the app's address, which only the router knows. */
export interface CiAlertsNavigation {
  readonly pathname: () => string;
  readonly open: (href: string) => void;
}

let navigation: CiAlertsNavigation | null = null;
const noticeIds = new Map<string, string>();

function comparablePath(path: string): string {
  try {
    return decodeURIComponent(path).toLowerCase();
  } catch {
    return path;
  }
}

function announce(failure: CiFailure): void {
  const title = `${ciFailureName(failure)} failed`;
  // A failure on main is on the default branch, which goes without saying.
  const place =
    failure.kind === "main" || failure.branch === null
      ? failure.repository
      : `${failure.repository} (${failure.branch})`;
  const detail = failure.job === null ? place : `${failure.job} in ${place}`;
  const noticeId = toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: detail,
      actionVariant: "outline",
      actionProps: {
        children: "Open run",
        onClick: () => {
          alerts.markSeen([failure.id]);
          navigation?.open(ciRunPath(failure));
        },
      },
      data: { hideCopyButton: true },
    }),
  );
  noticeIds.set(failure.id, noticeId);
  if (!isPageAttended()) {
    showSystemNotification({ title, body: detail, tag: `threadlines-ci-${failure.id}` });
  }
  // The sound of a failed turn.
  if (getClientSettings().alertSound) void playAlertSound("done");
}

const alerts = createCiAlerts({
  send: async (environmentId, input) => {
    const connection = readEnvironmentConnection(environmentId);
    if (connection === null)
      throw new Error("That computer isn't connected. Try again once it is.");
    await connection.client.ci.updateAlerts(input);
  },
  publish: (view) => useCiAlertsStore.setState(view),
  announce,
  withdraw: (failureId) => {
    const noticeId = noticeIds.get(failureId);
    if (noticeId === undefined) return;
    noticeIds.delete(failureId);
    toastManager.close(noticeId);
  },
  isWatching: (failure) =>
    navigation !== null &&
    isPageAttended() &&
    comparablePath(navigation.pathname()) === comparablePath(ciRunPath(failure)),
  now: Date.now,
});

/** Starts the streams; the returned function stops them. */
export function startCiAlerts(appNavigation: CiAlertsNavigation): () => void {
  navigation = appNavigation;
  type Connection = NonNullable<ReturnType<typeof readEnvironmentConnection>>;
  const streams = new Map<
    EnvironmentId,
    { readonly connection: Connection; readonly stop: () => void }
  >();

  const reconcile = () => {
    const known = new Set(knownComputerIds());
    const wanted = new Map<EnvironmentId, Connection>();
    for (const environmentId of known) {
      const connection = readEnvironmentConnection(environmentId);
      if (connection !== null && readConnectedComputerCapability(environmentId, "ci")) {
        wanted.set(environmentId, connection);
      }
    }
    for (const [environmentId, stream] of streams) {
      if (wanted.get(environmentId) === stream.connection) continue;
      stream.stop();
      streams.delete(environmentId);
      alerts.disconnected(environmentId);
    }
    alerts.keepOnly(known);
    for (const [environmentId, connection] of wanted) {
      if (streams.has(environmentId)) continue;
      const stop = connection.client.ci.subscribeAlerts((snapshot) =>
        alerts.receive(environmentId, snapshot),
      );
      streams.set(environmentId, { connection, stop });
    }
  };

  reconcile();
  const unsubscribers = [
    subscribeEnvironmentConnections(reconcile),
    subscribePrimaryEnvironmentDescriptor(reconcile),
    useSavedEnvironmentRuntimeStore.subscribe(reconcile),
    useSavedEnvironmentRegistryStore.subscribe(reconcile),
    // Coming back to a run that failed while it was open counts as seeing it.
    onPageAttentionChange(() => {
      if (isPageAttended()) alerts.settle();
    }),
  ];

  return () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
    for (const [environmentId, { stop }] of streams) {
      stop();
      alerts.disconnected(environmentId);
    }
    streams.clear();
  };
}

/** Every repository a computer watches, and whether its failures alert. */
export function useCiWatchedRepositories(): CiAlertsView["repositories"] {
  return useCiAlertsStore((state) => state.repositories);
}

/** Turns a repository's alerts on or off everywhere; rejects when no computer took it. */
export function setCiAlertsEnabled(input: {
  readonly host: string;
  readonly repository: string;
  readonly enabled: boolean;
}): Promise<void> {
  return alerts.setEnabled(input);
}

/** The user has looked at these failures, on every computer. */
export function markCiFailuresSeen(ids: ReadonlyArray<string>): void {
  alerts.markSeen(ids);
}

/** What is still broken, newest first. */
export function useCiFailures(): ReadonlyArray<CiFailure> {
  return useCiAlertsStore((state) => state.failures);
}
