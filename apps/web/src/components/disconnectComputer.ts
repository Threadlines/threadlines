/**
 * Disconnect and Connect for a linked computer, the same wherever they are
 * offered: its line in the sidebar, the sidebar's view options, the Fleet
 * list and map, and its own page.
 *
 * @module disconnectComputer
 */
import type { EnvironmentId } from "@threadlines/contracts";

import {
  disconnectSavedEnvironmentByUser,
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../environments/runtime";
import { readLocalApi } from "../localApi";
import { selectRunningSidebarThreadsAcrossEnvironments, useStore } from "../store";
import { reconnectComputer } from "./computerConnectionNotices";
import { savedComputerNeedsNewCode } from "./fleet/savedComputerConnection";
import { openConnectComputerDialog } from "./settings/connections/JoinComputerDialog";
import { failureNotice, stackedThreadToast, toastManager } from "./ui/toast";

function readSavedComputer(environmentId: EnvironmentId) {
  const record = useSavedEnvironmentRegistryStore.getState().byId[environmentId];
  if (!record) return null;
  const runtime = useSavedEnvironmentRuntimeStore.getState().byId[environmentId];
  return {
    record,
    runtime,
    label: record.label.trim() || runtime?.descriptor?.label || "that computer",
  };
}

/** What Disconnect asks first when it would stop work, or null when it can go ahead. */
export function describeSshDisconnectWarning(input: {
  readonly label: string;
  /** Working now, or when this app last heard from it. */
  readonly workingThreads: number;
  readonly connected: boolean;
}): string | null {
  const { label, workingThreads, connected } = input;
  if (workingThreads === 0) return null;
  const work = !connected
    ? "any threads still working"
    : workingThreads === 1
      ? "the thread working"
      : `the ${workingThreads} threads working`;
  return [
    `Disconnect from ${label}?`,
    `Over SSH, this also stops Threadlines and ${work} there.`,
  ].join("\n");
}

/** The line under "Disconnected from ...", or undefined when nothing there was working. */
export function describeWorkLeftRunning(workingThreads: number): string | undefined {
  if (workingThreads === 0) return undefined;
  return workingThreads === 1
    ? "1 thread keeps working there."
    : `${workingThreads} threads keep working there.`;
}

/**
 * Disconnects a computer: its threads leave this app and it stays disconnected
 * until it is connected again. A notice says what keeps going there and offers
 * Reconnect. Over SSH it also stops the Threadlines this app started there, so
 * it asks first while threads are working.
 */
export async function disconnectComputer(environmentId: EnvironmentId): Promise<void> {
  const before = readSavedComputer(environmentId);
  if (before === null) return;
  const { label } = before;
  const overSsh = before.record.desktopSsh !== undefined;
  const wasConnected = before.runtime?.connectionState === "connected";
  // Counted now: disconnecting takes its threads out of the app.
  const workingThreads = selectRunningSidebarThreadsAcrossEnvironments(useStore.getState()).filter(
    (thread) => thread.environmentId === environmentId,
  ).length;
  if (overSsh) {
    const warning = describeSshDisconnectWarning({
      label,
      workingThreads,
      connected: wasConnected,
    });
    if (warning !== null && !(await readLocalApi()?.dialogs.confirm(warning))) return;
  }

  const disconnected = disconnectSavedEnvironmentByUser(environmentId);
  // What a computer out of reach was last doing says nothing about now.
  const description =
    overSsh || !wasConnected ? undefined : describeWorkLeftRunning(workingThreads);
  const noticeId = toastManager.add(
    stackedThreadToast({
      type: "success",
      title: `Disconnected from ${label}`,
      ...(description === undefined ? {} : { description }),
      actionProps: {
        children: "Reconnect",
        onClick: () => {
          stopWatching();
          connectComputer(environmentId, { noticeId });
        },
      },
      actionVariant: "outline",
    }),
  );
  // Connected again some other way, so there is nothing left to offer.
  const stopWatching = useSavedEnvironmentRegistryStore.subscribe(({ byId }) => {
    if (byId[environmentId]?.disconnectedByUser !== true) toastManager.close(noticeId);
  });
  toastManager.update(noticeId, { onClose: stopWatching });

  try {
    await disconnected;
  } catch (error) {
    // This app has let go of it either way. A host that was already out of
    // reach had nothing to stop.
    if (wasConnected) {
      toastManager.add(failureNotice({ title: `Couldn't stop Threadlines on ${label}`, error }));
    }
  }
}

/**
 * Connects a computer again and says how it went. One that no longer takes
 * this app's sign-in opens the box for a new code instead. `noticeId` is the
 * notice that offered it, which then carries the progress.
 */
export function connectComputer(
  environmentId: EnvironmentId,
  options?: { readonly noticeId?: string },
): void {
  const computer = readSavedComputer(environmentId);
  if (computer === null) return;
  if (savedComputerNeedsNewCode(computer.record, computer.runtime)) {
    if (options?.noticeId) toastManager.close(options.noticeId);
    openConnectComputerDialog();
    return;
  }
  const { label } = computer;
  const noticeId =
    options?.noticeId ??
    toastManager.add({ type: "loading", title: `Reconnecting to ${label}...` });
  void reconnectComputer(environmentId, label, { noticeId });
}
