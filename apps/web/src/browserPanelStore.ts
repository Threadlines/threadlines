/**
 * Zustand store for the in-app browser panel, keyed by scoped thread identity.
 *
 * Tabs belong to a thread because what you are looking at belongs to the work
 * you are doing: opening a second thread should not inherit the first one's
 * pages. The split ratio is deliberately *not* per-thread -- it is a window
 * preference, and having the columns jump width when you switch threads would
 * be worse than having one ratio you set once.
 */

import { scopedThreadKey } from "@threadlines/client-runtime";
import { type ScopedThreadRef } from "@threadlines/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { RESPONSIVE_VIEWPORT, type BrowserViewport } from "./components/browser/pageSizes";
import { rememberVisit, type VisitedUrl } from "./components/browser/urlCompletion";
import { getClientSettings } from "./hooks/useSettings";

import { resolveStorage } from "./lib/storage";

/** Follows the app unless deliberately overridden for the page under test. */
export type BrowserAppearance = "system" | "light" | "dark";

export interface BrowserTab {
  id: string;
  /** The address loaded, or null for a tab that has not been pointed anywhere. */
  url: string | null;
  /** The page's own title, used as the tab label once it has one. */
  title: string | null;
  /** The page's favicon, shown in the tab strip; null falls back to a globe. */
  faviconUrl: string | null;
  /** Per-tab, because the viewport belongs to the thing you are looking at. */
  viewport: BrowserViewport;
  zoomFactor: number;
  /** The tab whose page opened this one, for a tab a page opened. */
  openerTabId?: string;
  /** Private in-memory session tab: never persisted to localStorage or history. */
  ephemeral?: boolean;
  /** Shared in-memory session key for a private tab and child tabs it opens. */
  ephemeralSessionId?: string;
}

export interface ThreadBrowserState {
  open: boolean;
  tabs: BrowserTab[];
  activeTabId: string;
}

export interface ThreadBrowserOwnership {
  /** Who caused the currently open panel to appear. Runtime-only. */
  openedBy: "user" | "agent" | null;
  /** Once true, the agent must stop treating the panel as its private workspace. */
  userControlled: boolean;
  /** Tab id to the agent that created (or inherited) it. Runtime-only. */
  agentOwnerByTabId: Readonly<Record<string, string>>;
}

const BROWSER_PANEL_STORAGE_KEY = "threadlines:browser-panel:v2";

/**
 * Fraction of the split occupied by the chat column. Clamped rather than free:
 * either pane below roughly a third stops being usable, and a browser squeezed
 * to a sliver is worse than a closed one.
 */
export const BROWSER_SPLIT_MIN_CHAT_FRACTION = 0.3;
export const BROWSER_SPLIT_MAX_CHAT_FRACTION = 0.7;
export const DEFAULT_BROWSER_SPLIT_CHAT_FRACTION = 0.5;

let tabSequence = 0;
function nextTabId(): string {
  tabSequence += 1;
  return `tab-${Date.now().toString(36)}-${tabSequence}`;
}

/**
 * The size a new tab opens at: the one chosen in Settings or the size menu.
 * Read when the tab is made, so changing it leaves open tabs as they are.
 */
function newTabViewport(): BrowserViewport {
  return getClientSettings().browserNewTabSize ?? RESPONSIVE_VIEWPORT;
}

export function makeBrowserTab(): BrowserTab {
  return {
    id: nextTabId(),
    url: null,
    title: null,
    faviconUrl: null,
    viewport: newTabViewport(),
    zoomFactor: 1,
  };
}

/**
 * The state a thread has before it has any of its own.
 *
 * A single frozen value rather than a freshly built one: selectors run on every
 * render, and returning a new object each time makes the store look like it
 * changed on every read -- React then re-renders forever. It also keeps the
 * first tab's id stable, so the tab does not remount the moment the thread
 * gains real state.
 */
const DEFAULT_TAB: BrowserTab = Object.freeze({
  id: "tab-initial",
  url: null,
  title: null,
  faviconUrl: null,
  viewport: RESPONSIVE_VIEWPORT,
  zoomFactor: 1,
});

const DEFAULT_THREAD_STATE: ThreadBrowserState = Object.freeze({
  open: false,
  tabs: [DEFAULT_TAB],
  activeTabId: DEFAULT_TAB.id,
});

/**
 * What a thread's browser is the first time it is written down: the default
 * state, its blank tab at the size new tabs open at. Keeps the default tab's
 * id, so the tab a selector has been showing is the same one.
 */
function initialThreadState(): ThreadBrowserState {
  const viewport = newTabViewport();
  return viewport === RESPONSIVE_VIEWPORT
    ? DEFAULT_THREAD_STATE
    : { ...DEFAULT_THREAD_STATE, tabs: [{ ...DEFAULT_TAB, viewport }] };
}

const EMPTY_THREAD_STATE: ThreadBrowserState = Object.freeze({
  open: false,
  tabs: [],
  activeTabId: "",
});

const EMPTY_BROWSER_OWNERSHIP: ThreadBrowserOwnership = Object.freeze({
  openedBy: null,
  userControlled: false,
  agentOwnerByTabId: {},
});

/** Chrome's range, so the familiar steps land on familiar numbers. */
export const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const;

export function clampZoomFactor(factor: number): number {
  if (!Number.isFinite(factor)) {
    return 1;
  }
  return Math.min(2, Math.max(0.5, factor));
}

