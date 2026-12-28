/**
 * Mounted once at the app root (outside `/setup`). Observes live completed turns
 * across connected computers and, once the user has completed enough successful
 * work on desktop, invites them to star Threadlines on GitHub while they read a
 * finished reply. Left unanswered, it asks once more on another day.
 */
import { scopedThreadKey } from "@threadlines/client-runtime";
import {
  hasGitHubStarAskLeft,
  isGitHubStarProgressEligible,
} from "@threadlines/shared/githubStarState";
import { useParams } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";

import { usePrimaryEnvironmentDescriptor } from "../environments/primary";
import { subscribeEnvironmentConnections } from "../environments/runtime";
import { usePrimarySessionAccess } from "../hooks/useAuthAccess";
import { useInboxThreads } from "../hooks/useInboxThreads";
import { useIsMobile } from "../hooks/useMediaQuery";
import { useSettings } from "../hooks/useSettings";
import { isEditableEventTarget } from "../lib/editableTarget";
import {
  canAskForGitHubStarNow,
  claimGitHubStarPrompt,
  fetchRepositoryStarStatus,
  readCachedRepositoryStarStatus,
  recordGitHubStarCompletedTurns,
  reportGitHubStarPromptEligible,
} from "../lib/githubStar";
import { showStarPromptToast } from "../lib/githubStarActions";
import {
  detectStarPromptThreadChanges,
  finishedReplyKeyOf,
  remainingStarPromptCooldownMs,
  STAR_PROMPT_PAUSE_MS,
  type StarPromptThreadSnapshot,
  type StarPromptThreadState,
  starPromptThreadStateOf,
  starPromptWaitMs,
} from "../lib/githubStarPrompt.logic";
import { isPageAttended, onPageAttentionChange } from "../lib/pageAttention";
import { selectShellSnapshotCounts, useStore } from "../store";
import { resolveThreadRouteTarget } from "../threadRoutes";
import type { SidebarThreadSummary } from "../types";
import { isBackdropOpen } from "./ui/noticeLayer";
import { readLastFailureNoticeAtMs } from "./ui/toast";

const COOLDOWN_STORAGE_KEY = "threadlines:github-star-prompt:cooldown-at";
const TOUCH_EVENTS = ["pointerdown", "keydown", "wheel"] as const;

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

/** Whether the open chat shows a reply, not a loading state or the browser over it. */
function isReplyOnScreen(): boolean {
  const replies = document.querySelectorAll('[data-chat-column] [data-message-role="assistant"]');
  return [...replies].some((reply) => reply.checkVisibility());
}

interface GitHubStarPromptRuntimeProps {
  /** Override the pause before asking in tests; production defaults to STAR_PROMPT_PAUSE_MS. */
  readonly pauseMs?: number;
}

