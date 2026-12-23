import {
  type EnvironmentId,
  StorageError,
  type StorageDrive,
  type StorageItem,
  type StorageReport,
  type StorageRunInput,
  type StorageSnapshot,
} from "@threadlines/contracts";
import { randomUUIDv4Sync } from "@threadlines/shared/uuid";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import * as Schema from "effect/Schema";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import {
  readEnvironmentConnection,
  subscribeEnvironmentConnections,
} from "../../../environments/runtime";
import { useComputerServerSettings } from "../../../hooks/useComputerServerSettings";
import { describeUnknownError, isUncertainDispatchFailure } from "../../../rpc/transportError";
import type { WsRpcClient } from "../../../rpc/wsRpcClient";
import { failureNotice, toastManager } from "../../ui/toast";
import {
  isStorageJobRunning,
  mainDrive,
  storageProgressKey,
  summarizeStorageJob,
} from "./storage.logic";
import { readSavedStorage, useStorageStore } from "./storageStore";

export type StorageClient = WsRpcClient["storage"];

const clientOverridesForTests = new Map<EnvironmentId, StorageClient>();

/** Browser tests stand in for a computer's server: its storage calls go to `client`. */
export function __setStorageClientForTests(
  environmentId: EnvironmentId,
  client: StorageClient | null,
): void {
  if (client === null) clientOverridesForTests.delete(environmentId);
  else clientOverridesForTests.set(environmentId, client);
}

export const readStorageClient = (environmentId: EnvironmentId): StorageClient | null =>
  clientOverridesForTests.get(environmentId) ??
  readEnvironmentConnection(environmentId)?.client.storage ??
  null;

/** How this app reaches a computer's storage right now. */
function useStorageReach(environmentId: EnvironmentId) {
  const server = useComputerServerSettings(environmentId);
  const client = useSyncExternalStore(
    subscribeEnvironmentConnections,
    () => readStorageClient(environmentId),
    () => null,
  );
  const connected = server.isConnected && client !== null && server.descriptor !== null;
  const supported = server.descriptor?.capabilities.storageReport === true;
  return {
    client: connected && supported ? client : null,
    /** `old`: connected, and its Threadlines is from before this page. */
    reach: connected
      ? supported
        ? ("ready" as const)
        : ("old" as const)
      : server.isConnected || server.connectionState === "connecting"
        ? ("connecting" as const)
        : ("offline" as const),
  };
}

// ----- free space ------------------------------------------------------------

const spaceQueryKey = (environmentId: EnvironmentId) => ["storage-space", environmentId] as const;

function spaceQuery(environmentId: EnvironmentId, client: StorageClient | null) {
  return queryOptions({
    queryKey: spaceQueryKey(environmentId),
    queryFn: () => client!.readSpace({}),
    enabled: client !== null,
    retry: false,
    networkMode: "always",
    // On show and on coming back to the window, then every five minutes. The
    // interval stops by itself while the window is hidden.
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
  });
}

/**
 * The main drive's free space for a list. `pending` until the first answer;
 * null for an older server, a computer that is away, or a failed read. Never
 * scans or loads a report.
 */
export function useComputerFreeSpace(
  environmentId: EnvironmentId,
): StorageDrive | "pending" | null {
  const { client } = useStorageReach(environmentId);
  const query = useQuery(spaceQuery(environmentId, client));
  if (client === null) return null;
  if (query.data === undefined) return query.isError ? null : "pending";
  return mainDrive(query.data, null);
}

// ----- the report ------------------------------------------------------------

export interface ComputerStorage {
  /**
   * - `live`: current, and can be acted on.
   * - `waiting`: connected, and the first answer is on its way.
   * - `connecting`, `offline`: what was kept from last time, if anything.
   * - `old`: its server can't measure storage.
   */
  readonly status: "live" | "waiting" | "connecting" | "offline" | "old";
  readonly client: StorageClient | null;
  readonly report: StorageReport | null;
  readonly drives: ReadonlyArray<StorageDrive>;
  /** The drive the page is about. */
  readonly drive: StorageDrive | null;
  /** The whole snapshot, only while live. */
  readonly snapshot: StorageSnapshot | null;
  readonly error: string | null;
}

/**
 * A computer's storage as it changes. Only the Storage page passes
 * `scanIfStale`: looking at the computer's own page must not start a scan.
 */
export function useComputerStorage(
  environmentId: EnvironmentId,
  { scanIfStale }: { readonly scanIfStale: boolean },
): ComputerStorage {
  const { client, reach } = useStorageReach(environmentId);
  const queryClient = useQueryClient();
  const entry = useStorageStore((state) => state.byEnvironmentId[environmentId]);
  const saved = useMemo(() => readSavedStorage(environmentId), [environmentId]);

  useEffect(() => {
    if (client === null) return;
    const store = useStorageStore.getState();
    const unsubscribe = client.subscribe(
      scanIfStale ? { scanIfStale: true } : {},
      (snapshot) => {
        store.put(environmentId, snapshot);
        // The list beside the page shows the same number.
        queryClient.setQueryData(spaceQueryKey(environmentId), snapshot.space);
      },
      { onRetry: (error) => store.fail(environmentId, describeUnknownError(error)) },
    );
    return () => {
      unsubscribe();
      store.markStale(environmentId);
    };
  }, [client, environmentId, queryClient, scanIfStale]);

  const known = entry?.snapshot ?? null;
  const live = reach === "ready" && entry?.live === true ? known : null;
  const report = known === null ? (saved?.report ?? null) : known.report;
  const drives = known?.space.drives ?? saved?.drives ?? [];
  return {
    status: reach === "ready" ? (live === null ? "waiting" : "live") : reach,
    client,
    report,
    drives,
    drive: drives.find((drive) => drive.main) ?? report?.drive ?? drives[0] ?? null,
    snapshot: live,
    error: entry?.error
      ? `${entry.error.replace(/\.\s*$/u, "")}. Threadlines will keep trying.`
      : null,
  };
}

