/**
 * Android notifications for the threads on every connected computer: one
 * starts needing you, finishes or fails. The same changes the alert sound
 * listens for (lib/alertSound.ts), read from the same inbox, so the phone and
 * the sound never disagree on what is news. Works over any connection
 * (Tailscale, an address, the relay): the app watches its own live
 * connections, kept open in the background by the KeepAlive service.
 */
import { scopedThreadKey } from "@threadlines/client-runtime";
import type { EnvironmentId, ThreadId } from "@threadlines/contracts";
import { useNavigate, useParams } from "@tanstack/react-router";
import { Haptics, NotificationType } from "@capacitor/haptics";
import { LocalNotifications } from "@capacitor/local-notifications";
import { useEffect, useEffectEvent, useRef } from "react";
import { useShallow } from "zustand/react/shallow";

import { useInboxThreads } from "../hooks/useInboxThreads";
import {
  type AlertSoundCue,
  type AlertSoundSnapshot,
  type AlertSoundThread,
  type QueuedAlertSoundCue,
  alertSoundChanges,
  alertSoundPhaseOf,
  queueAlertSoundCues,
  takeDueAlertSoundCues,
} from "../lib/alertSound";
import { isPageAttended } from "../lib/pageAttention";
import { selectShellSnapshotCounts, useStore } from "../store";
import { resolveThreadRouteTarget } from "../threadRoutes";
import type { SidebarThreadSummary } from "../types";
import { type NativeAlertKinds, useNativeSettings } from "./nativeSettings";

type AlertKind = keyof NativeAlertKinds;

/**
 * A short record of what the alerts saw and decided, for diagnosing a missing
 * alert on a device: `window.__threadlinesAlerts` in the WebView inspector,
 * and the console (logcat in debug builds).
 */
const TRACE_LIMIT = 200;
function trace(event: string, detail: Record<string, unknown>) {
  const entry = { at: new Date().toISOString(), event, ...detail };
  const holder = window as unknown as { __threadlinesAlerts?: unknown[] };
  const log = (holder.__threadlinesAlerts ??= []);
  log.push(entry);
  if (log.length > TRACE_LIMIT) log.splice(0, log.length - TRACE_LIMIT);
  console.debug("[native-alerts]", JSON.stringify(entry));
}

const CHANNELS: ReadonlyArray<{
  id: string;
  name: string;
  description: string;
  importance: 3 | 4;
}> = [
  {
    id: "needs-you",
    name: "Needs you",
    description: "A thread waits for your approval, answer or review.",
    importance: 4,
  },
  {
    id: "finished",
    name: "Finished",
    description: "A thread finished its turn.",
    importance: 3,
  },
  { id: "failed", name: "Failed", description: "A thread's turn failed.", importance: 4 },
];

const CHANNEL_BY_KIND: Record<AlertKind, string> = {
  needsYou: "needs-you",
  finished: "finished",
  failed: "failed",
};

