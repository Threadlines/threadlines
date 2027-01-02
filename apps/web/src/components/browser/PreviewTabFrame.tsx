import { scopedThreadKey } from "@threadlines/client-runtime";
import type { ScopedThreadRef } from "@threadlines/contracts";
import { PREVIEW_PROFILE_SCOPE_PREFERENCE } from "@threadlines/shared/preview";
import { GlobeXIcon, RotateCwIcon, TriangleAlertIcon } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties } from "react";

import {
  callWhenReady,
  registerPreviewWebview,
  selectThreadAgentState,
  selectThreadBrowserOwnership,
  useBrowserPanelStore,
  type BrowserTab,
} from "../../browserPanelStore";
import { Button } from "../ui/button";
import { pushNavigationPolicy, readBrowserSiteAccess } from "./browserApprovals";
import { clearPageUserEdit, notePageRendererGone } from "./browserLifecycle";
import { closeBrowserTab } from "./closeBrowserTab";
import type { BrowserViewport } from "./pageSizes";
import { useBrowserLiveStore } from "../../browserLiveStore";
import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import {
  AgentPointer,
  POINTER_RETIRE_HOLD_MS,
  POINTER_RETIRE_MS,
  type AgentPointerPosition,
} from "./AgentPointer";
import { resolveBrowserViewportLayout } from "./browserViewportLayout";
import { describePageLoadFailure } from "./pageLoadFailure";
import { hostOf } from "./previewUrl";

/**
 * Electron's <webview> is a custom element, so React needs to be told it exists.
 * It is deliberately the renderer's own element rather than a native view over
 * the window: that keeps it inside normal CSS layout, so dialogs, popovers and
 * the source control sheet stack above it without any bounds bookkeeping.
 */
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace JSX {
    interface IntrinsicElements {
      webview: React.DetailedHTMLProps<React.HTMLAttributes<HTMLElement>, HTMLElement> & {
        src?: string;
        partition?: string;
        webpreferences?: string;
      };
    }
  }
}

/**
 * Lets the page ask for new tabs and windows at all: without it Chromium drops
 * every `target="_blank"` link and `window.open` before anyone is asked. None
 * is ever opened as a window; the desktop turns each request into a tab here.
 *
 * A string, though React's types call it a boolean: React drops `true` from any
 * attribute it does not know, and Electron reads the attributes only once, as
 * the element goes into the page.
 */
const ALLOW_POPUPS = { allowpopups: "" } as unknown as { allowpopups: boolean };

/** Chromium's net::ERR_ABORTED: the navigation was stopped and the page stayed. */
const LOAD_ABORTED = -3;

export interface PreviewWebview extends HTMLElement {
  getWebContentsId: () => number;
  getURL: () => string;
  getTitle: () => string;
  canGoBack: () => boolean;
  canGoForward: () => boolean;
  isLoading: () => boolean;
  goBack: () => void;
  goForward: () => void;
  reload: () => void;
  reloadIgnoringCache: () => void;
  setZoomFactor: (factor: number) => void;
  loadURL: (url: string) => Promise<void>;
  findInPage: (text: string, options?: { forward?: boolean; findNext?: boolean }) => number;
  stopFindInPage: (action: "clearSelection" | "keepSelection" | "activateSelection") => void;
}

/**
 * How a page is shown. Never `display: none`, so the guest keeps its layout: a
 * page collapsed to zero size would report a meaningless viewport to a
 * screenshot or to an agent measuring an element.
 *
 * - visible: on screen.
 * - drawn: invisible but still painted, for a page an agent is using. Chromium
 *   produces no picture of a hidden page, so a screenshot of one never returns.
 *   Made invisible with a filter, not `opacity: 0`: Chromium leaves an element
 *   at zero opacity out of the frame altogether, the page stops producing
 *   frames, and a screenshot waits for one that never comes. Through a filter
 *   it is still drawn, and shows nothing.
 * - hidden: not painted; Chromium also slows its timers.
 */
