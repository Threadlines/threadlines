/**
 * Runs a theme's live art behind the window,
 * from the app's side: it mounts
 * the backdrop host (ThemeRuntime.tsx mounts this while the active theme has
 * art, so its code loads only then) and feeds it what it needs, all
 * computed here from the live app:
 *
 * - zones: the calm areas to frost, from the layout (backdropZones.ts),
 *   remeasured when it changes, at most every 100 ms;
 * - conditions: motion (the Motion setting, Reduce Motion, the desktop
 *   watchdog, and phones, which always draw one frame at their own size and
 *   stand on it), visibility (the window, and whether a chat is on screen),
 *   busy (resizing the window, dragging a divider: the art holds), hold
 *   (the window is behind another, or opaque glass hides all of the art), idle
 *   (two minutes without input or agent work), power and heat (desktop, else
 *   the Battery API);
 * - activity: working and waiting agents across every computer, and a
 *   `turn-done` pulse whenever a thread stops working.
 *
 * It also sets the glass tints index.css paints when the art isn't running
 * (glass.ts), and keeps the host's status in the theme store.
 */
import type {
  BackdropActivity,
  BackdropConditions,
  DesktopPowerState,
  ThemeBase,
  ThemeManifest,
} from "@threadlines/contracts";
import type { ThemeTokens } from "@threadlines/shared/themeTokens";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import {
  ThemeBackdropHost,
  type ThemeBackdropHostHandle,
} from "../components/theme/backdrop/ThemeBackdropHost";
import { useIsMobile, useMediaQuery } from "../hooks/useMediaQuery";
import { useSettings } from "../hooks/useSettings";
import {
  isPageAttended,
  onPageAttentionChange,
  onPageUseChange,
  pageIdleMs,
} from "../lib/pageAttention";
import {
  isSidebarThreadRunning,
  selectSidebarThreadsAcrossEnvironments,
  type AppState,
  useStore,
} from "../store";
import {
  measureBackdropZones,
  type MeasuredBackdropLayout,
  sameBackdropZones,
} from "./backdropZones";
import { opaqueGlassCovers } from "@threadlines/shared/themeGlassFloors";
import {
  cssGlassTints,
  glassClarity,
  glassFloors,
  glassTextRatio,
  glassTintCss,
  isGlassFramed,
} from "./glass";
import { useGlassLevel } from "./glassLevel";
import { GLASS_PAGE_SELECTOR } from "./glassPage";
import { applyGlassTints } from "./themeApply";
import { useLayoutBusy } from "./layoutBusy";
import {
  readThemeState,
  setBackdropStatus,
  subscribeTheme,
  useBackdropSlowdown,
  useBackdropTooHeavy,
} from "./themeStore";

const ZONE_MIN_INTERVAL_MS = 100;
/** Remeasure once more after this, for layout that moves by transition (the list's slide). */
const ZONE_SETTLE_MS = 300;
const IDLE_AFTER_MS = 2 * 60 * 1000;
/** Brief grace after losing focus so Spotlight or quick Cmd-Tab switches don't freeze the art. */
const UNFOCUSED_HOLD_MS = 1_500;
const UNFOCUSED_PAUSE_MS = 30_000;
const IDLE_CHECK_MS = 15_000;

let hostHandle: ThemeBackdropHostHandle | null = null;

/** A PNG data URL of the running art at this size, or null when no art runs. */
export function captureActiveBackdropStill(width: number, height: number): Promise<string> | null {
  return hostHandle ? hostHandle.captureStill(width, height) : null;
}