/** A stable 31-bit notification id per thread: a newer alert replaces the older one. */
function notificationIdFor(threadKey: string): number {
  let hash = 0;
  for (let index = 0; index < threadKey.length; index += 1) {
    hash = (Math.imul(hash, 31) + threadKey.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 2_000_000_000 || 1;
}

interface ThreadInfo {
  readonly thread: SidebarThreadSummary;
  readonly statusLabel: string | null;
  readonly projectName: string | null;
  readonly muted: boolean;
}

/** What a due cue still says about its thread now, or null when it is no longer news. */
function alertKindNow(cue: AlertSoundCue, thread: AlertSoundThread | undefined): AlertKind | null {
  if (thread === undefined) return null;
  if (thread.snapshot !== cue.snapshot || thread.turnId !== cue.turnId) return null;
  if (cue.sound === "attention") return thread.phase === "needs-you" ? "needsYou" : null;
  if (thread.filed) return null;
  if (thread.phase === "finished") return "finished";
  if (thread.phase === "failed") return "failed";
  return null;
}

function alertBody(kind: AlertKind, info: ThreadInfo): string {
  const what =
    kind === "needsYou"
      ? (info.statusLabel ?? "Needs you")
      : kind === "failed"
        ? "Turn failed"
        : "Finished";
  return info.projectName ? `${what} · ${info.projectName}` : what;
}

/** Holds cues until they are due (takeDueAlertSoundCues), then hands over everything due at once. */
function createCueQueue(onDue: (due: ReadonlyMap<string, AlertSoundCue>) => void) {
  let queued = new Map<string, QueuedAlertSoundCue>();
  let timer: number | null = null;

  function flush() {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
    const { due, waiting, nextAt } = takeDueAlertSoundCues(queued, Date.now());
    queued = waiting;
    if (nextAt !== null) timer = window.setTimeout(flush, Math.max(0, nextAt - Date.now()));
    if (due.size > 0) onDue(due);
  }

  return {
    add(cues: ReadonlyMap<string, AlertSoundCue>) {
      queued = queueAlertSoundCues(queued, cues, Date.now());
      flush();
    },
    dispose() {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      queued = new Map();
    },
  };
}

/**
 * The alert sound only counts a finish seen straight after work. A turn often
 * passes through a quiet moment first (working, then quiet for a second, then
 * finished, on the same turn), which the sound lets go; a phone alert must not.
 * So a thread seen at work is remembered until it finishes or fails, and that
 * end gets its alert even when something sat in between, or the computer
 * reconnected (a new snapshot) while the phone was in a pocket.
 */
export function withSeenWork(
  cues: Map<string, AlertSoundCue>,
  previous: AlertSoundSnapshot | null,
  next: AlertSoundSnapshot,
  sawWorking: Set<string>,
): Map<string, AlertSoundCue> {
  for (const [threadKey, thread] of next) {
    if (thread.phase === "working") {
      sawWorking.add(threadKey);
      continue;
    }
    if (thread.phase !== "finished" && thread.phase !== "failed") continue;
    if (!sawWorking.delete(threadKey)) continue;
    if (previous === null || thread.filed || cues.has(threadKey)) continue;
    cues.set(threadKey, { sound: "done", turnId: thread.turnId, snapshot: thread.snapshot });
  }
  for (const threadKey of sawWorking) {
    if (!next.has(threadKey)) sawWorking.delete(threadKey);
  }
  return cues;
}

export function NativeAlertsRuntime() {
  const enabled = useNativeSettings((settings) => settings.alertsEnabled);
  useNotificationTaps();
  return enabled ? <NativeAlertsWatcher /> : null;
}

/** Opens the thread an alert is about when it is tapped. */
function useNotificationTaps() {
  const navigate = useNavigate();
  const open = useEffectEvent((extra: unknown) => {
    const target = extra as { environmentId?: string; threadId?: string } | null;
    if (!target?.environmentId || !target.threadId) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: {
        environmentId: target.environmentId as EnvironmentId,
        threadId: target.threadId as ThreadId,
      },
    });
  });
  useEffect(() => {
    const handle = LocalNotifications.addListener("localNotificationActionPerformed", (action) => {
      open(action.notification.extra);
    });
    return () => {
      void handle.then((listener) => listener.remove());
    };
  }, []);
}