export type PreviewFrameMode = "visible" | "drawn" | "hidden";

const FRAME_MODE_STYLES: Record<PreviewFrameMode, CSSProperties> = {
  visible: { visibility: "visible" },
  // Above the tab on screen, whatever their order: Chromium does not draw what
  // an opaque layer covers either, and each tab's frame paints a background.
  drawn: { visibility: "visible", filter: "opacity(0)", pointerEvents: "none", zIndex: 1 },
  hidden: { visibility: "hidden" },
};

/** One tab's guest page, rendered by the browser layer whichever thread it belongs to. */
export function PreviewTabFrame({
  tab,
  threadRef,
  partition,
  scope,
  isActive,
  mode,
  viewport,
  zoomFactor,
  colorScheme,
  onResize,
}: {
  tab: BrowserTab;
  threadRef: ScopedThreadRef;
  /** The project's browser profile, as handed out by the desktop. */
  partition: string;
  /** The project the page belongs to inside it, as handed out with it. */
  scope: string;
  /** The thread's current tab, whose state the panel's toolbar shows. */
  isActive: boolean;
  mode: PreviewFrameMode;
  viewport: BrowserViewport;
  zoomFactor: number;
  colorScheme: "light" | "dark";
  onResize?: ((viewport: BrowserViewport) => void) | undefined;
}) {
  const elementRef = useRef<PreviewWebview | null>(null);
  // The agent's last touch on this page, drawn over it while it is on screen.
  const agent = usePageAgentPoint(threadRef, tab.id, tab.url);
  // Always seed the element at `about:blank` and load any initial URL only
  // after `previewAttach` installs site identity and dialog interception, so a
  // restored background tab or `window.open` tab cannot run inline `alert()` or
  // `confirm()` scripts before the interceptor is in place. Track the latest
  // tab URL dynamically so a navigation chosen before `did-attach` fires (for
  // example clicking a local server on a blank tab) loads right after attach.
  const pendingUrlRef = useRef<string | null>(
    tab.url !== null && tab.url !== "" && tab.url !== "about:blank" ? tab.url : null,
  );
  const attachedRef = useRef(false);
  const syncPendingOnModeRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!attachedRef.current || pendingUrlRef.current !== null) {
      pendingUrlRef.current =
        tab.url !== null && tab.url !== "" && tab.url !== "about:blank" ? tab.url : null;
    }
  }, [tab.url]);
  const [crashed, setCrashed] = useState(false);
  // The address that did not load. The page itself is blank then, so it is
  // said here, until some page does load.
  const [failedLoad, setFailedLoad] = useState<{ url: string; code: number } | null>(null);
  const [loading, setLoading] = useState(false);
  const setTabUrl = useBrowserPanelStore((store) => store.setTabUrl);
  const setTabTitle = useBrowserPanelStore((store) => store.setTabTitle);
  const setTabFavicon = useBrowserPanelStore((store) => store.setTabFavicon);
  const setNavState = useBrowserLiveStore((store) => store.setNavState);
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const colorSchemeRef = useRef(colorScheme);
  colorSchemeRef.current = colorScheme;
  const zoomFactorRef = useRef(zoomFactor);
  zoomFactorRef.current = zoomFactor;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  useEffect(() => {
    const webview = elementRef.current;
    if (webview === null || !isElectron) {
      return;
    }
    const id = callWhenReady(() => webview.getWebContentsId());
    if (id !== null) {
      void window.desktopBridge?.previewSetColorScheme?.({ webContentsId: id, colorScheme });
    }
  }, [colorScheme]);

  useEffect(() => {
    const webview = elementRef.current;
    if (webview === null || !isElectron) {
      return;
    }
    callWhenReady(() => webview.setZoomFactor(zoomFactor));
  }, [zoomFactor]);

  useEffect(() => {
    const webview = elementRef.current;
    if (webview === null || !isElectron) {
      return;
    }
    const id = callWhenReady(() => webview.getWebContentsId());
    if (id !== null) {
      void window.desktopBridge?.previewSetViewport?.({
        webContentsId: id,
        width: viewport.width,
        height: viewport.height,
        ...(viewport.mobile === undefined ? {} : { mobile: viewport.mobile }),
      });
    }
  }, [viewport.width, viewport.height, viewport.mobile]);

  useEffect(() => {
    const webview = elementRef.current;
    if (webview === null || !isElectron) {
      return;
    }
    const id = callWhenReady(() => webview.getWebContentsId());
    if (id !== null) {
      void window.desktopBridge?.previewSetVisibility?.({
        webContentsId: id,
        visible: mode === "visible",
      });
    }
    if (mode === "visible" || mode === "drawn") {
      syncPendingOnModeRef.current?.();
    }
  }, [mode]);

  useEffect(() => {
    const webview = elementRef.current;
    if (webview === null || !isElectron) {
      return;
    }
    let attachedId: number | null = null;
    let attachInFlight = false;
    let attachFinished = false;
    let attachSucceeded = false;
    let retryAttachWhenDrawn = false;
    let domReadySeen = false;
    let asyncLoadRetried = false;
    let disposed = false;

    const loadPendingUrl = () => {
      if (disposed || !attachFinished) return;
      const pendingUrl = pendingUrlRef.current;
      if (pendingUrl === null) return;
      if (!attachSucceeded && modeRef.current !== "visible") return;
      const currentUrl = callWhenReady(() => webview.getURL());
      if (currentUrl !== null && currentUrl !== "" && currentUrl !== "about:blank") {
        pendingUrlRef.current = null;
        return;
      }
      const loadPromise = callWhenReady(() => webview.loadURL(pendingUrl));
      if (loadPromise === null) {
        // Electron can still reject imperative calls until `dom-ready` fires;
        // keep `pendingUrlRef.current` so `dom-ready` retries it.
        return;
      }
      pendingUrlRef.current = null;
      void loadPromise.catch((cause: unknown) => {
        if (disposed) return;
        const message = cause instanceof Error ? cause.message : String(cause);
        if (message.includes("dom-ready") || message.includes("must be attached")) {
          pendingUrlRef.current ??= pendingUrl;
          if (domReadySeen && !asyncLoadRetried) {
            asyncLoadRetried = true;
            loadPendingUrl();
          }
        }
      });
    };

    const runAttach = (id: number) => {
      if (disposed || attachInFlight) return;
      attachInFlight = true;
      attachedId = id;
      const visibleAtAttach = modeRef.current === "visible";
      const ownership = selectThreadBrowserOwnership(
        useBrowserPanelStore.getState().browserOwnershipByThreadKey,
        threadRef,
      );
      const agentControlledAtAttach =
        ownership.agentOwnerByTabId[tab.id] !== undefined ||
        (ownership.openedBy === "agent" && !ownership.userControlled);
      callWhenReady(() => webview.setZoomFactor(zoomFactorRef.current));
      const finishAttach = async (attachedOk: boolean) => {
        if (disposed || attachedId !== id) return;
        // A page that respects prefers-color-scheme should follow the app
        // rather than the OS: a dark app hosting a stubbornly light page is
        // the jarring part, and it is the app the page is embedded in.
        void window.desktopBridge?.previewSetColorScheme?.({
          webContentsId: id,
          colorScheme: colorSchemeRef.current,
        });
        // A tab that starts at a set size -- new tabs can, and restored ones
        // do -- had it set before there was a guest to take it.
        const { width, height, mobile } = viewportRef.current;
        if (width !== null && height !== null) {
          void window.desktopBridge?.previewSetViewport?.({
            webContentsId: id,
            width,
            height,
            ...(mobile === undefined ? {} : { mobile }),
          });
        }
        if ((modeRef.current === "visible") !== visibleAtAttach) {
          void window.desktopBridge?.previewSetVisibility?.({
            webContentsId: id,
            visible: modeRef.current === "visible",
          });
        }
        // Push the project's navigation policy and wait for it to land in the
        // main process ahead of `loadURL`, so a restored tab that redirects on
        // arrival is not blocked by an empty allowlist.
        const projectId =
          useBrowserLiveStore.getState().liveByThreadKey[scopedThreadKey(threadRef)]?.projectId ??
          null;
        if (projectId !== null && window.desktopBridge?.previewSetNavigationPolicy !== undefined) {
          await pushNavigationPolicy(id, readBrowserSiteAccess(projectId));
          if (disposed || attachedId !== id) return;
        }
        attachInFlight = false;
        attachFinished = true;
        attachSucceeded = attachedOk;
        // Re-announced before loading the initial URL so `useBrowserPageWatchers`
        // and automation waiters see a fully attached guest, while still
        // happening after `previewAttach` installed the dialog interceptor.
        attachedRef.current = true;
        registerPreviewWebview(threadRef, tab.id, webview);
        if (
          !attachedOk &&
          retryAttachWhenDrawn &&
          modeRef.current === "drawn" &&
          pendingUrlRef.current !== null
        ) {
          retryAttachWhenDrawn = false;
          runAttach(id);
          return;
        }
        retryAttachWhenDrawn = false;
        loadPendingUrl();
      };
      const attachPromise = window.desktopBridge?.previewAttach?.({
        webContentsId: id,
        visible: visibleAtAttach,
        ...(agentControlledAtAttach ? { agentControlled: true } : {}),
      });
      if (attachPromise === undefined) {
        void finishAttach(true);
      } else {
        void attachPromise.then(
          () => finishAttach(true),
          () => finishAttach(false),
        );
      }
    };

    // Electron can emit `did-attach` before `getWebContentsId()` is callable
    // (especially when several tabs mount together), and can also attach before
    // React's passive effect subscribes. Guard the read, retry on `dom-ready`,
    // and check once immediately on subscribe so no tab stays on `about:blank`.
    const attachIfReady = () => {
      if (disposed) return;
      const id = callWhenReady(() => webview.getWebContentsId());
      if (id === null || attachedId === id) return;
      runAttach(id);
    };

    const onDomReady = () => {
      domReadySeen = true;
      attachIfReady();
      loadPendingUrl();
    };

    syncPendingOnModeRef.current = () => {
      if (disposed) return;
      if (attachedId === null) {
        attachIfReady();
        return;
      }
      if (attachInFlight) {
        if (modeRef.current === "drawn") {
          retryAttachWhenDrawn = true;
        }
        return;
      }
      if (attachFinished && !attachSucceeded && pendingUrlRef.current !== null) {
        if (modeRef.current === "visible") {
          loadPendingUrl();
        } else if (modeRef.current === "drawn") {
          runAttach(attachedId);
        }
      }
    };
    const publishNav = (loading: boolean) => {
      // Only the visible tab drives the toolbar; a background tab finishing a
      // load must not repaint controls that describe a different page.
      if (isActiveRef.current) {
        setNavState(threadRef, {
          canGoBack: callWhenReady(() => webview.canGoBack()) ?? false,
          canGoForward: callWhenReady(() => webview.canGoForward()) ?? false,
          loading,
        });
      }
    };
    // Tracked so the favicon only resets when the page actually moved to a
    // different site: a site without one would otherwise wear the previous
    // site's icon forever, while clearing on every navigation would flash the
    // globe on each same-site reload.
    let lastHost: string | null = null;
    const onNavigated = () => {
      // Electron remembers zoom per origin inside the session, so a page
      // visited at 125% comes back at 125% while our control still reads
      // 100%. Reasserting on every navigation keeps the two from drifting.
      callWhenReady(() => webview.setZoomFactor(zoomFactorRef.current));
      const url = callWhenReady(() => webview.getURL());
      // `about:blank` is the seed of an empty tab, not somewhere the user went:
      // written back it would dismiss the new-tab view under a fake address.
      if (url !== null && url !== "" && url !== "about:blank") {
        setTabUrl(threadRef, tab.id, url);
        const host = hostOf(url);
        if (lastHost !== null && host !== lastHost) {
          setTabFavicon(threadRef, tab.id, null);
        }
        lastHost = host;
      }
      publishNav(false);
    };
    const onFullNavigate = () => {
      setCrashed(false);
      setFailedLoad(null);
      clearPageUserEdit(threadRef, tab.id);
      onNavigated();
    };
    const onTitle = () => {
      const title = callWhenReady(() => webview.getTitle());
      if (title === null) return;
      const url = callWhenReady(() => webview.getURL());
      if (url === "about:blank" && (title === "" || title === "about:blank")) return;
      setTabTitle(threadRef, tab.id, title);
    };
    const onFavicon = (event: Event) => {
      const favicons = (event as Event & { favicons?: string[] }).favicons;
      setTabFavicon(threadRef, tab.id, favicons?.[0] ?? null);
    };
    const onStart = () => {
      setCrashed(false);
      setLoading(true);
      publishNav(true);
    };
    const onStop = () => {
      setLoading(false);
      publishNav(false);
    };
    const onFailLoad = (event: Event) => {
      const { errorCode, validatedURL, isMainFrame } = event as Event & {
        errorCode?: number;
        validatedURL?: string;
        isMainFrame?: boolean;
      };
      if (
        isMainFrame !== true ||
        errorCode === undefined ||
        errorCode === LOAD_ABORTED ||
        !validatedURL
      ) {
        return;
      }
      setFailedLoad({ url: validatedURL, code: errorCode });
    };
    const onCrash = () => {
      notePageRendererGone(threadRef, tab.id);
      setCrashed(true);
      setFailedLoad(null);
      setLoading(false);
      publishNav(false);
    };
    // The page closed itself (`window.close()`). Electron has already destroyed
    // it, so a tab left behind would be blank and answer nothing.
    const onPageClosed = () => {
      const projectId =
        useBrowserLiveStore.getState().liveByThreadKey[scopedThreadKey(threadRef)]?.projectId ??
        null;
      if (closeBrowserTab(threadRef, projectId, tab.id)) {
        useBrowserPanelStore.getState().setBrowserOpen(threadRef, false);
      }
    };

    webview.addEventListener("did-attach", attachIfReady);
    webview.addEventListener("dom-ready", onDomReady);
    webview.addEventListener("did-navigate", onFullNavigate);
    webview.addEventListener("did-navigate-in-page", onNavigated);
    webview.addEventListener("page-title-updated", onTitle);
    webview.addEventListener("page-favicon-updated", onFavicon);
    webview.addEventListener("did-start-loading", onStart);
    webview.addEventListener("did-stop-loading", onStop);
    webview.addEventListener("did-fail-load", onFailLoad);
    webview.addEventListener("render-process-gone", onCrash);
    webview.addEventListener("close", onPageClosed);
    attachIfReady();
    return () => {
      disposed = true;
      attachedRef.current = false;
      syncPendingOnModeRef.current = null;
      webview.removeEventListener("did-attach", attachIfReady);
      webview.removeEventListener("dom-ready", onDomReady);
      webview.removeEventListener("did-navigate", onFullNavigate);
      webview.removeEventListener("did-navigate-in-page", onNavigated);
      webview.removeEventListener("page-title-updated", onTitle);
      webview.removeEventListener("page-favicon-updated", onFavicon);
      webview.removeEventListener("did-start-loading", onStart);
      webview.removeEventListener("did-stop-loading", onStop);
      webview.removeEventListener("did-fail-load", onFailLoad);
      webview.removeEventListener("render-process-gone", onCrash);
      webview.removeEventListener("close", onPageClosed);
      if (attachedId !== null) {
        void window.desktopBridge?.previewDetach?.({ webContentsId: attachedId });
      }
    };
  }, [setNavState, setTabFavicon, setTabTitle, setTabUrl, tab.id, threadRef]);

  // Coming on screen -- the thread shown again, or this tab chosen -- raises no
  // navigation event, so the toolbar is told where this page stands now.
  useEffect(() => {
    const webview = elementRef.current;
    if (webview === null || !isElectron || mode !== "visible" || !isActive) {
      return;
    }
    setNavState(threadRef, {
      canGoBack: callWhenReady(() => webview.canGoBack()) ?? false,
      canGoForward: callWhenReady(() => webview.canGoForward()) ?? false,
      loading: callWhenReady(() => webview.isLoading()) ?? false,
    });
  }, [isActive, mode, setNavState, threadRef]);

  // The container is measured so the frame can be placed at computed
  // coordinates: Electron positions the guest's surface from the element's own
  // box, and a flex-centred element sits where its unscaled size says while
  // painting somewhere else.
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const [container, setContainer] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const element = canvasRef.current;
    if (element === null) {
      return;
    }
    const observer = new ResizeObserver(([entry]) => {
      if (entry !== undefined) {
        setContainer({ width: entry.contentRect.width, height: entry.contentRect.height });
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const layout = resolveBrowserViewportLayout({ container, viewport, zoomFactor });

  return (
    <div
      ref={canvasRef}
      className="absolute inset-0 overflow-hidden"
      // Inline rather than utility classes: which of the three a page is in
      // decides whether a screenshot of it can ever return.
      style={FRAME_MODE_STYLES[mode]}
      data-testid={`browser-frame-${tab.id}`}
      data-frame-mode={mode}
      data-fit-scale={layout.scale}
    >
      <div
        className="relative"
        style={{ width: `${layout.canvasWidth}px`, height: `${layout.canvasHeight}px` }}
      >
        <webview
          ref={(element) => {
            elementRef.current = element as PreviewWebview | null;
            registerPreviewWebview(threadRef, tab.id, element as PreviewWebview | null);
          }}
          {...(mode === "visible" ? { "data-testid": "browser-panel-webview" } : {})}
          // `flex` is deliberate: Electron's webview uses its own display value
          // to size the guest, and replacing it breaks painting. `bg-white`
          // backs unpainted page areas while the CDP default-background
          // override is detached (for example, while DevTools is open).
          className={cn("absolute flex bg-white", !layout.fills && "ring-1 ring-border")}
          style={{
            left: `${layout.x}px`,
            top: `${layout.y}px`,
            // Laid out unscaled and shrunk by a transform on the element, so
            // the guest keeps the CSS viewport it was asked for.
            width: `${layout.width / layout.scale}px`,
            height: `${layout.height / layout.scale}px`,
            ...(layout.scale < 1
              ? { transform: `scale(${layout.scale})`, transformOrigin: "top left" }
              : {}),
          }}
          partition={partition}
          // Read once, as the guest is created: the desktop binds the page to
          // its project from its first moment (`PreviewScopes.ts`).
          webpreferences={`${PREVIEW_PROFILE_SCOPE_PREFERENCE}=${scope}`}
          {...ALLOW_POPUPS}
          src="about:blank"
        />
        {failedLoad !== null && !crashed && mode === "visible" ? (
          <div
            data-testid="browser-page-not-loaded"
            role="status"
            className="pointer-events-auto absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-background/95 px-6 text-center"
          >
            <GlobeXIcon className="size-5 text-muted-foreground" />
            <div className="w-full min-w-0 space-y-1">
              <p className="text-sm font-medium text-foreground">This page didn't load</p>
              <p className="mx-auto line-clamp-2 max-w-xs font-mono text-xs break-all text-foreground/80">
                {failedLoad.url}
              </p>
              <p className="mx-auto max-w-xs text-xs text-muted-foreground">
                {describePageLoadFailure(failedLoad)}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={loading}
              onClick={() => callWhenReady(() => elementRef.current?.reload())}
            >
              <RotateCwIcon className={cn("size-3.5", loading && "animate-spin")} />
              Try again
            </Button>
          </div>
        ) : null}
        {crashed && mode === "visible" ? (
          <div
            data-testid="browser-page-crashed"
            className="pointer-events-auto absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-background/95 px-6 text-center"
          >
            <TriangleAlertIcon className="size-5 text-destructive" />
            <div className="space-y-1">
              <p className="text-sm font-medium text-foreground">This page crashed</p>
              <p className="max-w-xs text-xs text-muted-foreground">
                The page process stopped responding. Reload to open it again.
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                const webview = elementRef.current;
                setCrashed(false);
                if (webview !== null) {
                  const currentUrl = callWhenReady(() => webview.getURL());
                  if (
                    tab.url !== null &&
                    tab.url !== "" &&
                    tab.url !== "about:blank" &&
                    (currentUrl === "" || currentUrl === "about:blank")
                  ) {
                    const targetUrl = tab.url;
                    const id = callWhenReady(() => webview.getWebContentsId());
                    const projectId =
                      useBrowserLiveStore.getState().liveByThreadKey[scopedThreadKey(threadRef)]
                        ?.projectId ?? null;
                    const loadTarget = () => {
                      if (elementRef.current !== webview) return;
                      const latestUrl = callWhenReady(() => webview.getURL());
                      if (latestUrl !== "" && latestUrl !== "about:blank") return;
                      callWhenReady(() => void webview.loadURL(targetUrl).catch(() => {}));
                    };
                    if (
                      id !== null &&
                      projectId !== null &&
                      window.desktopBridge?.previewSetNavigationPolicy !== undefined
                    ) {
                      void pushNavigationPolicy(id, readBrowserSiteAccess(projectId)).then(
                        loadTarget,
                      );
                    } else {
                      loadTarget();
                    }
                  } else {
                    callWhenReady(() => webview.reload());
                  }
                }
              }}
            >
              <RotateCwIcon className="size-3.5" />
              Reload page
            </Button>
          </div>
        ) : null}
        {mode === "visible" ? (
          // Positioned in the same frame as the guest, so a page pixel and a
          // panel pixel mean the same thing to it.
          <div
            className="pointer-events-none absolute"
            style={{ left: `${layout.x}px`, top: `${layout.y}px` }}
          >
            <AgentPointer position={agent.point} scale={layout.scale} retiring={agent.retiring} />
          </div>
        ) : null}
        {!layout.fills && mode === "visible" && onResize !== undefined ? (
          <div
            className="pointer-events-none absolute"
            style={{
              left: `${layout.x}px`,
              top: `${layout.y}px`,
              width: `${layout.width}px`,
              height: `${layout.height}px`,
            }}
          >
            <ViewportResizeHandle
              edge="right"
              viewport={viewport}
              scale={layout.scale}
              onResize={onResize}
            />
            <ViewportResizeHandle
              edge="bottom"
              viewport={viewport}
              scale={layout.scale}
              onResize={onResize}
            />
            <ViewportResizeHandle
              edge="corner"
              viewport={viewport}
              scale={layout.scale}
              onResize={onResize}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The agent's mark on one tab's page, and whether it is on its way out.
 *
 * The mark is a place on this page and belongs to it alone. The user looking
 * at another tab, or an agent working in one, does nothing to it.
 *
 * It is in page coordinates, so it stops meaning anything once the tab is no
 * longer at the address the agent acted on. It fades rather than blinking out:
 * clicking a link is the most common way to navigate, and cutting the mark on
 * the click leaves the one action you most want confirmed with no trace. That
 * goes for a click reported only after the page has moved on, too: it is
 * shown, and then it goes.
 */
function usePageAgentPoint(
  threadRef: ScopedThreadRef,
  tabId: string,
  url: string | null,
): { point: AgentPointerPosition | null; retiring: boolean } {
  const point = useBrowserPanelStore(
    (store) =>
      selectThreadAgentState(store.agentStateByThreadKey, threadRef).pointByTabId[tabId] ?? null,
  );
  const clearAgentPoint = useBrowserPanelStore((store) => store.clearAgentPoint);

  // The mark on a page this tab has left, if that is what is here.
  const leaving = point !== null && point.pageUrl !== url ? point.sequence : null;
  const [fading, setFading] = useState<number | null>(null);
  useEffect(() => {
    if (leaving === null) {
      return;
    }
    // Held for a moment first, so a mark that arrived already out of date is
    // on screen before it starts to go.
    const fade = window.setTimeout(() => setFading(leaving), POINTER_RETIRE_HOLD_MS);
    const clear = window.setTimeout(
      () => clearAgentPoint(threadRef, tabId, leaving),
      POINTER_RETIRE_HOLD_MS + POINTER_RETIRE_MS,
    );
    return () => {
      window.clearTimeout(fade);
      window.clearTimeout(clear);
    };
  }, [clearAgentPoint, leaving, tabId, threadRef]);

  // The frame going takes its page with it: the tab was closed, the browser
  // was, or the page was put away to save memory. Nothing records a mark for a
  // page that is not there, so this is the last of it.
  useEffect(() => () => clearAgentPoint(threadRef, tabId), [clearAgentPoint, tabId, threadRef]);

  return { point, retiring: leaving !== null && fading === leaving };
}

/**
 * Drag handles on the page's own edges.
 *
 * Resizing the device by dragging is the natural gesture, and it means finding
 * a breakpoint does not require resizing the whole app around it. A shield is
 * raised while dragging because the pointer crosses the guest, which is a
 * separate process and would otherwise swallow the events.
 */
function ViewportResizeHandle({
  edge,
  viewport,
  scale,
  onResize,
}: {
  edge: "right" | "bottom" | "corner";
  viewport: BrowserViewport;
  /** Pointer travel is in screen pixels; the device is measured in its own. */
  scale: number;
  onResize: (viewport: BrowserViewport) => void;
}) {
  const [dragging, setDragging] = useState(false);
  const originRef = useRef({ x: 0, y: 0, width: 0, height: 0 });

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    // A right press opens a menu, which takes the release with it.
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    originRef.current = {
      x: event.clientX,
      y: event.clientY,
      width: viewport.width ?? 0,
      height: viewport.height ?? 0,
    };
    setDragging(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging) {
      return;
    }
    // The release never arrived.
    if (event.buttons === 0) {
      endDrag(event);
      return;
    }
    const origin = originRef.current;
    const ratio = scale > 0 ? scale : 1;
    const width =
      edge === "bottom"
        ? origin.width
        : Math.max(160, origin.width + (event.clientX - origin.x) / ratio);
    const height =
      edge === "right"
        ? origin.height
        : Math.max(160, origin.height + (event.clientY - origin.y) / ratio);
    onResize({ width: Math.round(width), height: Math.round(height) });
  };

  const position =
    edge === "right"
      ? "-right-1.5 inset-y-0 w-3 cursor-col-resize"
      : edge === "bottom"
        ? "-bottom-1.5 inset-x-0 h-3 cursor-row-resize"
        : "-bottom-1.5 -right-1.5 size-3 cursor-nwse-resize";

  return (
    <>
      {/* pointer-events-auto throughout: these live inside the overlay that
          sets pointer-events-none to stay out of the page's way, and the
          value inherits -- without the override the handles are decoration. */}
      {dragging ? <div className="pointer-events-auto fixed inset-0 z-40 cursor-inherit" /> : null}
      <div
        role="separator"
        aria-label={`Resize ${edge === "corner" ? "viewport" : edge + " edge"}`}
        data-testid={`browser-resize-${edge}`}
        className={cn(
          "pointer-events-auto absolute z-50 flex items-center justify-center",
          position,
        )}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        // A release the page never hears still ends capture, and the shield above
        // must not outlive it: it covers the whole window.
        onLostPointerCapture={endDrag}
      >
        <span
          className={cn(
            "rounded-full bg-border transition-colors hover:bg-muted-foreground/60",
            edge === "right" ? "h-8 w-1" : edge === "bottom" ? "h-1 w-8" : "size-2",
            dragging && "bg-muted-foreground/70",
          )}
        />
      </div>
    </>
  );
}
