/**
 * Says that a computer runs low on disk space, for every connected computer
 * whose server warns about it (docs/design/storage-page.md, "Low disk
 * warning"). The notice stays until it is closed or there is room again.
 * Closing it, or opening the computer's Storage page, closes it on every
 * device. Loaded after the app has started.
 */
import type { EnvironmentId, StorageLowSpace } from "@threadlines/contracts";
import { describeLowSpace } from "@threadlines/shared/storageText";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useEffectEvent, useRef } from "react";
import { create } from "zustand";

import { startComputerStreams, withoutForgotten } from "../../../environments/computerStreams";
import { readStallComputer } from "../../../environments/stalls/computerStalls";
import { isPageAttended, usePageAttended } from "../../../lib/pageAttention";
import { showSystemNotification } from "../../../lib/systemNotification";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { useStorageStore } from "./storageStore";
import { readStorageClient } from "./useComputerStorage";

type Warnings = ReadonlyArray<StorageLowSpace>;

const useLowSpaceStore = create<{
  readonly byEnvironmentId: Readonly<Partial<Record<EnvironmentId, Warnings>>>;
}>(() => ({ byEnvironmentId: {} }));

export function receiveLowSpace(environmentId: EnvironmentId, warnings: Warnings): void {
  useLowSpaceStore.setState(({ byEnvironmentId }) => ({
    byEnvironmentId: { ...byEnvironmentId, [environmentId]: warnings },
  }));
}

function startLowSpaceSync(): () => void {
  return startComputerStreams({
    capability: "lowSpaceWarnings",
    open: (environmentId, client) => {
      const stop = client.storage.subscribeLowSpace(({ warnings }) =>
        receiveLowSpace(environmentId, warnings),
      );
      return () => {
        stop();
        // Nobody can say if it still holds, or hear that the notice was closed.
        receiveLowSpace(environmentId, []);
      };
    },
    keepOnly: (known) => {
      const { byEnvironmentId } = useLowSpaceStore.getState();
      const kept = withoutForgotten(byEnvironmentId, known);
      if (kept !== byEnvironmentId) useLowSpaceStore.setState({ byEnvironmentId: kept });
    },
  });
}

const NOTIFIED_STORAGE_KEY = "threadlines:low-space-notified";

/** True when one of these is new to this device, over all its windows and reloads. */
function claimNotification(ids: ReadonlyArray<string>): boolean {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(NOTIFIED_STORAGE_KEY) ?? "[]");
    const known: ReadonlyArray<unknown> = Array.isArray(stored) ? stored : [];
    const fresh = ids.filter((id) => !known.includes(id));
    if (fresh.length === 0) return false;
    localStorage.setItem(NOTIFIED_STORAGE_KEY, JSON.stringify([...known, ...fresh].slice(-50)));
    return true;
  } catch {
    // Without storage it could come back at every reload.
    return false;
  }
}

/** `ids` as in {@link LowSpaceNotice}. */
function markSeen(environmentId: EnvironmentId, ids: string): void {
  readStorageClient(environmentId)
    ?.markLowSpaceSeen({ ids: ids.split(",") })
    // It stays open on the server, and so comes back with the next launch.
    .catch(() => undefined);
}

export function LowSpaceNotices() {
  const byEnvironmentId = useLowSpaceStore((state) => state.byEnvironmentId);
  useEffect(startLowSpaceSync, []);
  return Object.entries(byEnvironmentId).map(([environmentId, warnings]) =>
    warnings !== undefined && warnings.length > 0 ? (
      <LowSpaceNotice
        key={environmentId}
        environmentId={environmentId as EnvironmentId}
        warnings={warnings}
      />
    ) : null,
  );
}

function LowSpaceNotice({
  environmentId,
  warnings,
}: {
  readonly environmentId: EnvironmentId;
  readonly warnings: Warnings;
}) {
  const navigate = useNavigate();
  const onItsPage = useLocation({
    select: (location) => location.pathname === `/fleet/${environmentId}/storage`,
  });
  const { title, body } = describeLowSpace(readStallComputer(environmentId).name, warnings);
  /** Stays the same while only the free space changes. */
  const ids = warnings.map(({ id }) => id).join();

  const review = useCallback(() => {
    void navigate({ to: "/fleet/$environmentId/storage", params: { environmentId } });
  }, [navigate, environmentId]);
  /** The free space changes while a notice is up, which must not bring up another. */
  const words = useEffectEvent(() => ({ title, body }));
  const noticeId = useRef<string | null>(null);

  // An open page can be behind: it reads the free space when it opens. Only
  // when it shows these drives as low does it say what the notice would.
  const pageDrives = useStorageStore(({ byEnvironmentId }) => {
    const entry = byEnvironmentId[environmentId];
    return onItsPage && entry?.live === true ? (entry.snapshot?.space.drives ?? null) : null;
  });
  const onPage =
    pageDrives !== null &&
    warnings.every(({ level, drive }) =>
      pageDrives.some(({ id, low }) => id === drive.id && (low === level || low === "full")),
    );
  const pageLoading = onItsPage && pageDrives === null;
  const attended = usePageAttended();
  useEffect(() => {
    if (onPage && attended) markSeen(environmentId, ids);
  }, [environmentId, ids, onPage, attended]);

  useEffect(() => {
    if (onPage || pageLoading) return;
    const { title, body } = words();
    let closedHere = false;
    const id = toastManager.add({
      ...stackedThreadToast({
        type: "warning",
        title,
        description: body,
        timeout: 0,
        actionProps: {
          children: "Review",
          onClick: () => {
            toastManager.close(id);
            review();
          },
        },
        actionVariant: "outline",
        data: { hideCopyButton: true },
      }),
      // The button in the corner, a swipe and Escape all end up here.
      onClose: () => {
        if (!closedHere) markSeen(environmentId, ids);
      },
    });
    noticeId.current = id;
    return () => {
      closedHere = true;
      noticeId.current = null;
      toastManager.close(id);
    };
  }, [environmentId, ids, onPage, pageLoading, review]);
  useEffect(() => {
    if (noticeId.current !== null) {
      toastManager.update(noticeId.current, { title, description: body });
    }
  }, [title, body]);

  useEffect(() => {
    if (!claimNotification(ids.split(",")) || isPageAttended()) return;
    showSystemNotification({
      ...words(),
      tag: `threadlines-low-space-${environmentId}`,
      onClick: review,
    });
  }, [environmentId, ids, review]);

  return null;
}
