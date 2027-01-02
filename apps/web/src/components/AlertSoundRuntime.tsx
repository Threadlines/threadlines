/**
 * Mounted once at the root. While Play a sound is on (Settings › Alerts ›
 * On this device), plays a short sound when a thread on any connected computer
 * finishes, fails or starts needing the user. Which change calls for which
 * sound, and when it is due, is lib/alertSound.ts; making it, and keeping
 * other tabs quiet, is lib/alertSoundPlayer.ts. The threads are the inbox's,
 * filed the same way the sidebar and the Dock file them.
 */
import { scopedThreadKey } from "@threadlines/client-runtime";
import { useParams } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useRef } from "react";
import { useShallow } from "zustand/react/shallow";

import { type InboxGeneralChatEntry, useInboxThreads } from "../hooks/useInboxThreads";
import { useSettings } from "../hooks/useSettings";
import {
  type AlertSoundCue,
  type AlertSoundSnapshot,
  type AlertSoundThread,
  type QueuedAlertSoundCue,
  alertSoundChanges,
  alertSoundThreadOf,
  dueAlertSound,
  queueAlertSoundCues,
  takeDueAlertSoundCues,
} from "../lib/alertSound";
import {
  holdWatchedThread,
  joinAlertSoundTabs,
  playAlertSound,
  primeAlertSound,
  watchedThreadKeys,
} from "../lib/alertSoundPlayer";
import { isPageAttended, usePageAttended } from "../lib/pageAttention";
import { selectShellSnapshotCounts, useStore } from "../store";
import { resolveThreadRouteTarget } from "../threadRoutes";

/** A request can close while the player waits to hear from other tabs. */
type TakeDue = (latest: AlertSoundSnapshot) => ReadonlyMap<string, AlertSoundCue>;

/** Keep cues in the queue until the player can check the latest thread state. */
function createAlertSoundQueue(onDue: (takeDue: TakeDue) => void) {
  let queued = new Map<string, QueuedAlertSoundCue>();
  let timer: { readonly at: number; readonly id: number } | null = null;

  function schedule(at: number | null) {
    if (timer !== null) {
      if (timer.at === at) return;
      window.clearTimeout(timer.id);
      timer = null;
    }
    if (at === null) return;
    const id = window.setTimeout(
      () => {
        timer = null;
        onDue(takeDue);
      },
      Math.max(0, at - Date.now()),
    );
    timer = { at, id };
  }

  /** Hands over what is due and waits for the next one. */
  function takeDue(latest: AlertSoundSnapshot) {
    const { due, waiting, nextAt } = takeDueAlertSoundCues(queued, Date.now(), latest);
    queued = waiting;
    schedule(nextAt);
    return due;
  }

  return {
    add(cues: ReadonlyMap<string, AlertSoundCue>) {
      const now = Date.now();
      queued = queueAlertSoundCues(queued, cues, now);
      const { due, nextAt } = takeDueAlertSoundCues(queued, now);
      schedule(due.size > 0 ? now : nextAt);
    },
    dispose() {
      schedule(null);
      queued = new Map();
    },
  };
}

export function AlertSoundRuntime() {
  const on = useSettings((settings) => settings.alertSound);
  return on ? <AlertSoundWatcher /> : null;
}

function AlertSoundWatcher() {
  const { entries, generalChatEntries } = useInboxThreads();
  const snapshotCounts = useStore(useShallow(selectShellSnapshotCounts));
  const openThreadKey = useParams({
    strict: false,
    select: (params) => {
      const target = resolveThreadRouteTarget(params);
      return target?.kind === "server" ? scopedThreadKey(target.threadRef) : null;
    },
  });
  const attended = usePageAttended();
  const watching = attended ? openThreadKey : null;

  const latestRef = useRef<AlertSoundSnapshot | null>(null);
  const queueRef = useRef<ReturnType<typeof createAlertSoundQueue> | null>(null);

  useEffect(() => {
    joinAlertSoundTabs();
    return primeAlertSound();
  }, []);
  // Every tab learns which thread this one shows on an attended screen.
  useEffect(() => holdWatchedThread(watching), [watching]);

  /** Plays what is due, from the threads as they are now, unless someone is watching them. */
  const playDue = useEffectEvent(async (takeDue: TakeDue) => {
    const watchedElsewhere = await watchedThreadKeys();
    const latest = latestRef.current;
    if (latest === null) return;
    const sound = dueAlertSound(
      takeDue(latest),
      latest,
      (threadKey) =>
        watchedElsewhere.has(threadKey) || (threadKey === openThreadKey && isPageAttended()),
    );
    if (sound !== null) await playAlertSound(sound);
  });

  useEffect(() => {
    const queue = createAlertSoundQueue((takeDue) => void playDue(takeDue));
    queueRef.current = queue;
    return () => {
      queue.dispose();
      queueRef.current = null;
    };
  }, []);

  useEffect(() => {
    const next = new Map<string, AlertSoundThread>();
    const read = (entry: InboxGeneralChatEntry, filed: boolean) => {
      const { threadKey, thread, lastVisitedAt } = entry;
      const snapshot = snapshotCounts[thread.environmentId] ?? 0;
      const previous = latestRef.current?.get(threadKey);
      next.set(threadKey, alertSoundThreadOf(thread, filed, snapshot, lastVisitedAt, previous));
    };
    for (const entry of entries) read(entry, entry.isDone);
    for (const entry of generalChatEntries) read(entry, false);
    const cues = alertSoundChanges(latestRef.current, next);
    latestRef.current = next;
    if (cues.size > 0) queueRef.current?.add(cues);
  }, [entries, generalChatEntries, snapshotCounts]);

  return null;
}