function NativeAlertsWatcher() {
  const { entries, generalChatEntries, projects } = useInboxThreads();
  const snapshotCounts = useStore(useShallow(selectShellSnapshotCounts));
  const openThreadKey = useParams({
    strict: false,
    select: (params) => {
      const target = resolveThreadRouteTarget(params);
      return target?.kind === "server" ? scopedThreadKey(target.threadRef) : null;
    },
  });

  const latestRef = useRef<AlertSoundSnapshot | null>(null);
  /** Threads seen at work since their last "done" alert (see withSeenWork). */
  const sawWorkingRef = useRef<Set<string>>(new Set());
  const infoRef = useRef<Map<string, ThreadInfo>>(new Map());

  // Ask for notifications once there is a computer to hear from, not on first launch.
  const hasThreads = entries.length > 0 || generalChatEntries.length > 0;

  // Channels and permission, once.
  useEffect(() => {
    if (!hasThreads) return;
    void (async () => {
      try {
        for (const channel of CHANNELS) {
          await LocalNotifications.createChannel({
            id: channel.id,
            name: channel.name,
            description: channel.description,
            importance: channel.importance,
            visibility: 0,
            vibration: true,
          });
        }
        const status = await LocalNotifications.checkPermissions();
        if (status.display === "prompt" || status.display === "prompt-with-rationale") {
          await LocalNotifications.requestPermissions();
        }
      } catch {
        // No notifications on this device: the app works without them.
      }
    })();
  }, [hasThreads]);

  // Opening a thread clears its alert.
  useEffect(() => {
    if (openThreadKey === null) return;
    void LocalNotifications.removeDeliveredNotifications({
      notifications: [{ id: notificationIdFor(openThreadKey), title: "", body: "" }],
    }).catch(() => {});
  }, [openThreadKey]);

  const deliver = useEffectEvent(async (due: ReadonlyMap<string, AlertSoundCue>) => {
    const latest = latestRef.current;
    if (latest === null) return;
    const settings = useNativeSettings.getState();
    const appInFront = isPageAttended();
    const notifications = [];
    let buzz: AlertKind | null = null;
    for (const [threadKey, cue] of due) {
      const now = latest.get(threadKey);
      const kind = alertKindNow(cue, now);
      const info = infoRef.current.get(threadKey);
      const skip =
        kind === null
          ? "no-longer-news"
          : !settings.kinds[kind]
            ? "kind-off"
            : info === undefined
              ? "unknown-thread"
              : info.muted
                ? "project-muted"
                : appInFront && threadKey === openThreadKey
                  ? "watching-it"
                  : appInFront
                    ? "in-app-buzz"
                    : null;
      trace("due", { threadKey, cue, now, kind, appInFront, skip });
      if (kind === null || info === undefined || (skip !== null && skip !== "in-app-buzz"))
        continue;
      if (appInFront) {
        buzz = buzz === "needsYou" ? buzz : kind;
        continue;
      }
      notifications.push({
        id: notificationIdFor(threadKey),
        title: info.thread.title || "Threadlines Mobile",
        body: alertBody(kind, info),
        channelId: CHANNEL_BY_KIND[kind],
        smallIcon: "ic_stat_threadlines",
        autoCancel: true,
        // Shown now, not at a time: no exact alarm (which would ask for the
        // "Alarms & reminders" permission and stall in the background).
        isExactNotification: false,
        group: "threadlines-threads",
        extra: { environmentId: info.thread.environmentId, threadId: info.thread.id },
      });
    }
    if (notifications.length > 0) {
      await LocalNotifications.schedule({ notifications }).then(
        (result) => trace("posted", { ids: result.notifications.map((n) => n.id) }),
        (error: unknown) => trace("post-failed", { error: String(error) }),
      );
    }
    if (buzz !== null && settings.haptics) {
      await Haptics.notification({
        type:
          buzz === "failed"
            ? NotificationType.Error
            : buzz === "needsYou"
              ? NotificationType.Warning
              : NotificationType.Success,
      }).catch(() => {});
    }
  });

  const queueRef = useRef<ReturnType<typeof createCueQueue> | null>(null);
  useEffect(() => {
    const queue = createCueQueue((due) => void deliver(due));
    queueRef.current = queue;
    return () => {
      queue.dispose();
      queueRef.current = null;
    };
  }, []);

  useEffect(() => {
    const projectByKey = new Map(
      projects.map((project) => [`${project.environmentId}|${project.id}`, project]),
    );
    const next = new Map<string, AlertSoundThread>();
    const info = new Map<string, ThreadInfo>();
    const read = (
      threadKey: string,
      thread: SidebarThreadSummary,
      statusLabel: string | null,
      filed: boolean,
      projectLabel: string | null,
    ) => {
      next.set(threadKey, {
        phase: alertSoundPhaseOf(thread),
        turnId: thread.latestTurn?.turnId ?? null,
        filed,
        snapshot: snapshotCounts[thread.environmentId] ?? 0,
      });
      const project = projectByKey.get(`${thread.environmentId}|${thread.projectId}`);
      info.set(threadKey, {
        thread,
        statusLabel,
        projectName: projectLabel ?? project?.name ?? null,
        muted: project?.phoneAlertsMuted === true,
      });
    };
    for (const entry of entries) {
      read(
        entry.threadKey,
        entry.thread,
        entry.status?.label ?? null,
        entry.isDone,
        entry.projectLabel,
      );
    }
    for (const entry of generalChatEntries) {
      read(entry.threadKey, entry.thread, entry.status?.label ?? null, false, null);
    }
    const previous = latestRef.current;
    const cues = withSeenWork(
      alertSoundChanges(previous, next),
      previous,
      next,
      sawWorkingRef.current,
    );
    if (previous !== null) {
      for (const [threadKey, thread] of next) {
        const before = previous.get(threadKey);
        if (
          before === undefined ||
          before.phase !== thread.phase ||
          before.turnId !== thread.turnId
        ) {
          trace("change", {
            threadKey,
            before: before ?? null,
            after: thread,
            cue: cues.get(threadKey) ?? null,
          });
        }
      }
    }
    latestRef.current = next;
    infoRef.current = info;
    if (cues.size > 0) queueRef.current?.add(cues);
  }, [entries, generalChatEntries, projects, snapshotCounts]);

  return null;
}