/** The next step up or down, so zooming lands on round values rather than drifting. */
export function steppedZoom(current: number, direction: 1 | -1): number {
  const steps = direction === 1 ? ZOOM_STEPS : ZOOM_STEPS.toReversed();
  const next = steps.find((step) =>
    direction === 1 ? step > current + 0.001 : step < current - 0.001,
  );
  return next ?? clampZoomFactor(current);
}

export function clampBrowserSplitFraction(fraction: number): number {
  if (!Number.isFinite(fraction)) {
    return DEFAULT_BROWSER_SPLIT_CHAT_FRACTION;
  }
  return Math.min(
    BROWSER_SPLIT_MAX_CHAT_FRACTION,
    Math.max(BROWSER_SPLIT_MIN_CHAT_FRACTION, fraction),
  );
}

/**
 * Which tab to select when the active one closes.
 *
 * The neighbour to the right, falling back to the left at the end of the strip:
 * closing several in a row then walks along rather than jumping to an end.
 */
export function nextActiveTabId(
  tabs: readonly BrowserTab[],
  closedId: string,
  activeId: string,
): string | null {
  const remaining = tabs.filter((tab) => tab.id !== closedId);
  if (remaining.length === 0) {
    return null;
  }
  if (closedId !== activeId) {
    return activeId;
  }
  const closedIndex = tabs.findIndex((tab) => tab.id === closedId);
  return (remaining[closedIndex] ?? remaining[remaining.length - 1])!.id;
}

/**
 * The live `<webview>` elements, by thread and tab.
 *
 * Deliberately not in the store's state: these are DOM nodes, they change on
 * every tab mount, and nothing renders from them -- the automation host is the
 * only caller, and it wants the current element rather than a re-render. Kept
 * here rather than in the panel because the host now outlives the panel.
 */
export interface PreviewWebviewHandle {
  getWebContentsId: () => number;
  loadURL: (url: string) => Promise<void>;
  getBoundingClientRect: () => DOMRect;
}

/**
 * A <webview> rejects imperative calls until its guest has attached and fired
 * dom-ready. Navigation still happens: `src` is bound to the tab's url, so a
 * tab created and immediately pointed somewhere loads from the attribute once
 * it is ready. This helper keeps that race from surfacing as an error.
 */
export function callWhenReady<T>(action: () => T): T | null {
  try {
    return action();
  } catch {
    return null;
  }
}

const webviewRegistry = new Map<string, PreviewWebviewHandle>();
const webviewListeners = new Set<() => void>();

function webviewKey(threadRef: ScopedThreadRef, tabId: string): string {
  return `${scopedThreadKey(threadRef)}::${tabId}`;
}

export function registerPreviewWebview(
  threadRef: ScopedThreadRef,
  tabId: string,
  element: PreviewWebviewHandle | null,
): void {
  const key = webviewKey(threadRef, tabId);
  if (element === null) {
    webviewRegistry.delete(key);
  } else {
    webviewRegistry.set(key, element);
  }
  for (const listener of webviewListeners) {
    listener();
  }
}

export function getPreviewWebview(
  threadRef: ScopedThreadRef,
  tabId: string,
): PreviewWebviewHandle | null {
  return webviewRegistry.get(webviewKey(threadRef, tabId)) ?? null;
}

export function subscribePreviewWebviews(listener: () => void): () => void {
  webviewListeners.add(listener);
  return () => {
    webviewListeners.delete(listener);
  };
}

/** Test seam: the registry outlives any one component, so tests clear it. */
export function resetPreviewWebviewsForTests(): void {
  webviewRegistry.clear();
  webviewListeners.clear();
}

/**
 * Waits for a page to exist, for as long as it is worth waiting.
 *
 * Opening the panel is not instant: the element mounts, attaches, and only then
 * has a webContents to drive. The agent's call arrives before all of that, so
 * it waits here rather than being told there is no browser -- but it waits
 * against a cap well under the broker's own timeout, so a panel that never
 * comes up answers the agent instead of hanging it.
 */
export async function waitForPreviewWebview<T>(input: {
  readonly resolve: () => T | null;
  readonly subscribe: (listener: () => void) => () => void;
  readonly timeoutMs: number;
  readonly setTimeoutFn?: typeof globalThis.setTimeout;
  readonly clearTimeoutFn?: typeof globalThis.clearTimeout;
}): Promise<T | null> {
  const immediate = input.resolve();
  if (immediate !== null) {
    return immediate;
  }
  const setTimeoutFn = input.setTimeoutFn ?? globalThis.setTimeout;
  const clearTimeoutFn = input.clearTimeoutFn ?? globalThis.clearTimeout;

  return await new Promise<T | null>((resolvePromise) => {
    let settled = false;
    const finish = (value: T | null) => {
      if (settled) return;
      settled = true;
      clearTimeoutFn(timer);
      unsubscribe();
      resolvePromise(value);
    };
    const unsubscribe = input.subscribe(() => {
      const candidate = input.resolve();
      if (candidate !== null) {
        finish(candidate);
      }
    });
    const timer = setTimeoutFn(() => finish(null), input.timeoutMs);
    // Racing the subscription: registration may have landed between the first
    // check and the listener going on.
    const late = input.resolve();
    if (late !== null) {
      finish(late);
    }
  });
}

/** How long an agent's call waits for the panel it just opened to have a page. */
export const PREVIEW_WEBVIEW_WAIT_MS = 5_000;

