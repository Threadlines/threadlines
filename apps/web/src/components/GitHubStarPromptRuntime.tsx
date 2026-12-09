/**
 * Mounted once at the app root (outside `/setup`). Observes live completed turns
 * across connected computers and, once the user has completed enough successful
 * work across multiple days on desktop, invites them once during quiet downtime
 * to star Threadlines on GitHub.
 */
import { isGitHubStarProgressEligible } from "@threadlines/shared/githubStarState";
import { useEffect, useEffectEvent, useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";

import { usePrimaryEnvironmentDescriptor } from "../environments/primary";
import { subscribeEnvironmentConnections } from "../environments/runtime";
import { usePrimarySessionAccess } from "../hooks/useAuthAccess";
import { useInboxThreads } from "../hooks/useInboxThreads";
import { useIsMobile } from "../hooks/useMediaQuery";
import { getClientSettings, useSettings } from "../hooks/useSettings";
import {
  claimGitHubStarPrompt,
  fetchRepositoryStarStatus,
  readCachedRepositoryStarStatus,
  recordGitHubStarCompletedTurns,
  reportGitHubStarPromptEligible,
  reportGitHubStarPromptSkipped,
} from "../lib/githubStar";
import { showDowntimeStarPromptToast } from "../lib/githubStarActions";
import {
  detectStarPromptThreadChanges,
  hasBlockingStarPromptAttention,
  remainingStarPromptCooldownMs,
  STAR_PROMPT_IDLE_MS,
  type StarPromptThreadSnapshot,
  type StarPromptThreadState,
  starPromptThreadStateOf,
} from "../lib/githubStarPrompt.logic";
import { isPageAttended, onPageAttentionChange } from "../lib/pageAttention";
import { selectShellSnapshotCounts, useStore } from "../store";
import type { SidebarThreadSummary } from "../types";

const COOLDOWN_STORAGE_KEY = "threadlines:github-star-prompt:cooldown-at";
const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel", "focus"] as const;
const SYSTEM_IDLE_POLL_MS = 5_000;

function readStoredCooldownAt(): number | null {
  try {
    const raw = window.localStorage.getItem(COOLDOWN_STORAGE_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeStoredCooldownAt(atMs: number): void {
  try {
    window.localStorage.setItem(COOLDOWN_STORAGE_KEY, String(atMs));
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

/**
 * Resolves once the user has been idle for `idleMs` while the window is
 * attended and any post-error/approval cooldown has elapsed. On desktop, also
 * polls `getSystemIdleMs` so input inside a browser `<webview>` resets idle.
 */
function waitForDowntime(options: {
  readonly signal: AbortSignal;
  readonly idleMs: number;
  readonly getCooldownRemainingMs: () => number;
  readonly isBlockedNow: () => boolean;
}): Promise<boolean> {
  return new Promise((resolve) => {
    if (options.signal.aborted) {
      resolve(false);
      return;
    }

    let timer: number | null = null;
    let pollId: number | null = null;
    let lastDomActivityAt = Date.now();

    const cleanup = () => {
      if (timer !== null) window.clearTimeout(timer);
      if (pollId !== null) window.clearInterval(pollId);
      for (const eventType of ACTIVITY_EVENTS) {
        window.removeEventListener(eventType, onDomActivity, true);
      }
      stopAttention();
      options.signal.removeEventListener("abort", onAbort);
    };

    const finish = (ready: boolean) => {
      cleanup();
      resolve(ready);
    };

    const onAbort = () => finish(false);

    const scheduleCheck = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      if (options.signal.aborted) return;
      if (!isPageAttended() || options.isBlockedNow()) return;

      const domRemaining = Math.max(0, lastDomActivityAt + options.idleMs - Date.now());
      const cooldownRemaining = options.getCooldownRemainingMs();
      const waitMs = Math.max(domRemaining, cooldownRemaining);

      timer = window.setTimeout(() => {
        timer = null;
        if (options.signal.aborted) return;
        if (!isPageAttended() || options.isBlockedNow()) return;
        if (options.getCooldownRemainingMs() > 0) {
          scheduleCheck();
          return;
        }
        const readSystemIdle = window.desktopBridge?.getSystemIdleMs;
        if (!readSystemIdle) {
          // On plain web, ignore idle if focus sits inside a cross-origin iframe.
          if (document.activeElement?.matches("iframe, webview")) return;
          finish(true);
          return;
        }
        void readSystemIdle()
          .then((systemIdleMs) => {
            if (options.signal.aborted) return;
            if (!isPageAttended() || options.isBlockedNow()) return;
            if (systemIdleMs >= options.idleMs && options.getCooldownRemainingMs() === 0) {
              finish(true);
            } else {
              lastDomActivityAt = Date.now() - Math.max(0, systemIdleMs);
              scheduleCheck();
            }
          })
          .catch(() => {
            if (!options.signal.aborted) {
              // Treat idle as unknown rather than interrupting possible webview input.
              lastDomActivityAt = Date.now();
              scheduleCheck();
            }
          });
      }, waitMs);
    };

    const onDomActivity = () => {
      lastDomActivityAt = Date.now();
      scheduleCheck();
    };

    const stopAttention = onPageAttentionChange(() => {
      if (isPageAttended()) {
        // Returning focus starts a fresh downtime window.
        lastDomActivityAt = Date.now();
        scheduleCheck();
      } else if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    });

    for (const eventType of ACTIVITY_EVENTS) {
      window.addEventListener(eventType, onDomActivity, { capture: true, passive: true });
    }
    options.signal.addEventListener("abort", onAbort, { once: true });

    const readSystemIdle = window.desktopBridge?.getSystemIdleMs;
    if (readSystemIdle) {
      pollId = window.setInterval(() => {
        if (!isPageAttended() || options.signal.aborted) return;
        void readSystemIdle()
          .then((systemIdleMs) => {
            if (options.signal.aborted) return;
            if (systemIdleMs < SYSTEM_IDLE_POLL_MS) {
              lastDomActivityAt = Date.now() - systemIdleMs;
              scheduleCheck();
            }
          })
          .catch(() => undefined);
      }, SYSTEM_IDLE_POLL_MS);
    }

    scheduleCheck();
  });
}

interface GitHubStarPromptRuntimeProps {
  /** Override idle wait in tests; production defaults to STAR_PROMPT_IDLE_MS. */
  readonly idleMs?: number;
}

export function GitHubStarPromptRuntime({
  idleMs = STAR_PROMPT_IDLE_MS,
}: GitHubStarPromptRuntimeProps = {}) {
  const promptStatus = useSettings((settings) => settings.githubStarPromptStatus);
  const progress = useSettings((settings) => settings.githubStarProgress);
  const isMobile = useIsMobile();
  const primaryDescriptor = usePrimaryEnvironmentDescriptor();
  const primaryEnvironmentId = primaryDescriptor?.environmentId ?? null;
  const supportsStarTelemetry = primaryDescriptor
    ? primaryDescriptor.capabilities.githubStarTelemetry === true
    : true;
  const { role } = usePrimarySessionAccess(
    primaryEnvironmentId !== null ||
      (typeof window !== "undefined" && Boolean(window.desktopBridge)),
  );
  const isOwner = role === "owner";

  const { entries, generalChatEntries } = useInboxThreads();
  const snapshotCounts = useStore(useShallow(selectShellSnapshotCounts));

  const latestThreadsRef = useRef<StarPromptThreadSnapshot | null>(null);
  const lastNegativeAtRef = useRef<number | null>(readStoredCooldownAt());
  const sessionAbortedRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const currentSnapshot = useMemo(() => {
    const next = new Map<string, StarPromptThreadState>();
    const add = (threadKey: string, thread: SidebarThreadSummary, filed: boolean) => {
      next.set(
        threadKey,
        starPromptThreadStateOf({
          thread,
          filed,
          snapshot: snapshotCounts[thread.environmentId] ?? 0,
        }),
      );
    };
    for (const entry of entries) add(entry.threadKey, entry.thread, entry.isDone);
    for (const entry of generalChatEntries) add(entry.threadKey, entry.thread, false);
    return next;
  }, [entries, generalChatEntries, snapshotCounts]);

  const blockingAttention = hasBlockingStarPromptAttention(currentSnapshot);

  const isProgressReady =
    promptStatus === "pending" && isGitHubStarProgressEligible(progress) && !isMobile && isOwner;

  const isEligibleNow = isProgressReady && !blockingAttention;

  const isBlockedNow = useEffectEvent(
    () =>
      hasBlockingStarPromptAttention(latestThreadsRef.current) ||
      getClientSettings().githubStarPromptStatus !== "pending",
  );

  const getCooldownRemainingMs = useEffectEvent(() =>
    remainingStarPromptCooldownMs(lastNegativeAtRef.current, Date.now()),
  );

  // Track live completed turns and negative transitions while prompt is still pending.
  useEffect(() => {
    if (promptStatus !== "pending") return;

    const nowMs = Date.now();
    const { completedTurns, hadNegativeTransition } = detectStarPromptThreadChanges(
      latestThreadsRef.current,
      currentSnapshot,
      nowMs,
    );
    latestThreadsRef.current = currentSnapshot;

    if (hadNegativeTransition) {
      lastNegativeAtRef.current = nowMs;
      writeStoredCooldownAt(nowMs);
    }

    if (completedTurns.length > 0) {
      void recordGitHubStarCompletedTurns(completedTurns);
    }
  }, [currentSnapshot, promptStatus]);

  // Report once per client when the 2-day / 5-turn threshold is reached,
  // independent of blocking attention or idle time, to measure prompt reach.
  useEffect(() => {
    if (!isProgressReady || !supportsStarTelemetry) return;
    let cancelled = false;
    let reported = false;
    let inFlight = false;

    const attempt = () => {
      if (cancelled || reported || inFlight) return;
      inFlight = true;
      void reportGitHubStarPromptEligible(primaryEnvironmentId).then((sent) => {
        inFlight = false;
        if (sent) reported = true;
      });
    };

    attempt();
    const unsubscribe = subscribeEnvironmentConnections(() => {
      attempt();
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [isProgressReady, primaryEnvironmentId, supportsStarTelemetry]);

  // Arm downtime check once eligible on desktop for the owner session.
  useEffect(() => {
    if (!isEligibleNow || sessionAbortedRef.current) return;

    const controller = new AbortController();

    const run = async () => {
      while (!controller.signal.aborted) {
        const ready = await waitForDowntime({
          signal: controller.signal,
          idleMs,
          getCooldownRemainingMs,
          isBlockedNow,
        });
        if (!ready || controller.signal.aborted) return;

        // Check GitHub star status once (reusing cache if user became active while in flight).
        let sawActivityDuringFetch = false;
        const markActivity = () => {
          sawActivityDuringFetch = true;
        };
        let starStatus = readCachedRepositoryStarStatus(primaryEnvironmentId);
        if (starStatus === null) {
          for (const eventType of ACTIVITY_EVENTS) {
            window.addEventListener(eventType, markActivity, { capture: true, passive: true });
          }
          try {
            starStatus = await fetchRepositoryStarStatus(primaryEnvironmentId);
          } finally {
            for (const eventType of ACTIVITY_EVENTS) {
              window.removeEventListener(eventType, markActivity, true);
            }
          }
          if (starStatus === null) {
            if (controller.signal.aborted) return;
            // Server unavailable or pre-feature: skip this session without dismissing.
            sessionAbortedRef.current = true;
            return;
          }
        }

        if (starStatus.status === "signedIn" && starStatus.starred) {
          if (mountedRef.current) {
            void reportGitHubStarPromptSkipped(primaryEnvironmentId);
          }
          return;
        }
        if (controller.signal.aborted) return;

        // Re-verify attention, activity, cooldown, and desktop webview idle right before display.
        if (
          sawActivityDuringFetch ||
          !isPageAttended() ||
          isBlockedNow() ||
          getCooldownRemainingMs() > 0
        ) {
          continue;
        }
        const readSystemIdle = window.desktopBridge?.getSystemIdleMs;
        if (readSystemIdle) {
          const currentIdle = await readSystemIdle().catch(() => -1);
          if (controller.signal.aborted) return;
          if (currentIdle < idleMs) {
            continue;
          }
        }

        if (controller.signal.aborted) return;
        const claimed = await claimGitHubStarPrompt();
        // Claiming sets `githubStarPromptStatus` to `"shown"`, which legitimately
        // flips `isEligibleNow` to false and aborts `controller`. Only skip
        // showing the toast if the claim failed or this component unmounted.
        if (!claimed || !mountedRef.current) return;

        const initialExternalReason =
          starStatus.status === "signedIn"
            ? undefined
            : starStatus.status === "signedOut"
              ? ("signed_out" as const)
              : starStatus.status === "noGitHubCli"
                ? ("no_github_cli" as const)
                : ("unavailable" as const);

        showDowntimeStarPromptToast({
          environmentId: primaryEnvironmentId,
          initialLogin: starStatus.status === "signedIn" ? starStatus.login : null,
          ...(initialExternalReason !== undefined ? { initialExternalReason } : {}),
        });
        return;
      }
    };

    void run();

    return () => {
      controller.abort();
    };
  }, [idleMs, isEligibleNow, primaryEnvironmentId]);

  return null;
}