// ----- scanning and clearing -------------------------------------------------

/** Outside the hook, because React takes a call named use... for a hook. */
function requestDrive(client: StorageClient, driveId: string) {
  return client.useDrive({ driveId });
}

/** Why a request did not start, until it is sent again or things move on. */
export interface StorageNotice {
  readonly kind: "stale" | "busy" | "unsure" | "failed";
  readonly group: StorageItem["group"];
  readonly message: string;
  readonly input: StorageRunInput;
}

const isStorageError = Schema.is(StorageError);

export function useStorageActions(
  environmentId: EnvironmentId,
  label: string,
  storage: ComputerStorage,
) {
  const { client, snapshot } = storage;
  const [sendingGroup, setSendingGroup] = useState<StorageItem["group"] | null>(null);
  const [failure, setFailure] = useState<{
    readonly notice: StorageNotice;
    readonly progressKey: string;
  } | null>(null);
  const job = snapshot?.job ?? null;
  const scanning = snapshot !== null && snapshot.scan !== null;
  const clearing = sendingGroup !== null || isStorageJobRunning(job);

  // The clears this page asked for get a notice when they finish. One started
  // on another device only updates the rows.
  const asked = useRef(new Set<string>());
  useEffect(() => {
    if (job === null || isStorageJobRunning(job) || !asked.current.delete(job.requestId)) return;
    const summary = summarizeStorageJob(
      job,
      label,
      mainDrive(snapshot?.space ?? null, snapshot?.report ?? null),
    );
    if (summary === null) return;
    toastManager.add({
      type: summary.complete ? "success" : "warning",
      title: summary.title,
      ...(summary.description === null ? {} : { description: summary.description }),
    });
  }, [job, label, snapshot]);

  const send = async (input: StorageRunInput, group: StorageItem["group"]) => {
    if (client === null || clearing || scanning) return;
    setSendingGroup(group);
    setFailure(null);
    asked.current.add(input.requestId);
    try {
      useStorageStore.getState().putJob(environmentId, await client.run(input));
    } catch (error) {
      const fail = (kind: StorageNotice["kind"], message: string) =>
        setFailure({
          notice: { kind, group, message, input },
          progressKey: storageProgressKey(
            useStorageStore.getState().byEnvironmentId[environmentId]?.snapshot ?? null,
          ),
        });
      if (isStorageError(error)) {
        asked.current.delete(input.requestId);
        fail(error.code, error.message);
      } else if (isUncertainDispatchFailure(error)) {
        fail(
          "unsure",
          `${label} didn't answer, so clearing may or may not have started. Sending it again won't clear anything twice.`,
        );
      } else {
        asked.current.delete(input.requestId);
        fail(
          "failed",
          describeUnknownError(error) || `${label} couldn't start clearing. Try again.`,
        );
      }
    } finally {
      setSendingGroup(null);
    }
  };

  const attempt = async (title: `Couldn't ${string}`, action: () => Promise<unknown>) => {
    try {
      await action();
      return true;
    } catch (error) {
      toastManager.add(failureNotice({ title, error }));
      return false;
    }
  };

  const notice =
    failure !== null &&
    failure.progressKey === storageProgressKey(snapshot) &&
    job?.requestId !== failure.notice.input.requestId
      ? failure.notice
      : null;

  return {
    scanning,
    clearing,
    /** What was just asked to be cleared, before the computer answers. */
    sendingGroup,
    notice,
    /** A fresh request id per click: the server runs each id once. */
    run: (group: StorageItem["group"], items: StorageRunInput["items"]) => {
      const report = snapshot?.report ?? null;
      if (report === null || items.length === 0) return;
      void send({ scanId: report.scanId, requestId: randomUUIDv4Sync(), items }, group);
    },
    resend: (failed: StorageNotice) => void send(failed.input, failed.group),
    scan: () => {
      if (client === null || clearing) return;
      setFailure(null);
      void attempt(`Couldn't scan ${label}`, () => client.scan({}));
    },
    stopScan: () => {
      if (client === null) return;
      void attempt(`Couldn't stop the scan on ${label}`, () => client.cancelScan({}));
    },
    chooseDrive: (driveId: string, driveName: string) => {
      if (client === null) return Promise.resolve(false);
      return attempt(`Couldn't put new worktrees on ${driveName}`, () =>
        requestDrive(client, driveId),
      );
    },
    movePictures: (action: "start" | "stop") => {
      if (client === null) return Promise.resolve(false);
      return attempt(
        action === "start"
          ? `Couldn't shrink the Threadlines database on ${label}`
          : `Couldn't stop shrinking the Threadlines database on ${label}`,
        () => client.movePictures({ action, requestId: randomUUIDv4Sync() }),
      );
    },
  };
}

export type StorageActions = ReturnType<typeof useStorageActions>;