/** The backdrop for a theme with art (ThemeRuntime.tsx mounts it, fetching this module then). */
export function ThemeBackdropLayer(props: {
  readonly manifest: ThemeManifest;
  readonly tokens: ThemeTokens;
  readonly base: ThemeBase;
  readonly hash: string;
}) {
  const { manifest, tokens, base } = props;
  const backdrop = manifest.backdrop!;
  const glass = manifest.glass!;
  const glassLevel = useGlassLevel();
  const motionSetting = useSettings((settings) => settings.themeMotion);
  const floors = useMemo(() => glassFloors(glass, glassLevel), [glass, glassLevel]);
  const clarity = glassClarity(glassLevel);
  const status = useSyncExternalStore(subscribeTheme, () => readThemeState().backdropStatus);
  const tooHeavy = useBackdropTooHeavy();
  const slowdown = useBackdropSlowdown();
  const phone = useIsMobile();

  // The tints the surfaces paint themselves while the art isn't running.
  const framed = isGlassFramed(status, tooHeavy);
  const tintCss = glassTintCss(cssGlassTints(floors, status, tooHeavy, clarity));
  useLayoutEffect(() => {
    applyGlassTints(tintCss, framed);
  }, [tintCss, framed]);
  // A layout cleanup: a theme switch unmounts this layer and mounts the next
  // in one commit, and this must run before the next one's setup, not after.
  // (The store clears the host's status itself whenever the theme changes.)
  useLayoutEffect(() => () => applyGlassTints(null), []);

  const layout = useBackdropLayout(tokens, floors);
  useLayoutEffect(() => {
    document.documentElement.setAttribute("data-glass-page", layout.artShown ? "art" : "page");
    return () => document.documentElement.removeAttribute("data-glass-page");
  }, [layout.artShown]);

  const { activity, pulse } = useBackdropActivity();
  const conditions = useBackdropConditions({
    motionSetting,
    tooHeavy,
    slowdown,
    artShown: layout.artShown,
    artCovered: layout.artCovered,
    phone,
  });

  // Match the backdrop frame's active drawing gate so the main-process 2s CPU
  // watchdog stops waking up while held unfocused, idle, or thermally throttled.
  const liveArtActive =
    conditions.motion === "live" &&
    conditions.visible &&
    !conditions.idle &&
    conditions.hold !== true &&
    conditions.thermal !== "serious" &&
    conditions.thermal !== "critical";
  useEffect(() => {
    const bridge = window.desktopBridge;
    if (!bridge?.setBackdropActive) return;
    void bridge.setBackdropActive(liveArtActive).catch(() => {});
    return () => {
      if (liveArtActive) {
        void bridge.setBackdropActive?.(false).catch(() => {});
      }
    };
  }, [liveArtActive]);

  const hostRef = useRef<ThemeBackdropHostHandle | null>(null);
  useEffect(() => {
    hostHandle = hostRef.current;
    return () => {
      if (hostHandle === hostRef.current) hostHandle = null;
    };
  });

  return createPortal(
    // Behind everything: body is clear under glass, and nothing above this
    // stacking level is positioned below zero.
    <div aria-hidden="true" className="pointer-events-none fixed inset-0 -z-10">
      <ThemeBackdropHost
        ref={hostRef}
        themeKey={props.hash}
        backdrop={backdrop}
        base={base}
        tokens={tokens}
        blur={glass.blur}
        textRatio={glassTextRatio(glass, glassLevel)}
        clarity={clarity}
        zones={layout.zones}
        conditions={conditions}
        activity={activity}
        pulse={pulse}
        phone={phone}
        framedStill={!tooHeavy}
        onStatus={setBackdropStatus}
      />
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------------------
// Zones

interface BackdropLayout extends MeasuredBackdropLayout {
  /** Opaque glass hides every bit of the art: Solid, where the zones fill the window. */
  readonly artCovered: boolean;
}

const EMPTY_LAYOUT: BackdropLayout = { zones: [], artShown: true, artCovered: false };

/** The new-thread screen: its zones are patches around its text. */
const DRAFT_SCREEN_SELECTOR = "[data-draft-stacked]";

/** Screens whose backdrop patches hug individual text blocks rather than fixed boxes. */
const TEXT_PATCH_SCREEN_SELECTOR = "[data-draft-stacked], [data-empty-home]";

const MEASURED_SELECTORS = [
  '[data-slot="app-titlebar"]',
  '[data-slot="navigation-rail"]',
  '[data-slot="app-panel"]',
  '[data-slot="sidebar-inner"]',
  "[data-chat-column]",
  "[data-timeline-root]",
  "[data-chat-composer-form]",
  "[data-glass-surface]",
  "[data-draft-stacked]",
  "[data-empty-home]",
  GLASS_PAGE_SELECTOR.content,
  GLASS_PAGE_SELECTOR.column,
  GLASS_PAGE_SELECTOR.header,

  "[data-chat-right-panel]",
  '[data-testid="browser-panel"]',
  ".thread-terminal-drawer",
].join(", ");

/**
 * The thread list and the rail: each one zone whatever its rows hold, its box
 * watched by the resize observer. Rows tick, sort and open menus all day
 * without moving any glass.
 */
const SINGLE_ZONE_SELECTOR = '[data-slot="sidebar-inner"], [data-slot="navigation-rail"]';

/** Where text gets patches of its own, so text changing in place can move one (backdropZones.ts). */
const PATCHED_TEXT_SELECTOR = "[data-chat-column], [data-empty-home]";

const holdsMeasuredElement = (node: Node): boolean =>
  node instanceof Element &&
  (node.matches(MEASURED_SELECTORS) || node.querySelector(MEASURED_SELECTORS) !== null);

/** Whether a change to the page can move a zone, add one or remove one. */
function recordAffectsBackdropLayout(record: MutationRecord, textPatches: boolean): boolean {
  const { target } = record;
  const element = target instanceof Element ? target : target.parentElement;
  if (record.type === "characterData") {
    return textPatches && element?.closest(PATCHED_TEXT_SELECTOR) != null;
  }
  if (element === null) return true;
  if (element.closest(SINGLE_ZONE_SELECTOR) !== null) {
    // Only the zone's own element, or one measured for itself inside it.
    return record.type === "attributes"
      ? holdsMeasuredElement(element)
      : [...record.addedNodes, ...record.removedNodes].some(holdsMeasuredElement);
  }
  if (record.type === "childList" && !textPatches) {
    return element.closest("[data-timeline-root]") === null;
  }
  return true;
}

export function useBackdropLayout(
  tokens: ThemeTokens,
  floors: ReturnType<typeof glassFloors>,
): BackdropLayout {
  const [layout, setLayout] = useState<BackdropLayout>(EMPTY_LAYOUT);

  useEffect(() => {
    let frame = 0;
    let waiting: ReturnType<typeof setTimeout> | null = null;
    let settle: ReturnType<typeof setTimeout> | null = null;
    let lastRun = -Infinity;
    // The last measure was of a new-thread screen, whose patches hug its text.
    let draftPatches = false;
    let observerInitialized = false;
    let watchingTextPatchScreen = false;
    const observed = new Set<Element>();

    const syncTextPatchObservers = (nextWatching: boolean) => {
      if (observerInitialized && nextWatching === watchingTextPatchScreen) return;
      const wasWatching = watchingTextPatchScreen;
      watchingTextPatchScreen = nextWatching;
      if (observerInitialized) {
        mutationObserver.disconnect();
      }
      observerInitialized = true;
      mutationObserver.observe(document.body, {
        childList: true,
        subtree: true,
        // Text that changes in place (a project renamed elsewhere) can outgrow
        // its patch without resizing anything that is watched; only needed on
        // screens whose zones hug individual text blocks.
        characterData: nextWatching,
        attributes: true,
        attributeFilter: [
          "data-state",
          "data-sidebar-state",
          "data-draft-stacked",
          "data-chat-composer-mobile-collapsed",
          "hidden",
        ],
      });
      if (nextWatching && !wasWatching) {
        // The new-thread screen scrolls as one, carrying its patch with it.
        document.addEventListener("scroll", schedule, { capture: true, passive: true });
        // Text that rises into place (the home screen's) settles where its patch belongs.
        document.addEventListener("animationend", schedule);
      } else if (!nextWatching && wasWatching) {
        document.removeEventListener("scroll", schedule, { capture: true });
        document.removeEventListener("animationend", schedule);
      }
    };

    const measure = () => {
      frame = 0;
      lastRun = performance.now();
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      const measured = measureBackdropZones(document, viewport, tokens, floors);
      const next = { ...measured, artCovered: opaqueGlassCovers(measured.zones, viewport) };
      draftPatches = document.querySelector(DRAFT_SCREEN_SELECTOR) !== null;
      syncTextPatchObservers(
        draftPatches || document.querySelector(TEXT_PATCH_SCREEN_SELECTOR) !== null,
      );
      setLayout((previous) =>
        previous.artShown === next.artShown &&
        previous.artCovered === next.artCovered &&
        sameBackdropZones(previous.zones, next.zones)
          ? previous
          : next,
      );
      // Watch the boxes the zones come from; only new ones, since observing
      // reports each element once.
      const current = new Set(document.querySelectorAll(MEASURED_SELECTORS));
      for (const element of observed) {
        if (!current.has(element)) {
          resizeObserver.unobserve(element);
          observed.delete(element);
        }
      }
      for (const element of current) {
        if (!observed.has(element)) {
          resizeObserver.observe(element);
          observed.add(element);
        }
      }
    };
    const run = () => {
      if (frame === 0) frame = requestAnimationFrame(measure);
    };
    const schedule = () => {
      if (settle !== null) clearTimeout(settle);
      settle = setTimeout(() => {
        settle = null;
        run();
      }, ZONE_SETTLE_MS);
      if (frame !== 0) return;
      // The first message of a new thread: the screen's text patches give way
      // to the reading column at once, not after the wait, so the message
      // never shows between patches made for the screen before it.
      const leftDraft = draftPatches && document.querySelector(DRAFT_SCREEN_SELECTOR) === null;
      if (leftDraft && waiting !== null) {
        clearTimeout(waiting);
        waiting = null;
      }
      if (waiting !== null) return;
      const wait = ZONE_MIN_INTERVAL_MS - (performance.now() - lastRun);
      if (wait <= 0 || leftDraft) {
        run();
        return;
      }
      waiting = setTimeout(() => {
        waiting = null;
        run();
      }, wait);
    };

    const resizeObserver = new ResizeObserver(schedule);
    const mutationObserver = new MutationObserver((records) => {
      if (records.some((record) => recordAffectsBackdropLayout(record, watchingTextPatchScreen))) {
        schedule();
      }
    });
    window.addEventListener("resize", schedule);
    // A phone's keyboard shrinks and pans the visible page without resizing the window.
    window.visualViewport?.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("scroll", schedule);
    measure();
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      if (waiting !== null) clearTimeout(waiting);
      if (settle !== null) clearTimeout(settle);
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      window.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("scroll", schedule);
      document.removeEventListener("scroll", schedule, { capture: true });
      document.removeEventListener("animationend", schedule);
    };
  }, [tokens, floors]);

  return layout;
}

// ---------------------------------------------------------------------------
// Conditions

function useDocumentVisible(): boolean {
  return useSyncExternalStore(
    (listener) => {
      document.addEventListener("visibilitychange", listener);
      return () => document.removeEventListener("visibilitychange", listener);
    },
    () => document.visibilityState === "visible",
  );
}

/**
 * The window is the one in front (the art runs at the theme's own rate). In
 * the desktop app the window answers for itself: focus moving into a browser
 * panel is still this window, not another app (pageAttention.ts).
 */
function useWindowFocused(): boolean {
  return useSyncExternalStore(onPageAttentionChange, isPageAttended);
}

const WAKE_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const;

export interface BackdropAttentionState {
  readonly hold: boolean;
  readonly idle: boolean;
}

/**
 * Holds and pauses the live backdrop when the user stops interacting with this
 * window, regardless of background or remote Fleet agent activity:
 * - Focused: pauses after `IDLE_AFTER_MS` (2 min) of inactivity, counting both
 *   host-page input and desktop system idle (for embedded `<webview>` browser
 *   panels) via `pageAttention.ts`.
 * - Unfocused (behind or beside another app): keeps running smoothly during a
 *   `UNFOCUSED_HOLD_MS` (1.5 s) grace window so Spotlight or quick Cmd-Tab
 *   switches do not freeze it, then enters warm `hold` (stops ticks while
 *   keeping the worker alive for instant exact-spot resume), and finally
 *   transitions to `idle` at `UNFOCUSED_PAUSE_MS` (30 s from blur) to shut
 *   down the worker and free memory.
 */
export function useBackdropAttentionState(focused: boolean): BackdropAttentionState {
  const [state, setState] = useState<{
    readonly focused: boolean;
    readonly hold: boolean;
    readonly idle: boolean;
  }>({ focused, hold: false, idle: false });
  // Reconcile focus transitions during render so a quick blur -> refocus round
  // trip never resurrects a stale focused-idle or held state, and blurring an
  // already-idle window stays paused instead of briefly waking.
  const effectiveHold = state.focused === focused ? state.hold : false;
  const effectiveIdle = state.focused === focused ? state.idle : focused ? false : state.idle;
  if (state.focused !== focused) {
    setState({ focused, hold: effectiveHold, idle: effectiveIdle });
  }
  const activeSinceRef = useRef(0);
  const checkEpochRef = useRef(0);

  useEffect(() => {
    if (!focused) {
      // Measure both thresholds from blur. An already-idle window stays paused
      // and never regresses back to `hold`.
      const holdTimer = setTimeout(() => {
        setState((prev) =>
          prev.focused || prev.idle || prev.hold
            ? prev
            : { focused: false, hold: true, idle: false },
        );
      }, UNFOCUSED_HOLD_MS);
      const pauseTimer = setTimeout(() => {
        setState((prev) =>
          prev.focused || prev.idle ? prev : { focused: false, hold: false, idle: true },
        );
      }, UNFOCUSED_PAUSE_MS);
      return () => {
        clearTimeout(holdTimer);
        clearTimeout(pauseTimer);
      };
    }
    let cancelled = false;
    checkEpochRef.current += 1;
    activeSinceRef.current = Date.now();
    const readHostIdleMs = () =>
      Math.min(pageIdleMs(), Math.max(0, Date.now() - activeSinceRef.current));
    const checkLocalIdle = () => {
      if (readHostIdleMs() < IDLE_AFTER_MS) {
        setState((prev) =>
          prev.focused && !prev.idle && !prev.hold
            ? prev
            : { focused: true, hold: false, idle: false },
        );
        return;
      }
      const readSystemIdle = window.desktopBridge?.getSystemIdleMs;
      if (!readSystemIdle) {
        setState((prev) =>
          prev.focused && prev.idle && !prev.hold
            ? prev
            : { focused: true, hold: false, idle: true },
        );
        return;
      }
      const epoch = checkEpochRef.current;
      void readSystemIdle().then(
        (systemIdleMs) => {
          if (cancelled || epoch !== checkEpochRef.current) return;
          if (Number.isFinite(systemIdleMs) && systemIdleMs >= 0 && systemIdleMs < IDLE_AFTER_MS) {
            activeSinceRef.current = Math.max(activeSinceRef.current, Date.now() - systemIdleMs);
            setState((prev) =>
              prev.focused && !prev.idle && !prev.hold
                ? prev
                : { focused: true, hold: false, idle: false },
            );
            return;
          }
          const nextIdle = readHostIdleMs() >= IDLE_AFTER_MS;
          setState((prev) =>
            prev.focused && prev.idle === nextIdle && !prev.hold
              ? prev
              : { focused: true, hold: false, idle: nextIdle },
          );
        },
        () => {
          if (cancelled || epoch !== checkEpochRef.current) return;
          const nextIdle = readHostIdleMs() >= IDLE_AFTER_MS;
          setState((prev) =>
            prev.focused && prev.idle === nextIdle && !prev.hold
              ? prev
              : { focused: true, hold: false, idle: nextIdle },
          );
        },
      );
    };
    const stopUse = onPageUseChange(checkLocalIdle);
    const timer = setInterval(checkLocalIdle, IDLE_CHECK_MS);
    return () => {
      cancelled = true;
      stopUse();
      clearInterval(timer);
    };
  }, [focused]);

  // While paused on a focused window, attach one-shot wake listeners so the
  // first mouse move or keypress resumes immediately without keeping hot
  // `pointermove` listeners attached during normal active use.
  useEffect(() => {
    if (!focused || !effectiveIdle) return;
    const wake = () => {
      checkEpochRef.current += 1;
      activeSinceRef.current = Date.now();
      setState({ focused: true, hold: false, idle: false });
    };
    const options = { capture: true, passive: true, once: true } as const;
    for (const type of WAKE_EVENTS) document.addEventListener(type, wake, options);
    return () => {
      for (const type of WAKE_EVENTS) document.removeEventListener(type, wake, options);
    };
  }, [focused, effectiveIdle]);

  return { hold: effectiveHold, idle: effectiveIdle };
}

/** Whether the live backdrop has transitioned into full worker-shutdown idle. */
export function useBackdropIdle(focused: boolean): boolean {
  return useBackdropAttentionState(focused).idle;
}

const UNKNOWN_POWER: DesktopPowerState = {
  power: "unknown",
  thermal: "unknown",
  speedLimited: false,
};

interface BatteryManagerLike extends EventTarget {
  readonly charging: boolean;
}

function usePowerState(): DesktopPowerState {
  const [state, setState] = useState<DesktopPowerState>(UNKNOWN_POWER);
  useEffect(() => {
    let cancelled = false;
    const bridge = window.desktopBridge;
    if (bridge?.getPowerState) {
      void bridge.getPowerState().then(
        (next) => {
          if (!cancelled) setState(next);
        },
        () => {},
      );
      const stop = bridge.onPowerStateChange?.((next) => setState(next));
      return () => {
        cancelled = true;
        stop?.();
      };
    }
    const getBattery = (navigator as Navigator & { getBattery?: () => Promise<BatteryManagerLike> })
      .getBattery;
    if (typeof getBattery !== "function") return;
    let battery: BatteryManagerLike | null = null;
    const read = () => {
      if (battery && !cancelled) {
        setState({ ...UNKNOWN_POWER, power: battery.charging ? "ac" : "battery" });
      }
    };
    void getBattery.call(navigator).then(
      (manager) => {
        if (cancelled) return;
        battery = manager;
        manager.addEventListener("chargingchange", read);
        read();
      },
      () => {},
    );
    return () => {
      cancelled = true;
      battery?.removeEventListener("chargingchange", read);
    };
  }, []);
  return state;
}

export function useBackdropConditions(input: {
  readonly motionSetting: "live" | "still";
  readonly tooHeavy: boolean;
  readonly slowdown: number;
  readonly artShown: boolean;
  readonly artCovered: boolean;
  /** Phones never animate the art (battery): one frame, drawn for the phone's screen. */
  readonly phone: boolean;
}): BackdropConditions {
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const documentVisible = useDocumentVisible();
  const focused = useWindowFocused();
  const busy = useLayoutBusy();
  const { hold: unfocusedHold, idle } = useBackdropAttentionState(focused);
  const power = usePowerState();
  const motion =
    input.motionSetting === "still" || reducedMotion || input.tooHeavy || input.phone
      ? "still"
      : "live";
  // A lowered CPU speed limit stills the art like a serious thermal state does.
  const thermal =
    power.speedLimited &&
    (power.thermal === "nominal" || power.thermal === "fair" || power.thermal === "unknown")
      ? "serious"
      : power.thermal;
  const visible = documentVisible && input.artShown;
  // Keep running at full rate during the brief 1.5 s blur grace before holding
  // so losing focus never flashes a stutter before resting cleanly.
  const effectiveFocused = focused || (!unfocusedHold && !idle);
  // Art nobody can see holds too: the worker stays warm and the frame keeps
  // recompositing what the zones and the Glass slider change, so dragging
  // Glass up from Solid shows the art at once, where it left off.
  const hold = motion === "live" && (unfocusedHold || input.artCovered);
  const { slowdown } = input;
  return useMemo(
    () => ({
      motion,
      visible,
      busy,
      ...(hold ? { hold: true } : {}),
      idle,
      focused: effectiveFocused,
      power: power.power,
      thermal,
      slowdown,
    }),
    [motion, visible, busy, hold, idle, effectiveFocused, power.power, thermal, slowdown],
  );
}

// ---------------------------------------------------------------------------
// Activity

interface BackdropActivitySummary {
  readonly runningKeys: string;
  readonly working: number;
  readonly waiting: number;
}

const backdropActivitySummaryCache = new WeakMap<
  ReturnType<typeof selectSidebarThreadsAcrossEnvironments>,
  BackdropActivitySummary
>();

/**
 * Memoized by the sidebar thread array identity (which `selectSidebarThreadsAcrossEnvironments`
 * keeps stable across streaming text flushes) so high-frequency message deltas do not rescan,
 * filter, sort, and join every thread on every store notification.
 */
export function selectBackdropActivitySummary(state: AppState): BackdropActivitySummary {
  const threads = selectSidebarThreadsAcrossEnvironments(state);
  const cached = backdropActivitySummaryCache.get(threads);
  if (cached !== undefined) return cached;
  const running: string[] = [];
  let waiting = 0;
  for (const thread of threads) {
    if (isSidebarThreadRunning(thread)) {
      running.push(`${thread.environmentId}:${thread.id}`);
    }
    if (thread.hasPendingApprovals || thread.hasPendingUserInput) {
      waiting += 1;
    }
  }
  running.sort();
  const computed: BackdropActivitySummary = {
    runningKeys: running.join("|"),
    working: running.length,
    waiting,
  };
  backdropActivitySummaryCache.set(threads, computed);
  return computed;
}

/**
 * Agents working and waiting across every connected computer, and a pulse
 * that counts up whenever a thread stops working: the same running set the
 * desktop's Dock badge watches for finished work (routes/__root.tsx).
 */
function useBackdropActivity(): { activity: BackdropActivity; pulse: number } {
  const { runningKeys, working, waiting } = useStore(selectBackdropActivitySummary);
  const [pulse, setPulse] = useState(0);
  const previousRef = useRef(runningKeys);
  useEffect(() => {
    const previous = previousRef.current;
    previousRef.current = runningKeys;
    if (previous === runningKeys || previous === "") return;
    const now = new Set(runningKeys === "" ? [] : runningKeys.split("|"));
    if (previous.split("|").some((key) => !now.has(key))) setPulse((count) => count + 1);
  }, [runningKeys]);
  const activity = useMemo(() => ({ working, waiting }), [working, waiting]);
  return { activity, pulse };
}