/**
 * What the agent is doing in a thread's browser.
 *
 * In the store rather than in the panel because the host that produces it now
 * outlives the panel that draws it: an agent can act on a page while the panel
 * is closed, and when it opens the panel has to already know where the pointer
 * went and which tab is the agent's.
 */
export interface ThreadBrowserPerAgentState {
  readonly tabId: string | null;
  readonly label?: string | undefined;
  readonly activity: {
    readonly phase: "running" | "done";
    readonly verb: string;
    readonly detail: string | null;
    readonly sequence: number;
  } | null;
}

export interface ThreadBrowserAgentState {
  /** The tab the most recent agent pinned itself to; null until it acts. */
  tabId: string | null;
  /** Per-agent pin, label, and activity for multi-agent rooms. */
  agentsById?: Readonly<Record<string, ThreadBrowserPerAgentState>>;
  /**
   * Where an agent last touched each tab's page; `sequence` says which action
   * it was. Kept by tab because a point is a place on one page: the agent
   * turning to another tab, or a second agent working in one, leaves it where
   * it is. A tab nothing has touched has no entry.
   */
  pointByTabId: Record<string, ThreadBrowserAgentPoint>;
  activity: {
    phase: "running" | "done";
    verb: string;
    detail: string | null;
    sequence: number;
  } | null;
}

export interface ThreadBrowserAgentPoint {
  x: number;
  y: number;
  /** Where a drag began, when this point is the end of one. */
  from?: { x: number; y: number };
  /**
   * The address the tab was at when the agent acted. The point is a place on
   * that page, so it is out of date once the tab is anywhere else, whichever
   * of the two the panel hears about first.
   */
  pageUrl: string | null;
  sequence: number;
}

export const EMPTY_AGENT_STATE: ThreadBrowserAgentState = Object.freeze({
  tabId: null,
  agentsById: Object.freeze({}),
  pointByTabId: Object.freeze({}),
  activity: null,
});

/**
 * Numbers every touch an agent makes. Never handed out twice, not even after a
 * tab's point has been cleared: the pointer tells an action it has already
 * shown from one that just happened by this number alone.
 */
let lastAgentPointSequence = 0;

/**
 * A site something tried to reach that this project has not approved.
 *
 * Queued per thread and shown one at a time, oldest first: two agents (or an
 * agent and a page) can each be waiting on a different site, and a second
 * question must not wipe out the first. Deliberately not persisted: it is a
 * question being asked right now, and a question that survived a restart would
 * be asked about a page nobody is looking at any more.
 */
export interface PendingBrowserApproval {
  /** Identifies this question among the thread's queue. */
  readonly id: string;
  /**
   * An agent's request is waiting on the answer and will load the page itself
   * once allowed, so answering only has to tell it. Without a waiter (a page's
   * own navigation, or a server too old to wait), allowing loads the page here.
   */
  readonly waiting: boolean;
  readonly host: string;
  /** The address to load once allowed, so the answer is the page, not a retry. */
  readonly url: string;
  /**
   * Who asked. The agent's `navigate` is one source; a page taking itself
   * somewhere -- a redirect, a link -- is the other, and the prompt must not
   * pin a page's navigation on the agent.
   */
  readonly source: "agent" | "page";
  /** The site whose page navigated, when the source is a page and it had one. */
  readonly fromHost: string | null;
  /**
   * The tab the blocked navigation happened in: the page's own tab, or the
   * agent's for its requests. Allowing resumes there: the user may have been
   * browsing that tab themselves, and their page appearing in the agent's tab
   * would be the mix-up this exists to avoid.
   */
  readonly tabId: string | null;
  /**
   * Set when the page asked for a new tab rather than to go somewhere itself.
   * Allowing opens that tab beside `tabId` -- behind it, if the page asked for
   * that -- instead of loading the site over the page that asked.
   */
  readonly newTab?: { readonly background: boolean } | undefined;
  /**
   * Set when the question is about a certificate rather than a site: a page
   * on the user's own machine or network whose certificate the system does
   * not trust. Allowing trusts this one certificate for the project and loads
   * the page again.
   */
  readonly certificate?: { readonly fingerprint: string } | undefined;
}

