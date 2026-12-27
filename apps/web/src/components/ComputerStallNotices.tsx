/**
 * Says why a computer went quiet, once it answers again: one warning per
 * freeze its server reports (environments/stalls/computerStalls.ts), "Mac
 * mini froze for 12s at 3:14 PM. Its CPU was overloaded". A reload doesn't
 * repeat one.
 *
 * A notice waits for the window to be in front before it counts down, so one
 * raised overnight would still be there in the morning, reading as a new
 * freeze. It closes once the freeze is old instead, and a computer that
 * freezes again replaces its own notice.
 */
import {
  COMPUTER_STALL_RECENT_MS,
  describeComputerStall,
  isComputerStallRecent,
  type ReceivedComputerStall,
} from "@threadlines/client-runtime";
import type { EnvironmentId } from "@threadlines/contracts";
import { useEffect } from "react";

import { readStallComputer, useComputerStallsStore } from "../environments/stalls/computerStalls";
import { getClientSettings } from "../hooks/useSettings";
import { onPageAttentionChange } from "../lib/pageAttention";
import { formatShortTimestamp } from "../timestampFormat";
import { stackedThreadToast, toastManager } from "./ui/toast";

const SHOWN_STORAGE_KEY = "threadlines:computer-stall-notices";
const SHOWN_LIMIT = 50;
/** Every notice this page has shown: the storage copy is only for a reload, and can fail or forget. */
const shownThisPage = new Set<string>();

function readShown(): string[] {
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(SHOWN_STORAGE_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((key) => typeof key === "string") : [];
  } catch {
    return [];
  }
}

function rememberShown(key: string): void {
  try {
    sessionStorage.setItem(
      SHOWN_STORAGE_KEY,
      JSON.stringify([...readShown(), key].slice(-SHOWN_LIMIT)),
    );
  } catch {
    // Storage unavailable: a reload may say it once more.
  }
}

const noticeId = (environmentId: EnvironmentId) => `computer-stall:${environmentId}`;

/** Each computer's notice that may still be up, and the timer that closes it. */
const openNotices = new Map<
  EnvironmentId,
  { readonly received: ReceivedComputerStall; readonly timer: number }
>();

function showNotice(environmentId: EnvironmentId, received: ReceivedComputerStall): void {
  const { stall, endedAtMs } = received;
  const startedAt = new Date(endedAtMs - stall.durationMs).toISOString();
  const { title, description } = describeComputerStall(stall, {
    ...readStallComputer(environmentId),
    startedAt: formatShortTimestamp(startedAt, getClientSettings().timestampFormat),
  });
  toastManager.add({
    ...stackedThreadToast({
      type: "warning",
      title,
      description,
      data: { dismissAfterVisibleMs: 12_000, hideCopyButton: true },
    }),
    id: noticeId(environmentId),
  });
  window.clearTimeout(openNotices.get(environmentId)?.timer);
  const timer = window.setTimeout(
    closeOldNotices,
    // Just past the limit, so the freeze counts as old when this runs.
    endedAtMs + COMPUTER_STALL_RECENT_MS + 1 - Date.now(),
  );
  openNotices.set(environmentId, { received, timer });
}

function closeOldNotices(): void {
  const nowMs = Date.now();
  for (const [environmentId, { received, timer }] of openNotices) {
    if (isComputerStallRecent(received, nowMs)) continue;
    window.clearTimeout(timer);
    openNotices.delete(environmentId);
    toastManager.close(noticeId(environmentId));
  }
}

export function ComputerStallNotices() {
  const byEnvironmentId = useComputerStallsStore((state) => state.byEnvironmentId);

  // The timers stand still while this computer sleeps: check again on return.
  useEffect(() => onPageAttentionChange(closeOldNotices), []);

  useEffect(() => {
    const nowMs = Date.now();
    const stored = new Set(readShown());
    const notices: Array<readonly [EnvironmentId, ReceivedComputerStall]> = [];
    for (const [environmentId, received] of Object.entries(byEnvironmentId)) {
      if (!received || !isComputerStallRecent(received, nowMs)) continue;
      const key = `${environmentId}:${received.stall.id}`;
      if (shownThisPage.has(key) || stored.has(key)) continue;
      shownThisPage.add(key);
      rememberShown(key);
      notices.push([environmentId as EnvironmentId, received]);
    }
    if (notices.length === 0) return;
    // After this commit's effects: the toast area subscribes in one of them,
    // and a toast added before it does is dropped. Not cancelled on cleanup:
    // these are already marked shown, so they must still be shown.
    window.setTimeout(() => {
      for (const [environmentId, received] of notices) showNotice(environmentId, received);
    }, 0);
  }, [byEnvironmentId]);

  return null;
}
