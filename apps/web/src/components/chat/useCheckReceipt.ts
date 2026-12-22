import type { CheckReceipt, EnvironmentId, ThreadId } from "@threadlines/contracts";
import { useEffect, useState } from "react";

import { subscribePrimaryEnvironmentDescriptor } from "../../environments/primary";
import {
  readEnvironmentConnection,
  readEnvironmentDescriptor,
  subscribeEnvironmentConnections,
  useSavedEnvironmentRuntimeStore,
} from "../../environments/runtime";

/** Files can change outside Threadlines, so coming back to the window looks again, this often. */
const REFRESH_AT_MOST_EVERY_MS = 5_000;

/**
 * What is true now about a thread's last finished checks. Null until its
 * computer says, and for good where it is too old to.
 */
export function useCheckReceipt(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): CheckReceipt | null {
  const [receipt, setReceipt] = useState<CheckReceipt | null>(null);
  useEffect(() => {
    if (threadId === null) return;
    let connection: ReturnType<typeof readEnvironmentConnection> = null;
    let stop: (() => void) | undefined;
    // A saved computer can finish connecting after its thread is on screen.
    const sync = () => {
      const next = readEnvironmentDescriptor(environmentId)?.capabilities.checkReceipts
        ? readEnvironmentConnection(environmentId)
        : null;
      if (next === connection) return;
      stop?.();
      connection = next;
      stop = next?.client.checkReceipts.subscribe({ threadId }, setReceipt);
    };
    const stopConnections = subscribeEnvironmentConnections(sync);
    const stopPrimary = subscribePrimaryEnvironmentDescriptor(sync);
    const stopSaved = useSavedEnvironmentRuntimeStore.subscribe(sync);
    sync();

    let refreshedAtMs = Date.now();
    const refresh = () => {
      const nowMs = Date.now();
      if (document.hidden || nowMs - refreshedAtMs < REFRESH_AT_MOST_EVERY_MS) return;
      refreshedAtMs = nowMs;
      connection?.client.checkReceipts.refresh({ threadId }).catch(() => undefined);
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
      stopConnections();
      stopPrimary();
      stopSaved();
      stop?.();
      setReceipt(null);
    };
  }, [environmentId, threadId]);
  return receipt?.threadId === threadId ? receipt : null;
}