interface BrowserPanelStoreState {
  browserStateByThreadKey: Record<string, ThreadBrowserState>;
  agentStateByThreadKey: Record<string, ThreadBrowserAgentState>;
  browserOwnershipByThreadKey: Record<string, ThreadBrowserOwnership>;
  pendingApprovalsByThreadKey: Record<string, ReadonlyArray<PendingBrowserApproval>>;
  splitChatFraction: number;
  /** Hides the chat so the page gets the whole centre; the split is remembered. */
  expanded: boolean;
  /**
   * The device row is off by default. Sizing is an occasional task, and a
   * permanent control for it costs toolbar width on every page you ever look
   * at, which is the wrong trade for something used a few times a session.
   */
  deviceToolbarOpen: boolean;
  appearance: BrowserAppearance;
  setBrowserOpen: (threadRef: ScopedThreadRef, open: boolean) => void;
  openBrowserForAgent: (threadRef: ScopedThreadRef, agentId: string) => void;
  toggleBrowserOpen: (threadRef: ScopedThreadRef) => void;
  openTab: (
    threadRef: ScopedThreadRef,
    activate?: boolean,
    options?: { readonly ephemeral?: boolean | undefined },
  ) => string;
  /**
   * A new tab that already knows where it is going.
   *
   * Separate from `openTab` + `setTabUrl` because the tab's `<webview>` fixes
   * its source at mount: created blank and pointed afterwards, the page would
   * need an imperative load that cannot happen until the element attaches.
   */
  openTabWithUrl: (threadRef: ScopedThreadRef, url: string, activate?: boolean) => string;
  /**
   * A tab a page opened: a `target="_blank"` link, `window.open`, a Cmd-click.
   *
   * It goes right after its opener, behind any tabs the opener already
   * opened (and the tabs those opened), so links Cmd-clicked in a row line up
   * in the order they were clicked. A tab opened by an agent's tab belongs to
   * the same agent, so the agent can close what its clicks opened. With no
   * opener left it goes last.
   */
  openTabFromPage: (
    threadRef: ScopedThreadRef,
    input: { openerTabId: string | null; url: string; activate: boolean },
  ) => string;
  closeTab: (threadRef: ScopedThreadRef, tabId: string) => void;
  openAgentTab: (
    threadRef: ScopedThreadRef,
    agentId: string,
    input: { url?: string | null; background?: boolean | undefined },
  ) => string;
  closeAgentTab: (
    threadRef: ScopedThreadRef,
    agentId: string,
    tabId: string,
  ) => { closed: boolean; panelOpen: boolean };
  markBrowserUserControlled: (threadRef: ScopedThreadRef) => void;
  selectTab: (threadRef: ScopedThreadRef, tabId: string) => void;
  setTabUrl: (threadRef: ScopedThreadRef, tabId: string, url: string) => void;
  /**
   * Every address this browser has been to, for finishing what you type.
   *
   * Deliberately not per thread. You visit the same handful of sites whatever
   * you happen to be working on, and history that resets with the conversation
   * would never learn anything.
   */
  visitedUrls: ReadonlyArray<VisitedUrl>;
  setTabTitle: (threadRef: ScopedThreadRef, tabId: string, title: string) => void;
  setTabFavicon: (threadRef: ScopedThreadRef, tabId: string, faviconUrl: string | null) => void;
  setTabViewport: (threadRef: ScopedThreadRef, tabId: string, viewport: BrowserViewport) => void;
  setTabZoom: (threadRef: ScopedThreadRef, tabId: string, zoomFactor: number) => void;
  toggleDeviceToolbar: () => void;
  setAppearance: (appearance: BrowserAppearance) => void;
  setAgentTab: (
    threadRef: ScopedThreadRef,
    tabId: string | null,
    agent?: { readonly agentId: string; readonly label?: string | undefined },
  ) => void;
  setAgentPoint: (
    threadRef: ScopedThreadRef,
    tabId: string,
    point: Omit<ThreadBrowserAgentPoint, "sequence">,
  ) => void;
  /**
   * Takes the agent's point off a tab whose page it no longer describes. With
   * a `sequence`, only if that is still the action there: one made while the
   * old one was on its way out stays.
   */
  clearAgentPoint: (threadRef: ScopedThreadRef, tabId: string, sequence?: number) => void;
  setAgentActivity: (
    threadRef: ScopedThreadRef,
    activity: ThreadBrowserAgentState["activity"],
    agent?: { readonly agentId: string; readonly label?: string | undefined },
  ) => void;
  /**
   * Adds a question to the thread's queue. A page that keeps trying the same
   * blocked site from the same tab replaces its earlier question rather than
   * stacking copies of it.
   */
  enqueueBrowserApproval: (threadRef: ScopedThreadRef, approval: PendingBrowserApproval) => void;
  removeBrowserApproval: (threadRef: ScopedThreadRef, approvalId: string) => void;
  setSplitChatFraction: (fraction: number) => void;
  toggleExpanded: () => void;
}

function updateThread(
  state: BrowserPanelStoreState,
  threadRef: ScopedThreadRef,
  update: (current: ThreadBrowserState) => ThreadBrowserState,
): Pick<BrowserPanelStoreState, "browserStateByThreadKey"> {
  const key = scopedThreadKey(threadRef);
  const current = state.browserStateByThreadKey[key] ?? initialThreadState();
  return {
    browserStateByThreadKey: { ...state.browserStateByThreadKey, [key]: update(current) },
  };
}

function updateAgentState(
  state: BrowserPanelStoreState,
  threadRef: ScopedThreadRef,
  update: (current: ThreadBrowserAgentState) => ThreadBrowserAgentState,
): Pick<BrowserPanelStoreState, "agentStateByThreadKey"> {
  const key = scopedThreadKey(threadRef);
  const current = state.agentStateByThreadKey[key] ?? EMPTY_AGENT_STATE;
  return { agentStateByThreadKey: { ...state.agentStateByThreadKey, [key]: update(current) } };
}

function updateOwnership(
  state: BrowserPanelStoreState,
  threadRef: ScopedThreadRef,
  update: (current: ThreadBrowserOwnership) => ThreadBrowserOwnership,
): Pick<BrowserPanelStoreState, "browserOwnershipByThreadKey"> {
  const key = scopedThreadKey(threadRef);
  const current = state.browserOwnershipByThreadKey[key] ?? EMPTY_BROWSER_OWNERSHIP;
  return {
    browserOwnershipByThreadKey: { ...state.browserOwnershipByThreadKey, [key]: update(current) },
  };
}

function updateTab(
  current: ThreadBrowserState,
  tabId: string,
  patch: Partial<BrowserTab>,
): ThreadBrowserState {
  return {
    ...current,
    tabs: current.tabs.map((tab) => (tab.id === tabId ? { ...tab, ...patch } : tab)),
  };
}