export function GitHubStarPromptRuntime({
  pauseMs = STAR_PROMPT_PAUSE_MS,
}: GitHubStarPromptRuntimeProps = {}) {
  const promptStatus = useSettings((settings) => settings.githubStarPromptStatus);
  const hasAskLeft = useSettings(hasGitHubStarAskLeft);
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
  const openThreadKey = useParams({
    strict: false,
    select: (params) => {
      const target = resolveThreadRouteTarget(params);
      return target?.kind === "server" ? scopedThreadKey(target.threadRef) : null;
    },
  });

  const latestThreadsRef = useRef<StarPromptThreadSnapshot | null>(null);
  const lastNegativeAtRef = useRef<number | null>(readStoredCooldownAt());
  const replyShownAtRef = useRef<number | null>(null);
  const checkMomentRef = useRef<(() => void) | null>(null);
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

  const finishedReplyKey = finishedReplyKeyOf(currentSnapshot, openThreadKey);

  const isEligible = isGitHubStarProgressEligible(progress);
  const canWatch = !isMobile && isOwner && hasAskLeft;
  const isFirstAskReady = isEligible && canWatch && promptStatus === "pending";

  // Track live completed turns and negative transitions while there is an ask left.
  useEffect(() => {
    if (!hasAskLeft) return;

    const { completedTurnKeys, hadNegativeTransition } = detectStarPromptThreadChanges(
      latestThreadsRef.current,
      currentSnapshot,
    );
    latestThreadsRef.current = currentSnapshot;

    if (hadNegativeTransition) {
      const nowMs = Date.now();
      lastNegativeAtRef.current = nowMs;
      writeStoredCooldownAt(nowMs);
    }

    if (completedTurnKeys.length > 0) {
      void recordGitHubStarCompletedTurns(completedTurnKeys);
    }
  }, [currentSnapshot, hasAskLeft]);

  // Report once per client when the 5-turn threshold is reached, whether or not
  // a good moment to ask follows, to measure prompt reach.
  useEffect(() => {
    if (!isFirstAskReady || !supportsStarTelemetry) return;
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
  }, [isFirstAskReady, primaryEnvironmentId, supportsStarTelemetry]);

  /** Milliseconds until a good moment to ask, 0 for now, or null to wait for the next touch. */
  const momentWaitMs = useEffectEvent((lastTouchAtMs: number | null) => {
    if (!isEligible || !isPageAttended() || !canAskForGitHubStarNow()) return null;
    // Busy in the browser panel, whose clicks and keys never reach this page.
    if (document.activeElement?.matches("iframe, webview")) return null;
    if (isBackdropOpen()) return null;
    const nowMs = Date.now();
    const waitMs = starPromptWaitMs({
      nowMs,
      lastTouchAtMs,
      replyShownAtMs: replyShownAtRef.current,
      cooldownRemainingMs: Math.max(
        remainingStarPromptCooldownMs(lastNegativeAtRef.current, nowMs),
        remainingStarPromptCooldownMs(readLastFailureNoticeAtMs(), nowMs),
      ),
      pauseMs,
    });
    // The chat may still be loading, or behind the expanded browser.
    return waitMs === 0 && !isReplyOnScreen() ? null : waitMs;
  });

  // Watch for a moment when someone is there, reading a finished reply. It starts
  // before enough replies are in, so a scroll while the last one runs counts.
  useEffect(() => {
    if (!canWatch) return;

    let timer: number | null = null;
    let lastTouchAtMs: number | null = null;
    let asking = false;
    let disposed = false;

    const check = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      if (asking || disposed || sessionAbortedRef.current) return;
      const waitMs = momentWaitMs(lastTouchAtMs);
      if (waitMs === null) return;
      if (waitMs > 0) {
        timer = window.setTimeout(check, waitMs);
        return;
      }
      asking = true;
      void ask().then((momentPassed) => {
        asking = false;
        // Anything else that kept it from asking waits for their next touch.
        if (momentPassed) check();
      });
    };

    /** Resolves to true when the moment passed before it could ask. */
    const ask = async (): Promise<boolean> => {
      const starStatus =
        readCachedRepositoryStarStatus(primaryEnvironmentId) ??
        (await fetchRepositoryStarStatus(primaryEnvironmentId));
      if (disposed) return false;
      if (starStatus === null) {
        // Server unavailable or pre-feature: skip this session without dismissing.
        sessionAbortedRef.current = true;
        return false;
      }
      if (starStatus.status === "signedIn" && starStatus.starred) return false;
      // They may have moved on while GitHub answered.
      if (momentWaitMs(lastTouchAtMs) !== 0) return true;

      const claimed = await claimGitHubStarPrompt();
      if (claimed === null || !mountedRef.current) return false;

      const initialExternalReason =
        starStatus.status === "signedIn"
          ? undefined
          : starStatus.status === "signedOut"
            ? ("signed_out" as const)
            : starStatus.status === "noGitHubCli"
              ? ("no_github_cli" as const)
              : ("unavailable" as const);

      showStarPromptToast({
        environmentId: primaryEnvironmentId,
        initialLogin: starStatus.status === "signedIn" ? starStatus.login : null,
        ...(initialExternalReason !== undefined ? { initialExternalReason } : {}),
        repeat: claimed.repeat,
      });
      return false;
    };

    const onTouch = (event: Event) => {
      // Typing means they are on to the next message, not reading this one.
      const isTyping = event.type === "keydown" && isEditableEventTarget(event.target);
      lastTouchAtMs = isTyping ? null : Date.now();
      check();
    };
    const stopAttention = onPageAttentionChange(() => {
      if (isPageAttended()) lastTouchAtMs = Date.now();
      check();
    });
    for (const eventType of TOUCH_EVENTS) {
      window.addEventListener(eventType, onTouch, { capture: true, passive: true });
    }
    checkMomentRef.current = check;

    return () => {
      disposed = true;
      if (timer !== null) window.clearTimeout(timer);
      checkMomentRef.current = null;
      stopAttention();
      for (const eventType of TOUCH_EVENTS) {
        window.removeEventListener(eventType, onTouch, true);
      }
    };
  }, [canWatch, primaryEnvironmentId]);

  useEffect(() => {
    replyShownAtRef.current = finishedReplyKey === null ? null : Date.now();
    checkMomentRef.current?.();
  }, [finishedReplyKey]);

  // The reply that makes it eligible is on screen before it is counted.
  useEffect(() => {
    if (isEligible) checkMomentRef.current?.();
  }, [isEligible]);

  return null;
}