function assignAgentOwner(
  ownership: ThreadBrowserOwnership,
  tabId: string,
  agentId: string,
): ThreadBrowserOwnership {
  return {
    ...ownership,
    agentOwnerByTabId: { ...ownership.agentOwnerByTabId, [tabId]: agentId },
  };
}

function removeAgentOwner(
  ownership: ThreadBrowserOwnership,
  tabId: string,
): ThreadBrowserOwnership {
  const { [tabId]: _removed, ...agentOwnerByTabId } = ownership.agentOwnerByTabId;
  return {
    ...ownership,
    agentOwnerByTabId,
  };
}

/**
 * Whether the agent's first tab may take the place of the blank one the panel
 * opened with: only while the agent opened the panel and the user has not
 * touched it, so a blank tab the user made is never swapped out from under them.
 */
function mayReplaceBlankTab(ownership: ThreadBrowserOwnership): boolean {
  return ownership.openedBy === "agent" && !ownership.userControlled;
}

/**
 * The thread's questions without those about a tab that just closed: the
 * navigation they ask about can no longer happen, and leaving one at the front
 * of the queue would hold every question behind it. An agent waiting on one is
 * told by `waitForBrowserApproval`, which watches for exactly this.
 */
function withoutApprovalsForTab(
  state: BrowserPanelStoreState,
  threadRef: ScopedThreadRef,
  tabId: string,
): Pick<BrowserPanelStoreState, "pendingApprovalsByThreadKey"> {
  const key = scopedThreadKey(threadRef);
  const queue = state.pendingApprovalsByThreadKey[key] ?? [];
  if (!queue.some((entry) => entry.tabId === tabId)) {
    return { pendingApprovalsByThreadKey: state.pendingApprovalsByThreadKey };
  }
  const { [key]: _removed, ...others } = state.pendingApprovalsByThreadKey;
  const next = queue.filter((entry) => entry.tabId !== tabId);
  return { pendingApprovalsByThreadKey: next.length === 0 ? others : { ...others, [key]: next } };
}

/** Whether `tab` was opened by `openerTabId`'s page, directly or through tabs it opened. */
function opensFrom(
  tab: BrowserTab | undefined,
  openerTabId: string,
  tabs: ReadonlyArray<BrowserTab>,
): boolean {
  const seen = new Set<string>();
  let parent = tab?.openerTabId;
  while (parent !== undefined && !seen.has(parent)) {
    if (parent === openerTabId) return true;
    seen.add(parent);
    const parentId = parent;
    parent = tabs.find((entry) => entry.id === parentId)?.openerTabId;
  }
  return false;
}

function isOnlyEmptyTab(state: ThreadBrowserState): boolean {
  return (
    state.tabs.length === 1 &&
    state.activeTabId === state.tabs[0]?.id &&
    state.tabs[0]?.url === null
  );
}

export const useBrowserPanelStore = create<BrowserPanelStoreState>()(
  persist(
    (set, get) => ({
      browserStateByThreadKey: {},
      agentStateByThreadKey: {},
      browserOwnershipByThreadKey: {},
      pendingApprovalsByThreadKey: {},
      splitChatFraction: DEFAULT_BROWSER_SPLIT_CHAT_FRACTION,
      expanded: false,
      deviceToolbarOpen: false,
      appearance: "system",
      setBrowserOpen: (threadRef, open) =>
        set((state) => ({
          ...updateThread(state, threadRef, (current) => ({ ...current, open })),
          ...updateOwnership(state, threadRef, () =>
            open
              ? {
                  openedBy: "user",
                  userControlled: true,
                  agentOwnerByTabId:
                    state.browserOwnershipByThreadKey[scopedThreadKey(threadRef)]
                      ?.agentOwnerByTabId ?? {},
                }
              : EMPTY_BROWSER_OWNERSHIP,
          ),
        })),
      openBrowserForAgent: (threadRef, agentId) =>
        set((state) => {
          const key = scopedThreadKey(threadRef);
          const current = state.browserStateByThreadKey[key] ?? DEFAULT_THREAD_STATE;
          const ownership = state.browserOwnershipByThreadKey[key] ?? EMPTY_BROWSER_OWNERSHIP;
          return {
            ...updateThread(state, threadRef, (thread) => ({ ...thread, open: true })),
            ...updateOwnership(state, threadRef, () =>
              current.open
                ? ownership.openedBy === null
                  ? { ...ownership, openedBy: "user", userControlled: true }
                  : ownership
                : {
                    openedBy: "agent",
                    userControlled: false,
                    agentOwnerByTabId: isOnlyEmptyTab(current)
                      ? { [current.activeTabId]: agentId }
                      : {},
                  },
            ),
          };
        }),
      toggleBrowserOpen: (threadRef) =>
        set((state) => {
          const key = scopedThreadKey(threadRef);
          const current = state.browserStateByThreadKey[key] ?? initialThreadState();
          const nextOpen = !current.open;
          return {
            ...updateThread(state, threadRef, () => ({ ...current, open: nextOpen })),
            ...updateOwnership(state, threadRef, () =>
              nextOpen
                ? { openedBy: "user", userControlled: true, agentOwnerByTabId: {} }
                : EMPTY_BROWSER_OWNERSHIP,
            ),
          };
        }),
      openTab: (threadRef, activate = true, options) => {
        const base = makeBrowserTab();
        const tab: BrowserTab = {
          ...base,
          ...(options?.ephemeral === true ? { ephemeral: true, ephemeralSessionId: base.id } : {}),
        };
        set((state) =>
          updateThread(state, threadRef, (current) => {
            return {
              ...current,
              tabs: [...current.tabs, tab],
              activeTabId: activate ? tab.id : current.activeTabId,
            };
          }),
        );
        return tab.id;
      },
      openTabWithUrl: (threadRef, url, activate = true) => {
        const tab = { ...makeBrowserTab(), url };
        set((state) => ({
          ...updateThread(state, threadRef, (current) => {
            return {
              ...current,
              tabs: [...current.tabs, tab],
              activeTabId: activate ? tab.id : current.activeTabId,
            };
          }),
          visitedUrls: rememberVisit(state.visitedUrls, url, Date.now()),
        }));
        return tab.id;
      },
      openTabFromPage: (threadRef, { openerTabId, url, activate }) => {
        let createdTabId = "";
        set((state) => {
          const key = scopedThreadKey(threadRef);
          const existingThread = state.browserStateByThreadKey[key] ?? DEFAULT_THREAD_STATE;
          const opener =
            openerTabId === null
              ? undefined
              : existingThread.tabs.find((entry) => entry.id === openerTabId);
          const ephemeral = opener?.ephemeral === true;
          const ephemeralSessionId = ephemeral
            ? (opener?.ephemeralSessionId ?? opener?.id)
            : undefined;
          const tab: BrowserTab = {
            ...makeBrowserTab(),
            url,
            ...(openerTabId === null ? {} : { openerTabId }),
            ...(ephemeral
              ? {
                  ephemeral: true,
                  ...(ephemeralSessionId === undefined ? {} : { ephemeralSessionId }),
                }
              : {}),
          };
          createdTabId = tab.id;
          const owner =
            openerTabId === null
              ? undefined
              : state.browserOwnershipByThreadKey[key]?.agentOwnerByTabId[openerTabId];
          return {
            ...updateThread(state, threadRef, (current) => {
              const openerIndex = current.tabs.findIndex((entry) => entry.id === openerTabId);
              let at = current.tabs.length;
              if (openerIndex !== -1 && openerTabId !== null) {
                at = openerIndex + 1;
                while (opensFrom(current.tabs[at], openerTabId, current.tabs)) at += 1;
              }
              return {
                ...current,
                tabs: [...current.tabs.slice(0, at), tab, ...current.tabs.slice(at)],
                activeTabId: activate ? tab.id : current.activeTabId,
              };
            }),
            ...(owner === undefined
              ? {}
              : updateOwnership(state, threadRef, (current) =>
                  assignAgentOwner(current, tab.id, owner),
                )),
            visitedUrls: ephemeral
              ? state.visitedUrls
              : rememberVisit(state.visitedUrls, url, Date.now()),
          };
        });
        return createdTabId;
      },
      closeTab: (threadRef, tabId) =>
        set((state) => ({
          ...updateThread(state, threadRef, (current) => {
            const nextActive = nextActiveTabId(current.tabs, tabId, current.activeTabId);
            if (nextActive === null) {
              // Never leave the panel with no tab at all: closing the last one
              // resets to a blank tab rather than an empty frame.
              const replacement = makeBrowserTab();
              return { ...current, tabs: [replacement], activeTabId: replacement.id };
            }
            return {
              ...current,
              tabs: current.tabs.filter((tab) => tab.id !== tabId),
              activeTabId: nextActive,
            };
          }),
          ...updateOwnership(state, threadRef, (current) => removeAgentOwner(current, tabId)),
          ...withoutApprovalsForTab(state, threadRef, tabId),
        })),
      openAgentTab: (threadRef, agentId, input) => {
        const tab = { ...makeBrowserTab(), url: input.url ?? null };
        set((state) => {
          const key = scopedThreadKey(threadRef);
          const ownership = state.browserOwnershipByThreadKey[key] ?? EMPTY_BROWSER_OWNERSHIP;
          const replacingBlank =
            mayReplaceBlankTab(ownership) &&
            isOnlyEmptyTab(state.browserStateByThreadKey[key] ?? DEFAULT_THREAD_STATE);
          // A replaced blank tab leaves the agent's tab as the only one, so it
          // is in front whatever was asked. Otherwise a background tab stays
          // in the background: the user may be reading the one they have open.
          const activate = replacingBlank || input.background !== true;
          return {
            ...updateThread(state, threadRef, (current) => ({
              ...current,
              tabs: replacingBlank ? [tab] : [...current.tabs, tab],
              activeTabId: activate ? tab.id : current.activeTabId,
            })),
            ...updateOwnership(state, threadRef, (current) => {
              const withoutReplaced = replacingBlank
                ? removeAgentOwner(
                    current,
                    (state.browserStateByThreadKey[key] ?? DEFAULT_THREAD_STATE).activeTabId,
                  )
                : current;
              return assignAgentOwner(withoutReplaced, tab.id, agentId);
            }),
            visitedUrls:
              tab.url === null
                ? state.visitedUrls
                : rememberVisit(state.visitedUrls, tab.url, Date.now()),
          };
        });
        return tab.id;
      },
      closeAgentTab: (threadRef, agentId, tabId) => {
        let result = { closed: false, panelOpen: true };
        set((state) => {
          const key = scopedThreadKey(threadRef);
          const ownership = state.browserOwnershipByThreadKey[key] ?? EMPTY_BROWSER_OWNERSHIP;
          const browser = state.browserStateByThreadKey[key] ?? DEFAULT_THREAD_STATE;
          if (
            ownership.agentOwnerByTabId[tabId] !== agentId ||
            !browser.tabs.some((tab) => tab.id === tabId)
          ) {
            result = { closed: false, panelOpen: browser.open };
            return state;
          }
          const nextOwnership = removeAgentOwner(ownership, tabId);
          const shouldClosePanel =
            ownership.openedBy === "agent" &&
            !ownership.userControlled &&
            Object.keys(nextOwnership.agentOwnerByTabId).length === 0;
          const threadUpdate = updateThread(state, threadRef, (current) => {
            if (shouldClosePanel) {
              return { ...initialThreadState(), open: false };
            }
            const nextActive = nextActiveTabId(current.tabs, tabId, current.activeTabId);
            if (nextActive === null) {
              const replacement = makeBrowserTab();
              return { ...current, tabs: [replacement], activeTabId: replacement.id };
            }
            return {
              ...current,
              tabs: current.tabs.filter((tab) => tab.id !== tabId),
              activeTabId: nextActive,
            };
          });
          result = { closed: true, panelOpen: !shouldClosePanel && browser.open };
          return {
            ...threadUpdate,
            ...withoutApprovalsForTab(state, threadRef, tabId),
            ...updateOwnership(state, threadRef, (current) =>
              shouldClosePanel ? EMPTY_BROWSER_OWNERSHIP : removeAgentOwner(current, tabId),
            ),
          };
        });
        return result;
      },
      markBrowserUserControlled: (threadRef) =>
        set((state) =>
          updateOwnership(state, threadRef, (current) =>
            current.openedBy === null
              ? {
                  openedBy: "user",
                  userControlled: true,
                  agentOwnerByTabId: current.agentOwnerByTabId,
                }
              : { ...current, userControlled: true },
          ),
        ),
      selectTab: (threadRef, tabId) =>
        set((state) =>
          updateThread(state, threadRef, (current) => ({ ...current, activeTabId: tabId })),
        ),
      visitedUrls: [],
      setTabUrl: (threadRef, tabId, url) =>
        set((state) => {
          const key = scopedThreadKey(threadRef);
          const targetTab = (state.browserStateByThreadKey[key] ?? DEFAULT_THREAD_STATE).tabs.find(
            (entry) => entry.id === tabId,
          );
          return {
            ...updateThread(state, threadRef, (current) => updateTab(current, tabId, { url })),
            // Never leak private (ephemeral) tab URLs into persistent autocomplete history.
            visitedUrls:
              targetTab?.ephemeral === true
                ? state.visitedUrls
                : rememberVisit(state.visitedUrls, url, Date.now()),
          };
        }),
      setTabTitle: (threadRef, tabId, title) =>
        set((state) =>
          updateThread(state, threadRef, (current) => updateTab(current, tabId, { title })),
        ),
      setTabFavicon: (threadRef, tabId, faviconUrl) =>
        set((state) =>
          updateThread(state, threadRef, (current) => updateTab(current, tabId, { faviconUrl })),
        ),
      setTabViewport: (threadRef, tabId, viewport) =>
        set((state) =>
          updateThread(state, threadRef, (current) => updateTab(current, tabId, { viewport })),
        ),
      setTabZoom: (threadRef, tabId, zoomFactor) =>
        set((state) =>
          updateThread(state, threadRef, (current) =>
            updateTab(current, tabId, { zoomFactor: clampZoomFactor(zoomFactor) }),
          ),
        ),
      toggleDeviceToolbar: () => set((state) => ({ deviceToolbarOpen: !state.deviceToolbarOpen })),
      setAppearance: (appearance) => set(() => ({ appearance })),
      setAgentTab: (threadRef, tabId, agent) =>
        set((state) =>
          updateAgentState(state, threadRef, (current) => {
            if (agent === undefined) {
              return { ...current, tabId };
            }
            const existing = current.agentsById?.[agent.agentId];
            return {
              ...current,
              tabId,
              agentsById: {
                ...current.agentsById,
                [agent.agentId]: {
                  tabId,
                  label: agent.label ?? existing?.label,
                  activity: existing?.activity ?? null,
                },
              },
            };
          }),
        ),
      setAgentPoint: (threadRef, tabId, point) => {
        const next = { ...point, sequence: ++lastAgentPointSequence };
        set((state) =>
          updateAgentState(state, threadRef, (current) => ({
            ...current,
            pointByTabId: { ...current.pointByTabId, [tabId]: next },
          })),
        );
      },
      clearAgentPoint: (threadRef, tabId, sequence) => {
        const point = selectThreadAgentState(get().agentStateByThreadKey, threadRef).pointByTabId[
          tabId
        ];
        // Usually there is nothing to take away, and that is not worth an
        // update: every one of them is written through to storage.
        if (point === undefined || (sequence !== undefined && point.sequence !== sequence)) {
          return;
        }
        set((state) =>
          updateAgentState(state, threadRef, (current) => {
            const { [tabId]: _cleared, ...others } = current.pointByTabId;
            return { ...current, pointByTabId: others };
          }),
        );
      },
      setAgentActivity: (threadRef, activity, agent) =>
        set((state) =>
          updateAgentState(state, threadRef, (current) => {
            if (agent === undefined) {
              return { ...current, activity };
            }
            const existing = current.agentsById?.[agent.agentId];
            return {
              ...current,
              activity,
              agentsById: {
                ...current.agentsById,
                [agent.agentId]: {
                  tabId: existing?.tabId ?? current.tabId,
                  label: agent.label ?? existing?.label,
                  activity,
                },
              },
            };
          }),
        ),
      enqueueBrowserApproval: (threadRef, approval) =>
        set((state) => {
          const key = scopedThreadKey(threadRef);
          const queue = state.pendingApprovalsByThreadKey[key] ?? [];
          const repeat = queue.findIndex(
            (entry) =>
              !entry.waiting &&
              !approval.waiting &&
              entry.source === approval.source &&
              entry.tabId === approval.tabId &&
              entry.host === approval.host &&
              (entry.newTab === undefined) === (approval.newTab === undefined) &&
              entry.certificate?.fingerprint === approval.certificate?.fingerprint &&
              // Each address a page asks to open is a tab of its own.
              (approval.newTab === undefined || entry.url === approval.url),
          );
          const next =
            repeat === -1
              ? [...queue, approval]
              : queue.map((entry, index) => (index === repeat ? approval : entry));
          return {
            pendingApprovalsByThreadKey: { ...state.pendingApprovalsByThreadKey, [key]: next },
          };
        }),
      removeBrowserApproval: (threadRef, approvalId) =>
        set((state) => {
          const key = scopedThreadKey(threadRef);
          const queue = state.pendingApprovalsByThreadKey[key] ?? [];
          if (!queue.some((entry) => entry.id === approvalId)) {
            return state;
          }
          const next = queue.filter((entry) => entry.id !== approvalId);
          const { [key]: _removed, ...others } = state.pendingApprovalsByThreadKey;
          return {
            pendingApprovalsByThreadKey: next.length === 0 ? others : { ...others, [key]: next },
          };
        }),
      setSplitChatFraction: (fraction) =>
        set(() => ({ splitChatFraction: clampBrowserSplitFraction(fraction) })),
      toggleExpanded: () => set((state) => ({ expanded: !state.expanded })),
    }),
    {
      name: BROWSER_PANEL_STORAGE_KEY,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: (state) => ({
        // Strip private (ephemeral) tabs before persisting so private URLs,
        // titles, and favicons never touch localStorage.
        browserStateByThreadKey: Object.fromEntries(
          Object.entries(state.browserStateByThreadKey).map(([threadKey, threadState]) => {
            const persistentTabs = threadState.tabs.filter((tab) => tab.ephemeral !== true);
            if (persistentTabs.length === threadState.tabs.length) {
              return [threadKey, threadState];
            }
            if (persistentTabs.length === 0) {
              return [threadKey, { ...initialThreadState(), open: threadState.open }];
            }
            const activeTabId = persistentTabs.some((tab) => tab.id === threadState.activeTabId)
              ? threadState.activeTabId
              : persistentTabs[0]!.id;
            return [threadKey, { ...threadState, tabs: persistentTabs, activeTabId }];
          }),
        ),
        splitChatFraction: state.splitChatFraction,
        deviceToolbarOpen: state.deviceToolbarOpen,
        appearance: state.appearance,
        visitedUrls: state.visitedUrls,
        // Expansion is deliberately not persisted: reopening the app to a
        // hidden chat would look like the thread had vanished.
      }),
    },
  ),
);

export function selectThreadBrowserState(
  browserStateByThreadKey: Record<string, ThreadBrowserState>,
  threadRef: ScopedThreadRef | null,
): ThreadBrowserState {
  if (threadRef === null) {
    return EMPTY_THREAD_STATE;
  }
  const stored = browserStateByThreadKey[scopedThreadKey(threadRef)];
  // A thread with no stored entry has one blank tab, so callers never have to
  // reason about a panel with nothing in it.
  return stored === undefined || stored.tabs.length === 0 ? DEFAULT_THREAD_STATE : stored;
}

export function selectThreadAgentState(
  agentStateByThreadKey: Record<string, ThreadBrowserAgentState>,
  threadRef: ScopedThreadRef | null,
): ThreadBrowserAgentState {
  if (threadRef === null) {
    return EMPTY_AGENT_STATE;
  }
  return agentStateByThreadKey[scopedThreadKey(threadRef)] ?? EMPTY_AGENT_STATE;
}

export function selectThreadBrowserOwnership(
  ownershipByThreadKey: Record<string, ThreadBrowserOwnership>,
  threadRef: ScopedThreadRef | null,
): ThreadBrowserOwnership {
  if (threadRef === null) return EMPTY_BROWSER_OWNERSHIP;
  return ownershipByThreadKey[scopedThreadKey(threadRef)] ?? EMPTY_BROWSER_OWNERSHIP;
}

const NO_PENDING_APPROVALS: ReadonlyArray<PendingBrowserApproval> = Object.freeze([]);

/** The thread's open questions, oldest first; the first is the one on screen. */
export function selectPendingBrowserApprovals(
  pendingApprovalsByThreadKey: Record<string, ReadonlyArray<PendingBrowserApproval>>,
  threadRef: ScopedThreadRef | null,
): ReadonlyArray<PendingBrowserApproval> {
  if (threadRef === null) {
    return NO_PENDING_APPROVALS;
  }
  return pendingApprovalsByThreadKey[scopedThreadKey(threadRef)] ?? NO_PENDING_APPROVALS;
}

export function selectActiveTab(state: ThreadBrowserState): BrowserTab | null {
  return state.tabs.find((tab) => tab.id === state.activeTabId) ?? state.tabs[0] ?? null;
}
