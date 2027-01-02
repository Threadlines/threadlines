import type { DrawingContext } from "../../lib/drawingContext";
import {
  pickedElementFromPreview,
  type PickedElementContextDraft,
} from "../../lib/pickedElementContext";
import { MAX_BROWSER_PAGE_DIMENSION } from "@threadlines/contracts";
import type {
  AgentBrowserSitePolicy,
  BrowserSignIns,
  DesktopPreviewAnnotationMode,
  DesktopPreviewPermissionDecision,
  DesktopPreviewPermissionPromptRequest,
  DesktopPreviewPickedElement,
  DesktopPreviewPickMode,
  ProjectId,
  ScopedThreadRef,
} from "@threadlines/contracts";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CameraIcon,
  CheckIcon,
  DownloadIcon,
  ExternalLinkIcon,
  EyeOffIcon,
  GlobeIcon,
  MaximizeIcon,
  MinimizeIcon,
  ChevronDownIcon,
  EraserIcon,
  MousePointerClickIcon,
  PencilIcon,
  SquareDashedMousePointerIcon,
  MoreVerticalIcon,
  PlusIcon,
  RotateCwIcon,
  SquareIcon,
  TerminalSquareIcon,
  XIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import { scopedThreadKey } from "@threadlines/client-runtime";
import { IDLE_NAV_STATE, useBrowserLiveStore } from "../../browserLiveStore";
import {
  BROWSER_SLOT_ANCHOR,
  claimThreadBrowser,
  closeThreadBrowser,
  reclaimThreadBrowserIfNeeded,
} from "./BrowserHostLayer";
import type { PreviewWebview } from "./PreviewTabFrame";

import {
  callWhenReady,
  getPreviewWebview,
  selectActiveTab,
  selectPendingBrowserApprovals,
  selectThreadAgentState,
  selectThreadBrowserOwnership,
  selectThreadBrowserState,
  steppedZoom,
  useBrowserPanelStore,
  type BrowserAppearance,
  type BrowserTab,
} from "../../browserPanelStore";
import { browserSearchUrl } from "@threadlines/shared/browserSearch";
import {
  isBrowserHostAllowed,
  isLoopbackHost,
  type BrowserSiteAccess,
} from "@threadlines/shared/preview";
import { getClientSettings, updateSettings, useSettings } from "../../hooks/useSettings";
import {
  BROWSER_PAGE_SIZE_PRESETS,
  RESPONSIVE_PAGE_SIZE_ID,
  RESPONSIVE_PAGE_SIZE_LABEL,
  RESPONSIVE_VIEWPORT,
  fixedPageSize,
  formatPageDimensions,
  pageSizeChoiceId,
  pageSizeName,
  sameViewport,
  viewportForPageSizeChoice,
  type BrowserViewport,
} from "./pageSizes";
import { PageSizeLabel } from "./PageSizeLabel";
import { BrowserChromeSignInBar } from "./BrowserChromeSignInBar";
import { useChromeSignInStore } from "./browserChromeSignInStore";
import { BrowserDiagnosticsDrawer, type DiagnosticsDrawerTab } from "./BrowserDiagnosticsDrawer";
import { BrowserFindBar } from "./BrowserFindBar";
import { BrowserPageErrorsButton } from "./BrowserPageErrors";
import { BrowserRemoteView } from "./BrowserRemoteView";
import { LocalServerPicker } from "./LocalServerPicker";
import {
  BrowserVisualDiffBar,
  BrowserVisualDiffOverlay,
  useBrowserVisualDiffStore,
  visualDiffTabKey,
  type PinnedBeforeCapture,
  type VisualDiffComparison,
} from "./BrowserVisualDiff";
import {
  retainBrowserPermissionSubscription,
  useBrowserPermissionStore,
} from "./browserPermissionStore";
import {
  activateBrowserRecording,
  beginBrowserRecordingStart,
  clearBrowserRecording,
  discardBrowserRecordingForThread,
  markBrowserRecordingStopping,
  startBrowserMediaRecorder,
  useActiveBrowserRecordingStore,
} from "./browserRecorder";
import { closeBrowserTab } from "./closeBrowserTab";
import { useAgentRecordingStore } from "./agentRecordingStore";
import { formatBrowserRecordingDuration } from "./browserRecording.logic";
import {
  dismissKeptBrowserRecording,
  handOffBrowserRecording,
  useKeptBrowserRecordings,
  type KeptBrowserRecording,
} from "./browserRecordingHandoff";
import { distillPageErrors, type PageErrorItem } from "./pageErrors";
import { isElectron } from "../../env";
import { usePrimaryEnvironmentDescriptor } from "../../environments/primary";
import { useSavedEnvironmentRuntimeStore } from "../../environments/runtime/catalog";
import { useBrowserProfile, useEphemeralBrowserProfile } from "../../lib/browserProfiles";
import { ensureLocalApi } from "../../localApi";
import { useTheme } from "../../hooks/useTheme";
import { cn, isMacPlatform } from "../../lib/utils";
import { resolveFindShortcutOwner } from "../../lib/findShortcutOwner";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { MINI_HORIZONTAL_SCROLLBAR_CLASS, ScrollArea } from "../ui/scroll-area";
import { Button } from "../ui/button";
import { SelectButton } from "../ui/select";
import { failureNotice, toastManager } from "../ui/toast";
import { copyWithNotice } from "../ui/copyWithNotice";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { RotateDeviceIcon } from "../Icons";
import {
  pushNavigationPolicy,
  trustCertificateForProject,
  useBrowserApprovals,
} from "./browserApprovals";
import {
  answerBrowserApproval,
  nextBrowserApprovalId,
  type BrowserApprovalDecision,
} from "./browserApprovalRequests";
import { noteBrowserUserIntent } from "./browserFocusGuard";
import { setPageHasAnnotation } from "./browserLifecycle";
import { completeUrl } from "./urlCompletion";
import { type AgentActivity } from "./previewAutomationHost";
import { resolveAddressEntry } from "./addressEntry";
import { hostOf } from "./previewUrl";

const EMPTY_KEPT_RECORDINGS: ReadonlyArray<KeptBrowserRecording> = [];

/** Cmd (Ctrl off a Mac) with the key and nothing else. */
function isPlainModShortcut(event: KeyboardEvent): boolean {
  const mac = isMacPlatform(navigator.platform);
  return (
    (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) &&
    !event.altKey &&
    !event.shiftKey
  );
}

export interface BrowserPanelProps {
  threadRef: ScopedThreadRef;
  /** The thread's project, for approvals while the thread is still a local draft. */
  projectId?: ProjectId | null;
  /** Complement of the chat column's share, so the two honour one ratio. */
  flexGrow: number;
  onClose: () => void;
  /** Hands a picked element to the composer as context for the next message. */
  /** groupId ties the elements of one multi-element attach together; null on
   *  a lone pick. */
  onPickElement?:
    | ((
        element: DesktopPreviewPickedElement,
        groupId: string | null,
        originThreadKey?: string,
        options?: { readonly focus?: boolean },
      ) => void)
    | undefined;
  /** Attaches a captured screenshot to the message being written. Returns
   *  whether it actually attached, so the panel confirms only what happened. */
  onScreenshot?:
    | ((input: { dataUrl: string; name: string }, originThreadKey?: string) => boolean)
    | undefined;
  /** Attaches a drawing made on the page: one chip carrying its picture. */
  onDrawing?: ((context: DrawingContext, originThreadKey?: string) => void) | undefined;
  /** Attaches the page's reported errors to the message as a text file. */
  onAttachPageErrors?:
    | ((attachment: { name: string; text: string }, originThreadKey?: string) => void)
    | undefined;
  /** An element to show again, requested from a composer chip. */
  pendingReveal?: PickedElementContextDraft | null | undefined;
  onRevealHandled?: (() => void) | undefined;
}

export function BrowserPanel(props: BrowserPanelProps) {
  const expanded = useBrowserPanelStore((store) => store.expanded);
  const toggleExpanded = useBrowserPanelStore((store) => store.toggleExpanded);
  const primaryDescriptor = usePrimaryEnvironmentDescriptor();
  const savedDescriptor = useSavedEnvironmentRuntimeStore(
    (state) => state.byId[props.threadRef.environmentId]?.descriptor ?? null,
  );
  const descriptor =
    primaryDescriptor?.environmentId === props.threadRef.environmentId
      ? primaryDescriptor
      : savedDescriptor;
  if (!isElectron && descriptor?.capabilities.browserRemotePreview === true) {
    return (
      <BrowserRemoteView
        threadRef={props.threadRef}
        flexGrow={props.flexGrow}
        expanded={expanded}
        onToggleExpanded={toggleExpanded}
        onClose={props.onClose}
        onScreenshot={props.onScreenshot}
      />
    );
  }
  return <DesktopBrowserPanel {...props} />;
}

function DesktopBrowserPanel({
  threadRef,
  projectId = null,
  flexGrow,
  onClose,
  onPickElement,
  onScreenshot,
  onDrawing,
  onAttachPageErrors,
  pendingReveal,
  onRevealHandled,
}: BrowserPanelProps) {
  const browserState = useBrowserPanelStore((store) =>
    selectThreadBrowserState(store.browserStateByThreadKey, threadRef),
  );
  const browserOwnership = useBrowserPanelStore((store) =>
    selectThreadBrowserOwnership(store.browserOwnershipByThreadKey, threadRef),
  );
  const setTabUrl = useBrowserPanelStore((store) => store.setTabUrl);
  const setTabViewport = useBrowserPanelStore((store) => store.setTabViewport);
  const openTab = useBrowserPanelStore((store) => store.openTab);
  const selectTab = useBrowserPanelStore((store) => store.selectTab);
  const markBrowserUserControlled = useBrowserPanelStore(
    (store) => store.markBrowserUserControlled,
  );
  const expanded = useBrowserPanelStore((store) => store.expanded);
  const toggleExpanded = useBrowserPanelStore((store) => store.toggleExpanded);
  const deviceToolbarOpen = useBrowserPanelStore((store) => store.deviceToolbarOpen);
  const toggleDeviceToolbar = useBrowserPanelStore((store) => store.toggleDeviceToolbar);
  const appearance = useBrowserPanelStore((store) => store.appearance);
  const setAppearance = useBrowserPanelStore((store) => store.setAppearance);
  const setTabZoom = useBrowserPanelStore((store) => store.setTabZoom);
  const pendingApprovals = useBrowserPanelStore((store) =>
    selectPendingBrowserApprovals(store.pendingApprovalsByThreadKey, threadRef),
  );
  const pendingApproval = pendingApprovals[0] ?? null;
  const {
    approveHost,
    setProjectPolicy,
    removeHost,
    removeTrustedCertificate,
    projectPolicy,
    defaultPolicy,
    access,
    projectId: approvalsProjectId,
  } = useBrowserApprovals(threadRef, projectId);
  const { resolvedTheme } = useTheme();
  // The project's profile, or the one its computer's projects share. Tabs are
  // not rendered until it is known: a webview's partition is fixed when it
  // attaches.
  const profile = useBrowserProfile(threadRef.environmentId, projectId);
  const partition = profile.status === "ready" ? profile.partition : null;
  const sharedProfile = profile.status === "ready" && profile.shared;
  const browserSignIns = useSettings((settings) => settings.browserSignIns);

  const guestColorScheme = appearance === "system" ? resolvedTheme : appearance;

  const activeTab = selectActiveTab(browserState);
  const activeTabId = activeTab?.id ?? "";
  const ephemeralProfile = useEphemeralBrowserProfile(
    threadRef.environmentId,
    projectId,
    activeTab?.ephemeral === true ? (activeTab.ephemeralSessionId ?? activeTab.id) : null,
  );
  const activePartition =
    activeTab?.ephemeral === true
      ? ephemeralProfile.status === "ready"
        ? ephemeralProfile.partition
        : null
      : partition;
  const isSharedActivePartition = activeTab?.ephemeral !== true && sharedProfile;

  // The pages themselves live in the app-wide browser layer, which draws them
  // over this panel's page area while it is on screen and keeps them running
  // when it is not. The elements are in a registry for everything here that
  // talks to a page.
  const webviewFor = useCallback(
    (tabId: string) => getPreviewWebview(threadRef, tabId) as PreviewWebview | null,
    [threadRef],
  );
  const navState = useBrowserLiveStore(
    (store) => store.navStateByThreadKey[scopedThreadKey(threadRef)] ?? IDLE_NAV_STATE,
  );
  const overlayElement = useBrowserLiveStore((store) => store.overlayElement);
  const [addressDraft, setAddressDraft] = useState(activeTab?.url ?? "");
  const visitedUrls = useBrowserPanelStore((store) => store.visitedUrls);
  const activeUrl = activeTab?.url ?? null;

  // The address bar is an input the user types in, so it is only reset when the
  // page moves or the tab changes -- never on every keystroke. Back, forward
  // and loading come from the page itself, which reports them as it comes on
  // screen.
  useEffect(() => {
    setAddressDraft(activeUrl ?? "");
  }, [activeUrl, activeTabId]);

  /**
   * This panel is the thread's browser on screen while it is mounted: its
   * pages start if they were not running, the layer draws them here, and the
   * environment routes the thread's agent requests to this client.
   *
   * Leaving the screen keeps them running -- a thread switch, Settings -- unless
   * the panel was closed, which closes the pages too.
   */
  useEffect(() => {
    if (projectId !== null) {
      useBrowserLiveStore.getState().ensureLive(threadRef, projectId);
    }
    useBrowserLiveStore.getState().setShown(threadRef);
    claimThreadBrowser(threadRef);
    return () => {
      const live = useBrowserLiveStore.getState();
      if (live.shownThreadKey === scopedThreadKey(threadRef)) {
        live.setShown(null);
      }
      const stillOpen = selectThreadBrowserState(
        useBrowserPanelStore.getState().browserStateByThreadKey,
        threadRef,
      ).open;
      if (!stillOpen) {
        closeThreadBrowser(threadRef);
      }
    };
  }, [projectId, threadRef]);

  // Which tab is the agent's and what it is doing there, so it is visible
  // working rather than silently changing things. Produced by the automation
  // mount, which runs whether or not this panel is here. Its pointer is drawn
  // with the page it touched, by that page's frame.
  const agentState = useBrowserPanelStore((store) =>
    selectThreadAgentState(store.agentStateByThreadKey, threadRef),
  );
  const setAgentTab = useBrowserPanelStore((store) => store.setAgentTab);
  const setAgentActivity = useBrowserPanelStore((store) => store.setAgentActivity);
  const agentTabId = agentState.tabId;
  const agentActivity = agentState.activity as AgentActivity | null;
  const activeAgentLabel = (() => {
    const entries = Object.values(agentState.agentsById ?? {});
    if (agentActivity !== null) {
      const match = entries.find((entry) => entry.activity?.sequence === agentActivity.sequence);
      if (match?.label) return match.label;
    }
    if (agentTabId !== null) {
      const match = entries.find((entry) => entry.tabId === agentTabId && entry.label);
      if (match?.label) return match.label;
    }
    return null;
  })();

  const activeWebview = () => webviewFor(activeTabId) ?? null;

  // Host rather than hostname: on a dev box every page is localhost and the
  // port is the only thing telling two captures apart.
  const screenshotName = useCallback(() => {
    try {
      return new URL(activeUrl ?? "").host.replace(":", "-") || "page";
    } catch {
      return "page";
    }
  }, [activeUrl]);

  /*
   * The agent keeps its tab. Opening a tab, or switching to one, is yours to do
   * and does not move it.
   *
   * This was briefly the opposite -- an idle agent handed its tab over to
   * whichever one you were looking at -- and that was wrong twice over. "Idle"
   * was measured per operation rather than per turn, so opening a tab in the
   * gap between two of the agent's own actions stole the page mid-task. And it
   * was solving a problem that no longer exists: the agent could not see other
   * tabs when I wrote it, so following you was the only way it could ever end
   * up somewhere useful. It can see them now, and move itself, and say so when
   * it does.
   *
   * Which leaves the arrangement people expect from tabs. Yours are yours to
   * browse; its tab is marked in the strip and one click away from the activity
   * line, and it goes only where it decides to go.
   */

  useEffect(() => {
    // The agent's tab has been closed. Letting go here is what makes its next
    // action pick up the tab the user is actually looking at.
    if (agentTabId !== null && !browserState.tabs.some((tab) => tab.id === agentTabId)) {
      setAgentTab(threadRef, null);
      setAgentActivity(threadRef, null);
    }
  }, [agentTabId, browserState.tabs, setAgentActivity, setAgentTab, threadRef]);

  // The page area: the layer anchors the visible page to it, and pages kept
  // running off screen keep its size.
  const viewportAreaRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const element = viewportAreaRef.current;
    if (element === null) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry !== undefined && entry.contentRect.width > 0 && entry.contentRect.height > 0) {
        useBrowserLiveStore.getState().setSlotSize({
          width: Math.round(entry.contentRect.width),
          height: Math.round(entry.contentRect.height),
        });
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const addressRef = useRef<HTMLInputElement | null>(null);
  const deletingRef = useRef(false);

  const completeAddress = useCallback(
    (typed: string) => {
      setAddressDraft(typed);
      if (deletingRef.current) {
        return;
      }
      const completion = completeUrl(typed, visitedUrls);
      if (completion === null) {
        return;
      }
      // The completion goes in the field with the part you did not type
      // selected, so carrying on typing overwrites it and Enter accepts it.
      // This is what every address bar does, and the reason it never feels
      // like the field is arguing with you.
      setAddressDraft(completion);
      requestAnimationFrame(() => {
        addressRef.current?.setSelectionRange(typed.length, completion.length);
      });
    },
    [visitedUrls],
  );

  const loadAddress = useCallback(
    (tabId: string, url: string, allowed: BrowserSiteAccess) => {
      setTabUrl(threadRef, tabId, url);
      const webview = webviewFor(tabId);
      // Armed before the page loads rather than on the next render: a site that
      // redirects on arrival would otherwise be judged against the allowlist as
      // it stood a moment before the user approved it.
      const webContentsId =
        webview === null ? null : callWhenReady(() => webview.getWebContentsId());
      if (webContentsId !== null) {
        pushNavigationPolicy(webContentsId, allowed);
      }
      // Swallowed rather than surfaced: a page that redirects on arrival
      // aborts the load it interrupts, and a load the navigation guard refuses
      // already asks its question through the approval bar. Left unhandled,
      // either one dumps a GUEST_VIEW_MANAGER_CALL rejection on the console.
      callWhenReady(() => void webview?.loadURL(url).catch(() => {}));
    },
    [setTabUrl, threadRef, webviewFor],
  );

  /**
   * Going somewhere yourself is approval.
   *
   * Typing an address, or picking a local server, is the user saying where the
   * browser should be -- so the site is recorded for the project without a
   * prompt. Being asked to approve the page you just asked for would read as
   * the app not listening.
   */
  const openAddress = useCallback(
    (tabId: string, url: string) => loadAddress(tabId, url, approveHost(hostOf(url))),
    [approveHost, loadAddress],
  );

  const submitAddress = useCallback(
    (event: React.FormEvent) => {
      event.preventDefault();
      const entry = resolveAddressEntry(addressDraft);
      if (entry === null || activeTabId === "") {
        return;
      }
      openAddress(
        activeTabId,
        entry.kind === "url"
          ? entry.url
          : browserSearchUrl(getClientSettings().browserSearchEngine, entry.query),
      );
    },
    [activeTabId, addressDraft, openAddress],
  );

  /**
   * Allowing the site and going there are one act.
   *
   * An agent's request loads into the agent's own tab rather than whichever
   * one is in front, so the next thing the agent looks at is the page it asked
   * for instead of an approval it has no way to notice. A page's blocked
   * navigation resumes in the tab it happened in -- the user may have been
   * browsing that tab themselves, and their page landing in the agent's tab
   * would be the very mix-up this bar exists to avoid.
   */
  const answerPendingApproval = useCallback(
    (decision: BrowserApprovalDecision) => {
      if (pendingApproval === null) {
        return;
      }
      // An agent's request waiting on this question loads the page itself once
      // told; loading it here as well would load it twice.
      if (answerBrowserApproval(threadRef, pendingApproval, decision) === "done") {
        return;
      }
      if (pendingApproval.certificate !== undefined) {
        // Trusting the certificate and loading the page again are one act, in
        // the tab the page was refused in. The page is handed the trust before
        // it loads (see `openAddress`).
        if (approvalsProjectId === null) return;
        trustCertificateForProject(approvalsProjectId, {
          host: pendingApproval.host,
          fingerprint: pendingApproval.certificate.fingerprint,
        });
        const refusedTab =
          pendingApproval.tabId !== null &&
          browserState.tabs.some((tab) => tab.id === pendingApproval.tabId)
            ? pendingApproval.tabId
            : activeTabId;
        if (refusedTab !== "") openAddress(refusedTab, pendingApproval.url);
        return;
      }
      if (decision === "allowAllSites") {
        setProjectPolicy("any");
      }
      if (pendingApproval.newTab !== undefined) {
        // The page asked for a tab of its own, so allowing opens one beside it
        // rather than loading the site over the page that asked -- and every
        // other tab waiting on the same site with it: two links Cmd-clicked to
        // one site are two tabs, not two questions. As when no question is
        // needed, a tab comes to the front only over the page that asked.
        approveHost(pendingApproval.host);
        const store = useBrowserPanelStore.getState();
        for (const request of pendingApprovals) {
          if (
            request.newTab === undefined ||
            request.waiting ||
            request.host !== pendingApproval.host
          ) {
            continue;
          }
          store.removeBrowserApproval(threadRef, request.id);
          store.openTabFromPage(threadRef, {
            openerTabId: request.tabId,
            url: request.url,
            activate: !request.newTab.background && request.tabId === activeTabId,
          });
        }
        return;
      }
      const blockedTabId =
        pendingApproval.tabId !== null &&
        browserState.tabs.some((tab) => tab.id === pendingApproval.tabId)
          ? pendingApproval.tabId
          : null;
      const targetTabId =
        blockedTabId ??
        (agentTabId !== null && browserState.tabs.some((tab) => tab.id === agentTabId)
          ? agentTabId
          : activeTabId);
      if (targetTabId === "") {
        approveHost(pendingApproval.host);
        return;
      }
      openAddress(targetTabId, pendingApproval.url);
    },
    [
      activeTabId,
      agentTabId,
      approvalsProjectId,
      approveHost,
      browserState.tabs,
      openAddress,
      pendingApproval,
      pendingApprovals,
      setProjectPolicy,
      threadRef,
    ],
  );

  /**
   * Which page tool is armed, or null when the pointer belongs to the page.
   *
   * One piece of state for all four: they are the same act of pointing at the
   * page, they all want the pointer, and only one can be live. Kept here rather
   * than in the store because what they act on -- the guest document, and any
   * ink on it -- dies with the page, so a remembered mode would light the
   * control up over nothing.
   */
  const [armedTool, setArmedTool] = useState<PageTool | null>(null);
  // Read inside the pick/draw round trips, which outlive the render that started them.
  const armedToolRef = useRef<PageTool | null>(null);
  const [selectedTool, setSelectedTool] = useState<PageTool>("element");
  const mountedRef = useRef(true);
  const toolSessionRef = useRef(0);
  const activeOverlayRef = useRef<{
    webContentsId: number;
    tabId: string;
    kind: "pick" | "ink" | "none";
    hasParkedInk: boolean;
  } | null>(null);
  const threadKey = scopedThreadKey(threadRef);

  const teardownActiveOverlay = useCallback(() => {
    toolSessionRef.current += 1;
    const current = activeOverlayRef.current;
    activeOverlayRef.current = null;
    armedToolRef.current = null;
    if (current === null) {
      return;
    }
    setPageHasAnnotation(threadRef, current.tabId, false);
    if (current.kind === "pick") {
      void window.desktopBridge?.previewCancelPick?.({ webContentsId: current.webContentsId });
    }
    if (current.kind === "ink" || current.hasParkedInk) {
      void window.desktopBridge?.previewSetAnnotationMode?.({
        webContentsId: current.webContentsId,
        mode: null,
      });
    }
  }, [threadRef]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      teardownActiveOverlay();
    };
  }, [teardownActiveOverlay]);

  const armTool = useCallback(
    async (requested: PageTool | null, options?: { readonly toggle?: boolean }) => {
      const webview = webviewFor(activeTabId);
      if (webview === null || webview === undefined || !isElectron) {
        return;
      }
      const webContentsId = callWhenReady(() => webview.getWebContentsId());
      if (webContentsId === null) {
        return;
      }
      const tabIdAtStart = activeTabId;
      const previous = armedToolRef.current;
      // Pressing the lit control puts the tool away, which for ink is also how
      // you clear it: putting the pen down and being done are the same moment.
      // Reaching into the menu does not toggle, though -- choosing a tool from
      // a list means use this one, and having it turn the tool off because it
      // happened to already be on reads as the menu being broken.
      const next = options?.toggle !== false && previous === requested ? null : requested;
      const stayingInInk = isInkTool(previous) && isInkTool(next);
      const mySession = stayingInInk ? toolSessionRef.current : ++toolSessionRef.current;

      if (isInkTool(previous) && !isInkTool(next)) {
        // Parked, not binned. A drawing you have not attached yet is unsent
        // work, and reaching for the picker to name something inside what you
        // just circled should not throw the circle away. Pressing the lit pen
        // is how you clear it, and that comes through here as next === null.
        await window.desktopBridge?.previewSetAnnotationMode?.({
          webContentsId,
          mode: next === null ? null : "idle",
        });
      } else if (previous !== null && !isInkTool(previous)) {
        await window.desktopBridge?.previewCancelPick?.({ webContentsId });
      }

      if (!mountedRef.current || toolSessionRef.current !== mySession) {
        return;
      }

      const hadParkedInk =
        (isInkTool(previous) && next !== null && !isInkTool(next)) ||
        (activeOverlayRef.current?.tabId === tabIdAtStart &&
          activeOverlayRef.current.hasParkedInk &&
          !(isInkTool(previous) && next === null));

      armedToolRef.current = next;
      setArmedTool(next);
      if (next === null) {
        if (hadParkedInk) {
          activeOverlayRef.current = {
            webContentsId,
            tabId: tabIdAtStart,
            kind: "none",
            hasParkedInk: true,
          };
        } else {
          activeOverlayRef.current = null;
          setPageHasAnnotation(threadRef, tabIdAtStart, false);
        }
        return;
      }

      setPageHasAnnotation(threadRef, tabIdAtStart, true);
      activeOverlayRef.current = {
        webContentsId,
        tabId: tabIdAtStart,
        kind: isInkTool(next) ? "ink" : "pick",
        hasParkedInk: isInkTool(next) ? false : hadParkedInk,
      };

      if (isInkTool(next)) {
        try {
          // Straight to the new mode when moving between the pen and the eraser:
          // the eraser exists to fix the stroke you just drew, and clearing on
          // the way there would leave nothing to fix.
          await window.desktopBridge?.previewSetAnnotationMode?.({ webContentsId, mode: next });
          if (!mountedRef.current || toolSessionRef.current !== mySession) {
            return;
          }
          // One wait covers a stretch with the pen, including trips to the
          // eraser. Coming back after using another tool starts a fresh one,
          // because parking the ink settled the last.
          if (stayingInInk) {
            return;
          }
          for (;;) {
            const drawing = await window.desktopBridge?.previewAwaitDrawing?.({ webContentsId });
            if (!mountedRef.current || toolSessionRef.current !== mySession) {
              return;
            }
            if (drawing === null || drawing === undefined) {
              // User clicked Cancel or pressed Esc inside the drawing bar (or the
              // page navigated/detached): clear the ink and disarm the toolbar.
              await window.desktopBridge?.previewSetAnnotationMode?.({ webContentsId, mode: null });
              if (mountedRef.current && toolSessionRef.current === mySession) {
                activeOverlayRef.current = null;
                setPageHasAnnotation(threadRef, tabIdAtStart, false);
                armedToolRef.current = null;
                setArmedTool(null);
              }
              return;
            }
            // Photographed before the marks come down, because the ink is half of
            // what the drawing says.
            let shot: { readonly dataUrl: string } | undefined;
            try {
              shot = await window.desktopBridge?.previewScreenshot?.({ webContentsId });
            } catch {
              shot = undefined;
            }
            if (!mountedRef.current || toolSessionRef.current !== mySession) {
              return;
            }
            if (shot !== undefined && shot.dataUrl.slice(shot.dataUrl.indexOf(",") + 1) !== "") {
              // One thing, because it was one act. The picture and whatever the
              // closed strokes went round travel together behind a single chip
              // rather than scattering across the composer.
              onDrawing?.(
                {
                  note: drawing.note,
                  imageDataUrl: shot.dataUrl,
                  url: activeUrl ?? "",
                  // An explicit arrow: map would pass the index into the optional
                  // groupId parameter.
                  elements: drawing.elements.map((element) => pickedElementFromPreview(element)),
                },
                threadKey,
              );
              await window.desktopBridge?.previewSetAnnotationMode?.({ webContentsId, mode: null });
              if (mountedRef.current && toolSessionRef.current === mySession) {
                activeOverlayRef.current = null;
                setPageHasAnnotation(threadRef, tabIdAtStart, false);
                armedToolRef.current = null;
                setArmedTool(null);
              }
              return;
            }
            // Capture failed: keep the strokes and restore the attach bar so the
            // user can retry without redrawing from scratch.
            toastManager.add(
              failureNotice({
                title: "Couldn't attach the drawing",
                reason: "The page did not produce an image. Try again.",
              }),
            );
            const resumeMode = isInkTool(armedToolRef.current) ? armedToolRef.current : next;
            await window.desktopBridge?.previewSetAnnotationMode?.({
              webContentsId,
              mode: resumeMode,
            });
            if (!mountedRef.current || toolSessionRef.current !== mySession) {
              return;
            }
          }
        } catch {
          if (mountedRef.current && toolSessionRef.current === mySession) {
            void window.desktopBridge?.previewSetAnnotationMode?.({ webContentsId, mode: null });
            activeOverlayRef.current = null;
            setPageHasAnnotation(threadRef, tabIdAtStart, false);
            armedToolRef.current = null;
            setArmedTool(null);
          }
        }
        return;
      }
      try {
        // Annotating is a session, not a shot. Working through a page of
        // feedback means many notes in a row, so attaching one settles it into
        // the composer and re-arms the picker for the next. An empty result is
        // the session ending -- escape with nothing chosen, another tool
        // taking over, or the page navigating away -- and breaks the loop.
        for (;;) {
          const elements = await window.desktopBridge?.previewPickElement?.({
            webContentsId,
            colorScheme: guestColorScheme,
            mode: next,
          });
          if (!mountedRef.current || toolSessionRef.current !== mySession) {
            break;
          }
          const count = elements?.length ?? 0;
          if (count === 0) {
            break;
          }
          // Several elements from one resolution are one annotation sharing
          // one note, and the id is what keeps them together downstream.
          const groupId = count > 1 ? crypto.randomUUID() : null;
          // Keep focus in the page while annotating stays armed so continuous
          // multi-element picking is not interrupted by composer refocus.
          for (const element of elements ?? []) {
            onPickElement?.(element, groupId, threadKey, { focus: false });
          }
          if (armedToolRef.current !== next) {
            break;
          }
        }
      } finally {
        // Only if nothing else took the pointer while this was waiting: arming
        // another tool cancels this pick, and its resolution must not then
        // disarm the tool that replaced it.
        if (mountedRef.current && toolSessionRef.current === mySession) {
          const parkedInk = activeOverlayRef.current?.hasParkedInk === true;
          if (parkedInk) {
            activeOverlayRef.current = {
              webContentsId,
              tabId: tabIdAtStart,
              kind: "none",
              hasParkedInk: true,
            };
          } else {
            activeOverlayRef.current = null;
            setPageHasAnnotation(threadRef, tabIdAtStart, false);
          }
          if (armedToolRef.current === next) {
            armedToolRef.current = null;
            setArmedTool(null);
          }
        }
      }
    },
    [
      activeTabId,
      activeUrl,
      guestColorScheme,
      onDrawing,
      onPickElement,
      threadKey,
      threadRef,
      webviewFor,
    ],
  );

  // Everything these tools act on lives in the guest document, which a new
  // address replaces. Switching tabs is the same story: tear down any overlay
  // left on the previous tab before clearing local state.
  const activeTabUrl = activeTab?.url ?? null;
  useEffect(() => {
    teardownActiveOverlay();
    setArmedTool(null);
  }, [activeTabUrl, activeTabId, teardownActiveOverlay]);

  // The webview find-in-page is aimed at, fixed at open: the matches live in
  // one document, and the bar closes rather than silently retargeting when
  // the page or the tab changes underneath it.
  const [findTarget, setFindTarget] = useState<PreviewWebview | null>(null);
  useEffect(() => {
    setFindTarget(null);
  }, [activeTabUrl, activeTabId]);

  const openFindBar = useCallback(() => {
    const webview = webviewFor(activeTabId);
    if (webview !== null) {
      setFindTarget(webview);
    }
  }, [activeTabId, webviewFor]);

  // Find and address-bar keys while focus is in the app chrome. Capture
  // phase, because whichever component holds focus (the composer, most of
  // the time) must not swallow a browser shortcut on its way here. Reload
  // and zoom stay with the application menu in the chrome; pressed inside
  // the page they arrive through the command channel below instead.
  useEffect(() => {
    if (!isElectron) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !isPlainModShortcut(event)) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "f") {
        // The chat has a find of its own: the page's answers only where the
        // reader is in the panel, or where the chat's cannot open.
        if (resolveFindShortcutOwner() !== "browser") {
          return;
        }
        event.preventDefault();
        openFindBar();
      } else if (key === "l") {
        // Do not hijack Cmd/Ctrl+L when a modal dialog or terminal owns focus.
        const active = document.activeElement;
        if (active instanceof Element && active.closest('[role="dialog"], .xterm') !== null) {
          return;
        }
        event.preventDefault();
        addressRef.current?.focus();
        addressRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [openFindBar]);

  const closeTab = useCallback(
    (tabId: string) => {
      if (closeBrowserTab(threadRef, projectId, tabId)) {
        onClose();
      }
    },
    [onClose, projectId, threadRef],
  );

  // Browser gestures the renderer cannot see itself, forwarded by the
  // desktop: the mouse's back/forward buttons (window-level app commands on
  // Windows), and browser shortcuts pressed inside the guest page, which
  // keeps its own keystrokes.
  const reloadActiveTab = useCallback(
    (ignoreCache = false) => {
      const webview = webviewFor(activeTabId);
      if (webview === null) {
        return;
      }
      const targetUrl = activeTab?.url ?? null;
      const currentUrl = callWhenReady(() => webview.getURL());
      if (
        targetUrl !== null &&
        targetUrl !== "" &&
        targetUrl !== "about:blank" &&
        (currentUrl === "" || currentUrl === "about:blank")
      ) {
        const webContentsId = callWhenReady(() => webview.getWebContentsId());
        const loadTarget = () => {
          if (webviewFor(activeTabId) !== webview) return;
          const latestUrl = callWhenReady(() => webview.getURL());
          if (latestUrl !== "" && latestUrl !== "about:blank") return;
          callWhenReady(() => void webview.loadURL(targetUrl).catch(() => {}));
        };
        if (
          webContentsId !== null &&
          window.desktopBridge?.previewSetNavigationPolicy !== undefined
        ) {
          void pushNavigationPolicy(webContentsId, access).then(loadTarget);
        } else {
          loadTarget();
        }
        return;
      }
      callWhenReady(() => {
        if (ignoreCache) {
          webview.reloadIgnoringCache();
        } else {
          webview.reload();
        }
      });
    },
    [access, activeTab?.url, activeTabId, webviewFor],
  );

  useEffect(() => {
    const subscribe = window.desktopBridge?.onPreviewBrowserCommand;
    if (subscribe === undefined) {
      return;
    }
    return subscribe((command) => {
      if (command === "find") {
        openFindBar();
        return;
      }
      if (command === "address") {
        addressRef.current?.focus();
        addressRef.current?.select();
        return;
      }
      if (command === "zoom-in" || command === "zoom-out" || command === "zoom-reset") {
        if (activeTab !== null) {
          setTabZoom(
            threadRef,
            activeTab.id,
            command === "zoom-reset"
              ? 1
              : steppedZoom(activeTab.zoomFactor, command === "zoom-in" ? 1 : -1),
          );
        }
        return;
      }
      if (command === "close-tab") {
        if (activeTabId !== "") {
          closeTab(activeTabId);
        }
        return;
      }
      if (command === "reload") {
        reloadActiveTab(false);
        return;
      }
      if (command === "hard-reload") {
        reloadActiveTab(true);
        return;
      }
      const webview = webviewFor(activeTabId);
      if (webview === null) {
        return;
      }
      callWhenReady(() => {
        if (command === "back" && webview.canGoBack()) {
          webview.goBack();
        } else if (command === "forward" && webview.canGoForward()) {
          webview.goForward();
        }
      });
    });
  }, [
    activeTab,
    activeTabId,
    closeTab,
    openFindBar,
    reloadActiveTab,
    setTabZoom,
    threadRef,
    webviewFor,
  ]);

  // Errors the page has reported since it last navigated, polled while the
  // panel is up. The collection lives in the desktop process alongside the
  // CDP attachment; a light status call every few seconds is what turns it
  // into a visible badge rather than something only the agent ever reads.
  const [pageErrors, setPageErrors] = useState<PageErrorItem[]>([]);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [diagnosticsTab, setDiagnosticsTab] = useState<DiagnosticsDrawerTab>("console");
  const getActiveWebContentsId = useCallback(() => {
    const webview = webviewFor(activeTabId);
    return webview === null ? null : callWhenReady(() => webview.getWebContentsId());
  }, [activeTabId, webviewFor]);
  const openActiveDevTools = useCallback(() => {
    const id = getActiveWebContentsId();
    if (id !== null) {
      void window.desktopBridge?.previewOpenDevTools?.({ webContentsId: id });
    }
  }, [getActiveWebContentsId]);
  useEffect(() => {
    setPageErrors([]);
    if (!isElectron || activeTabId === "") {
      return;
    }
    let cancelled = false;
    const poll = async () => {
      const webview = webviewFor(activeTabId);
      const status = window.desktopBridge?.previewStatus;
      if (webview === null || status === undefined) {
        return;
      }
      try {
        const webContentsId = callWhenReady(() => webview.getWebContentsId());
        if (webContentsId === null) {
          return;
        }
        const next = await status({ webContentsId });
        if (!cancelled) {
          setPageErrors(distillPageErrors(next));
        }
      } catch {
        // Mid-navigation or not yet attached; the next poll answers.
      }
    };
    void poll();
    const interval = window.setInterval(() => void poll(), 3000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [activeTabId, activeTabUrl, webviewFor]);

  // Escape puts an armed tool away even before the pointer has entered the
  // page: until then, key presses land in the app, not in the guest document
  // where the overlay listens for them. A consumed escape belongs to whatever
  // consumed it -- a menu or dialog closing must not also disarm the tool.
  useEffect(() => {
    if (armedTool === null) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) {
        return;
      }
      event.preventDefault();
      void armTool(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [armedTool, armTool]);

  // A reveal request arrives from the composer, which cannot know which tab is
  // showing the page it came from -- or whether the panel was even open. The
  // panel resolves that here: it prefers a tab already on that URL, falls back
  // to the active one, and reports when the element has since gone.
  const [revealMissing, setRevealMissing] = useState<string | null>(null);
  useEffect(() => {
    if (pendingReveal === null || pendingReveal === undefined || !isElectron) {
      return;
    }
    let cancelled = false;
    const run = async () => {
      const onSameUrl = browserState.tabs.find((tab) => tab.url === pendingReveal.url);
      if (onSameUrl !== undefined && onSameUrl.id !== activeTabId) {
        selectTab(threadRef, onSameUrl.id);
        // Let the newly active tab mount before asking it for anything.
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
      if (cancelled) return;
      const targetId = onSameUrl?.id ?? activeTabId;
      const webview = webviewFor(targetId);
      if (webview === null || webview === undefined) {
        onRevealHandled?.();
        return;
      }
      const webContentsId = callWhenReady(() => webview.getWebContentsId());
      if (webContentsId === null) {
        onRevealHandled?.();
        return;
      }
      const found = await window.desktopBridge?.previewRevealElement?.({
        webContentsId,
        selector: pendingReveal.selector,
        ...(pendingReveal.containerPath === undefined || pendingReveal.containerPath.length === 0
          ? {}
          : { containerPath: pendingReveal.containerPath }),
      });
      if (cancelled) return;
      setRevealMissing(found === true ? null : pendingReveal.id);
      onRevealHandled?.();
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [activeTabId, browserState.tabs, onRevealHandled, pendingReveal, selectTab, threadRef]);

  // The notice clears itself: it answers a question the user just asked and
  // has no meaning a moment later.
  useEffect(() => {
    if (revealMissing === null) {
      return;
    }
    const timer = setTimeout(() => setRevealMissing(null), 4000);
    return () => clearTimeout(timer);
  }, [revealMissing]);

  // Loopback-only hardware/fullscreen permission prompts survive thread switches
  // in the app-wide permission store (`BrowserHostLayer` also retains the bridge subscription).
  const permissionPrompts = useBrowserPermissionStore((store) => store.prompts);
  const answerPermissionPrompt = useBrowserPermissionStore((store) => store.answerPrompt);
  useEffect(() => retainBrowserPermissionSubscription(), []);

  const activePermissionPrompt = (() => {
    if (permissionPrompts.length === 0) return null;
    const threadContentsIds = new Set<number>();
    let activeContentsId: number | null = null;
    for (const tab of browserState.tabs) {
      const wv = webviewFor(tab.id);
      const id = wv === null ? null : callWhenReady(() => wv.getWebContentsId());
      if (id !== null) {
        threadContentsIds.add(id);
        if (tab.id === activeTabId) activeContentsId = id;
      }
    }
    if (activeContentsId !== null) {
      const forActive = permissionPrompts.find((p) => p.webContentsId === activeContentsId);
      if (forActive !== undefined) return forActive;
    }
    return permissionPrompts.find((p) => threadContentsIds.has(p.webContentsId)) ?? null;
  })();

  // Signing in with the user's own Chrome. The tab that started it has the bar,
  // and only that tab goes to the signed-in page.
  const chromeSignInSteps = useChromeSignInStore((store) => store.steps);
  const chromeSignIn = (() => {
    const webContentsId = getActiveWebContentsId();
    const step = webContentsId === null ? undefined : chromeSignInSteps[webContentsId];
    if (webContentsId === null || step === undefined) return null;
    if ("host" in step && step.host !== hostOf(activeUrl ?? "")) return null;
    return { webContentsId, step };
  })();
  const startChromeSignIn = () => {
    const webContentsId = getActiveWebContentsId();
    if (webContentsId === null) return;
    void useChromeSignInStore.getState().start(webContentsId, hostOf(activeUrl ?? ""));
  };
  const copyChromeSignIn = (webContentsId: number, tabId: string, confirmedSite?: string) => {
    void useChromeSignInStore
      .getState()
      .copy(webContentsId, hostOf(activeUrl ?? ""), confirmedSite)
      .then((copied) => {
        if (copied === null) return;
        const host = hostOf(copied.url);
        if (isBrowserHostAllowed(host, access)) {
          loadAddress(tabId, copied.url, access);
        } else {
          // Chrome chose this address, not the user, so the project asks about
          // it as it would if the page had gone there itself.
          useBrowserPanelStore.getState().enqueueBrowserApproval(threadRef, {
            id: nextBrowserApprovalId(),
            waiting: false,
            host,
            url: copied.url,
            source: "page",
            fromHost: hostOf(activeUrl ?? "") || null,
            tabId,
          });
        }
        toastManager.add({
          type: "success",
          title: `Copied ${copied.site} sign-in`,
          ...(copied.skipped > 0
            ? {
                description: `Skipped ${copied.skipped} cookie${copied.skipped === 1 ? "" : "s"}. Some pages may still ask you to sign in.`,
              }
            : {}),
        });
      });
  };

  // Reproducible browser flow recording (DOM steps + video + keyframes -> composer draft).
  // Kept in an app-wide store keyed by threadKey so switching threads preserves
  // active recordings and cancels in-flight desktop starts if closed or discarded.
  const keptRecordings = useKeptBrowserRecordings(
    (state) => state[threadKey] ?? EMPTY_KEPT_RECORDINGS,
  );
  const agentClips = useAgentRecordingStore((state) => state.byThread[threadKey]);
  const recordingSession = useActiveBrowserRecordingStore(
    (state) => state.byThreadKey[threadKey] ?? null,
  );
  const [recordingTickNow, setRecordingTickNow] = useState(0);

  useEffect(() => {
    if (recordingSession === null) return;
    const timer = window.setInterval(() => {
      setRecordingTickNow(Date.now());
    }, 500);
    return () => window.clearInterval(timer);
  }, [recordingSession]);

  const stopFlowRecording = useCallback(
    (endedEarly?: "time" | "size") => {
      const active = markBrowserRecordingStopping(threadKey);
      if (active === null || active.recorder === null) return;
      const recorder = active.recorder;
      void (async () => {
        try {
          const [flow, media] = await Promise.all([
            window.desktopBridge?.previewStopFlowRecording?.({
              webContentsId: active.webContentsId,
            }),
            recorder.stop(endedEarly),
          ]);
          const resolvedFlow = flow ?? {
            startedAt: new Date(active.startedAt).toISOString(),
            durationMs: Math.max(0, Date.now() - active.startedAt),
            initialUrl: activeUrl ?? "",
            events: [],
            consoleErrors: [],
            networkFailures: [],
            truncated: false,
          };
          const summary = await handOffBrowserRecording({
            threadKey,
            threadRef,
            flow: resolvedFlow,
            media,
          });
          if (!summary.logAttached && !summary.video && summary.frames === 0) {
            toastManager.add({
              type: "info",
              title: "Composer draft is full",
              description: "Saved your recorded flow in the browser panel for download.",
            });
          } else {
            toastManager.add({
              type: "success",
              title: "Browser flow attached",
              description: `${summary.steps} step${summary.steps === 1 ? "" : "s"}${summary.video ? ", video" : ""}${summary.frames > 0 ? `, ${summary.frames} frame${summary.frames === 1 ? "" : "s"}` : ""} added to your draft.`,
            });
          }
        } catch (error: unknown) {
          toastManager.add(
            failureNotice({
              title: "Couldn't finish browser recording",
              reason: error instanceof Error ? error.message : String(error),
            }),
          );
        } finally {
          clearBrowserRecording(threadKey, active.token);
        }
      })();
    },
    [activeUrl, threadKey, threadRef],
  );

  const discardFlowRecording = useCallback(() => {
    discardBrowserRecordingForThread(threadKey);
  }, [threadKey]);

  const startFlowRecording = useCallback(() => {
    if (!isElectron || activeTabId === "") return;
    if (useActiveBrowserRecordingStore.getState().byThreadKey[threadKey] !== undefined) return;
    const webview = webviewFor(activeTabId);
    const webContentsId = webview === null ? null : callWhenReady(() => webview.getWebContentsId());
    if (webContentsId === null || window.desktopBridge?.previewStartFlowRecording === undefined) {
      toastManager.add(
        failureNotice({
          title: "Couldn't start browser recording",
          reason: "Open a page first before recording a flow.",
        }),
      );
      return;
    }
    const token = beginBrowserRecordingStart(threadKey, activeTabId, webContentsId);
    if (token === null) return;
    setRecordingTickNow(Date.now());
    void window.desktopBridge
      .previewStartFlowRecording({ webContentsId })
      .then(() => {
        const current = useActiveBrowserRecordingStore.getState().byThreadKey[threadKey];
        if (current === undefined || current.token !== token || current.status !== "starting") {
          // Discarded or closed while the start IPC was still in flight: stop
          // desktop capture immediately so it never stays active invisibly.
          void window.desktopBridge?.previewStopFlowRecording?.({ webContentsId }).catch(() => {});
          return;
        }
        const recorder = startBrowserMediaRecorder({
          captureFrame: async () => {
            const shot = await window.desktopBridge?.previewScreenshot?.({
              webContentsId,
              forAgent: true,
              jpeg: true,
            });
            return shot?.dataUrl ?? null;
          },
          onVideoFull: () => stopFlowRecording("size"),
          onTimeLimit: () => stopFlowRecording("time"),
        });
        if (!activateBrowserRecording(threadKey, token, recorder)) {
          void window.desktopBridge?.previewStopFlowRecording?.({ webContentsId }).catch(() => {});
          return;
        }
        setRecordingTickNow(Date.now());
      })
      .catch((error: unknown) => {
        clearBrowserRecording(threadKey, token);
        toastManager.add(
          failureNotice({
            title: "Couldn't start browser recording",
            reason: error instanceof Error ? error.message : String(error),
          }),
        );
      });
  }, [activeTabId, stopFlowRecording, threadKey, webviewFor]);

  /**
   * Straight into the composer rather than onto the clipboard.
   *
   * It used to write the data URL to the clipboard as text, which looked like
   * nothing happening and pasted a wall of base64. A screenshot is evidence for
   * the message being written, and everything else picked from the page already
   * attaches itself -- making this one a copy-then-paste errand would be the
   * odd one out.
   */
  /** The camera button briefly becomes a check after a capture attaches.
   *  Deliberately the whole confirmation: a flash over the page read as an
   *  event, and a screenshot landing where you sent it only needs a nod. */
  const [captureConfirmed, setCaptureConfirmed] = useState(false);
  const captureConfirmTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (captureConfirmTimerRef.current !== null) {
        window.clearTimeout(captureConfirmTimerRef.current);
      }
    };
  }, []);

  const confirmCapture = useCallback(() => {
    setCaptureConfirmed(true);
    if (captureConfirmTimerRef.current !== null) {
      window.clearTimeout(captureConfirmTimerRef.current);
    }
    captureConfirmTimerRef.current = window.setTimeout(() => setCaptureConfirmed(false), 1400);
  }, []);

  /**
   * Where the new-tab button sits: after the last tab while there is room --
   * next to what it acts on, and away from the close-panel control it is not
   * -- docking at the strip's right edge once the tabs overflow, where it
   * would otherwise scroll away with them. The comparison uses a constant for
   * the button's own slot and normalises the viewport to its undocked width,
   * because docking changes both real widths and measuring them would feed
   * the answer back into the question.
   */
  const [newTabDocked, setNewTabDocked] = useState(false);
  const newTabDockedRef = useRef(false);
  const tabsRowRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const tabsRow = tabsRowRef.current;
    const viewport = tabsRow?.closest('[data-slot="scroll-area-viewport"]') ?? null;
    if (tabsRow === null || viewport === null) {
      return;
    }
    const measure = () => {
      const available =
        viewport.clientWidth + (newTabDockedRef.current ? NEW_TAB_BUTTON_SLOT_PX : 0);
      const next = tabsRow.scrollWidth + NEW_TAB_BUTTON_SLOT_PX > available;
      newTabDockedRef.current = next;
      setNewTabDocked(next);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(tabsRow);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, []);

  const visualDiffKey = visualDiffTabKey(threadKey, activeTabId);
  const pinnedBefore = useBrowserVisualDiffStore(
    (store) => store.pinnedByKey[visualDiffKey] ?? null,
  );
  const [visualDiffState, setVisualDiffState] = useState<{
    readonly tabKey: string;
    readonly comparison: VisualDiffComparison;
  } | null>(null);
  const activeVisualDiff =
    visualDiffState !== null && visualDiffState.tabKey === visualDiffKey
      ? visualDiffState.comparison
      : null;

  const captureVisualShot = useCallback(async (): Promise<PinnedBeforeCapture | null> => {
    const webview = webviewFor(activeTabId);
    if (webview === null || !isElectron) {
      return null;
    }
    const webContentsId = callWhenReady(() => webview.getWebContentsId());
    if (webContentsId === null) {
      return null;
    }
    try {
      const shot = await window.desktopBridge?.previewScreenshot?.({ webContentsId });
      if (shot === undefined || shot.dataUrl.slice(shot.dataUrl.indexOf(",") + 1) === "") {
        return null;
      }
      return {
        dataUrl: shot.dataUrl,
        width: shot.width ?? 0,
        height: shot.height ?? 0,
        url: activeUrl,
        capturedAt: new Date().toISOString(),
      };
    } catch {
      return null;
    }
  }, [activeTabId, activeUrl, webviewFor]);

  const pinBeforeCapture = useCallback(() => {
    if (activeTabId === "") return;
    const targetKey = visualDiffTabKey(threadKey, activeTabId);
    void captureVisualShot().then((capture) => {
      if (!mountedRef.current) return;
      if (capture === null) {
        toastManager.add(
          failureNotice({
            title: "Couldn't pin before capture",
            reason: "The page did not produce an image. Try again.",
          }),
        );
        return;
      }
      useBrowserVisualDiffStore.getState().pinBefore(targetKey, capture);
      setVisualDiffState((prev) => (prev?.tabKey === targetKey ? null : prev));
    });
  }, [activeTabId, captureVisualShot, threadKey]);

  const compareWithPinnedBefore = useCallback(() => {
    if (pinnedBefore === null || activeTabId === "") return;
    const targetKey = visualDiffTabKey(threadKey, activeTabId);
    void captureVisualShot().then((after) => {
      if (!mountedRef.current) return;
      if (after === null) {
        toastManager.add(
          failureNotice({
            title: "Couldn't capture after view",
            reason: "The page did not produce an image. Try again.",
          }),
        );
        return;
      }
      setVisualDiffState({
        tabKey: targetKey,
        comparison: { before: pinnedBefore, after },
      });
    });
  }, [activeTabId, captureVisualShot, pinnedBefore, threadKey]);

  const attachVisualDiffPair = useCallback(
    (explicitComparison?: VisualDiffComparison | null) => {
      if (onScreenshot === undefined) return;
      const run = async () => {
        const before = explicitComparison?.before ?? pinnedBefore;
        if (before === null) return;
        const after = explicitComparison?.after ?? (await captureVisualShot());
        if (!mountedRef.current) return;
        if (after === null) {
          toastManager.add(
            failureNotice({
              title: "Couldn't capture after view",
              reason: "The page did not produce an image. Try again.",
            }),
          );
          return;
        }
        const base = screenshotName();
        const beforeAttached = onScreenshot(
          { dataUrl: before.dataUrl, name: `before-${base}.png` },
          threadKey,
        );
        const afterAttached = beforeAttached
          ? onScreenshot({ dataUrl: after.dataUrl, name: `after-${base}.png` }, threadKey)
          : false;
        if (beforeAttached && afterAttached) {
          confirmCapture();
        }
      };
      void run();
    },
    [captureVisualShot, confirmCapture, onScreenshot, pinnedBefore, screenshotName, threadKey],
  );

  const captureScreenshot = useCallback(() => {
    const webview = webviewFor(activeTabId);
    if (webview === null || !isElectron) {
      return;
    }
    // Every way this can fail says so. This used to fall through silently on an
    // empty capture or a rejected IPC call, which looked exactly like success
    // until the composer turned out to be missing the image.
    const captureFailed = () => {
      toastManager.add(
        failureNotice({
          title: "Couldn't take the screenshot",
          reason: "The page did not produce an image. Try again.",
        }),
      );
    };
    const webContentsId = callWhenReady(() => webview.getWebContentsId());
    if (webContentsId === null) {
      captureFailed();
      return;
    }
    void window.desktopBridge
      ?.previewScreenshot?.({ webContentsId })
      .then((shot) => {
        if (!mountedRef.current) {
          return;
        }
        // A payload-less data URL is still a non-empty string, so the emptiness
        // check has to look past the header.
        if (shot.dataUrl.slice(shot.dataUrl.indexOf(",") + 1) === "") {
          captureFailed();
          return;
        }
        const attached =
          onScreenshot?.({ dataUrl: shot.dataUrl, name: `${screenshotName()}.png` }, threadKey) ??
          false;
        // When the composer declines the image it explains itself (its own
        // toast or thread error), so the panel only confirms, never doubles up.
        if (attached) {
          confirmCapture();
        }
      })
      .catch(captureFailed);
  }, [activeTabId, confirmCapture, onScreenshot, screenshotName, threadKey, webviewFor]);

  return (
    <section
      className="@container/browser flex min-w-0 flex-col border-l border-border bg-rail"
      style={{ flex: `${flexGrow} 1 0%` }}
      data-testid="browser-panel"
      data-find-region="browser"
      aria-label="Browser preview"
      onPointerDownCapture={() => {
        markBrowserUserControlled(threadRef);
        reclaimThreadBrowserIfNeeded(threadRef);
        // Interaction with the panel is the one kind of click that makes the
        // webview's next focus grab legitimate; see browserFocusGuard.
        noteBrowserUserIntent();
      }}
      onKeyDownCapture={() => {
        markBrowserUserControlled(threadRef);
        reclaimThreadBrowserIfNeeded(threadRef);
        noteBrowserUserIntent();
      }}
      onWheelCapture={() => markBrowserUserControlled(threadRef)}
    >
      <div className="flex h-9 shrink-0 items-stretch border-b border-border px-1.5 pt-1.5">
        {/* Tabs scroll; everything after this stays put. ScrollArea keeps the
            strip's height honest: edge mask-fades mark hidden tabs and the
            overlay scrollbar takes no layout height, where a native bar would
            eat into the row and force a vertical one too. */}
        <ScrollArea
          scrollFade
          observeContentResize
          contentClassName="h-full"
          horizontalWheelScroll
          className={cn("min-w-0 flex-1 self-stretch", MINI_HORIZONTAL_SCROLLBAR_CLASS)}
        >
          <div className="flex h-full items-stretch">
            <div ref={tabsRowRef} className="flex h-full items-stretch gap-px">
              {browserState.tabs.map((tab) => {
                const ownerAgentId = browserOwnership.agentOwnerByTabId[tab.id];
                const agentsOnTab = Object.entries(agentState.agentsById ?? {}).filter(
                  ([id, state]) => state.tabId === tab.id || id === ownerAgentId,
                );
                const hasAgent =
                  ownerAgentId !== undefined || agentsOnTab.some(([, s]) => s.tabId === tab.id);
                const agentRunning =
                  agentsOnTab.some(
                    ([, s]) => s.tabId === tab.id && s.activity?.phase === "running",
                  ) ||
                  (tab.id === agentTabId && agentActivity?.phase === "running");
                const namedAgent =
                  (ownerAgentId ? agentState.agentsById?.[ownerAgentId]?.label : undefined) ??
                  agentsOnTab.find(([, s]) => s.tabId === tab.id && s.label)?.[1].label ??
                  null;
                return (
                  <TabStripItem
                    key={tab.id}
                    tab={tab}
                    isActive={tab.id === activeTabId}
                    closable
                    agentState={!hasAgent ? "none" : agentRunning ? "working" : "pinned"}
                    agentLabel={namedAgent}
                    onSelect={() => selectTab(threadRef, tab.id)}
                    onClose={() => closeTab(tab.id)}
                  />
                );
              })}
            </div>
            {newTabDocked ? null : <NewTabButton onClick={() => openTab(threadRef)} />}
          </div>
        </ScrollArea>
        {newTabDocked ? <NewTabButton onClick={() => openTab(threadRef)} /> : null}

        {/* Panel-level controls only: where the browser sits and whether it is
            open. What acts on the page lives with the address it acts on. */}
        <div className="flex shrink-0 items-center gap-0.5 self-center">
          <NavButton
            label={expanded ? "Restore chat" : "Expand browser"}
            onClick={toggleExpanded}
            active={expanded}
          >
            {expanded ? (
              <MinimizeIcon className="size-3.5" />
            ) : (
              <MaximizeIcon className="size-3.5" />
            )}
          </NavButton>
          <NavButton label="Close browser" onClick={onClose}>
            <XIcon className="size-3.5" />
          </NavButton>
        </div>
      </div>

      <div className="flex h-11 shrink-0 items-center gap-1.5 border-b border-border px-2">
        <NavButton
          label="Back"
          disabled={!navState.canGoBack}
          onClick={() => callWhenReady(() => activeWebview()?.goBack())}
        >
          <ArrowLeftIcon className="size-3.5" />
        </NavButton>
        <NavButton
          label="Forward"
          disabled={!navState.canGoForward}
          // A narrow panel keeps the room for the address.
          className={navState.canGoForward ? undefined : "@max-[20rem]/browser:hidden"}
          onClick={() => callWhenReady(() => activeWebview()?.goForward())}
        >
          <ArrowRightIcon className="size-3.5" />
        </NavButton>
        <NavButton label="Reload" onClick={() => reloadActiveTab(false)}>
          <RotateCwIcon className={cn("size-3.5", navState.loading && "animate-spin")} />
        </NavButton>

        <form className="peer/address relative min-w-0 flex-1" onSubmit={submitAddress}>
          <input
            aria-label="Address"
            data-testid="browser-panel-address"
            className="w-full truncate rounded-md border border-border bg-background py-1 ps-2 pe-7 font-mono text-[11px] text-muted-foreground outline-none focus:border-ring focus:text-foreground @max-[20rem]/browser:pe-2"
            placeholder="Search or enter URL"
            ref={addressRef}
            value={addressDraft}
            onChange={(event) => completeAddress(event.target.value)}
            onKeyDown={(event) => {
              // Deleting is a correction. Completing over it would put the
              // guess straight back and make the key look broken.
              deletingRef.current = event.key === "Backspace" || event.key === "Delete";
            }}
          />
          {/* Inside the field, where it reads as "this address, elsewhere"
              rather than as another page control. */}
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label="Open in default browser"
                  data-testid="browser-open-external"
                  disabled={activeUrl === null}
                  className="absolute inset-y-0 end-1 my-auto inline-flex size-5 items-center justify-center rounded text-muted-foreground/60 hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40 @max-[20rem]/browser:hidden"
                  onClick={() => {
                    if (activeUrl !== null) {
                      void window.desktopBridge?.openExternal?.(activeUrl);
                    }
                  }}
                />
              }
            >
              <ExternalLinkIcon className="size-3" />
            </TooltipTrigger>
            <TooltipPopup side="bottom">Open in default browser</TooltipPopup>
          </Tooltip>
        </form>

        {/* Beside the address they act on, which is also where both reference
            browsers put them. A narrow panel gives their room to the address
            while someone types in it, and Tab still reaches them. */}
        <div className="flex shrink-0 items-center gap-1.5 @max-[20rem]/browser:peer-focus-within/address:w-0 @max-[20rem]/browser:peer-focus-within/address:overflow-hidden">
          <PageToolControl
            armed={armedTool}
            selected={selectedTool}
            onArm={(tool) => void armTool(tool)}
            onSelect={(tool) => {
              setSelectedTool(tool);
              void armTool(tool, { toggle: false });
            }}
          />
          <BrowserPageErrorsButton
            url={activeUrl}
            items={pageErrors}
            onOpenDiagnostics={() => {
              setDiagnosticsTab("console");
              setDiagnosticsOpen(true);
            }}
            onAttach={
              onAttachPageErrors === undefined
                ? undefined
                : (attachment) => onAttachPageErrors(attachment, threadKey)
            }
          />
          {isElectron ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={diagnosticsOpen ? "Hide diagnostics" : "Show diagnostics"}
                    aria-pressed={diagnosticsOpen}
                    data-testid="browser-toggle-diagnostics"
                    className={cn(
                      "inline-flex size-6 shrink-0 items-center justify-center rounded-md transition-colors @max-[20rem]/browser:hidden",
                      diagnosticsOpen
                        ? "bg-accent text-foreground"
                        : "text-muted-foreground/70 hover:bg-accent hover:text-foreground",
                    )}
                    onClick={() => setDiagnosticsOpen((open) => !open)}
                  />
                }
              >
                <TerminalSquareIcon className="size-3.5" />
              </TooltipTrigger>
              <TooltipPopup side="bottom">
                {diagnosticsOpen ? "Hide diagnostics" : "Console & network"}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          <NavButton
            label={captureConfirmed ? "Screenshot attached" : "Capture screenshot"}
            onClick={captureScreenshot}
            testId="browser-screenshot"
            className="@max-[20rem]/browser:hidden"
          >
            {captureConfirmed ? (
              <CheckIcon
                className="size-3.5 text-primary-readable"
                data-testid="browser-screenshot-confirmed"
              />
            ) : (
              <CameraIcon className="size-3.5" />
            )}
          </NavButton>
          <Menu>
            <MenuTrigger
              render={
                <button
                  type="button"
                  aria-label="Browser options"
                  data-testid="browser-overflow"
                  className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground/70 hover:bg-accent hover:text-foreground"
                />
              }
            >
              <MoreVerticalIcon className="size-3.5" />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem
                data-testid="browser-new-private-tab"
                onClick={() => openTab(threadRef, true, { ephemeral: true })}
              >
                New private tab
              </MenuItem>
              <MenuItem data-testid="browser-find-in-page" onClick={openFindBar}>
                Find in page
              </MenuItem>
              <MenuItem onClick={() => reloadActiveTab(true)}>Hard reload</MenuItem>
              <MenuItem data-testid="browser-toggle-device-bar" onClick={toggleDeviceToolbar}>
                {deviceToolbarOpen ? "Hide device toolbar" : "Show device toolbar"}
              </MenuItem>
              <MenuItem
                data-testid="browser-menu-diagnostics"
                onClick={() => setDiagnosticsOpen((open) => !open)}
              >
                {diagnosticsOpen ? "Hide diagnostics" : "Show diagnostics"}
              </MenuItem>
              <MenuItem data-testid="browser-menu-screenshot" onClick={captureScreenshot}>
                Capture screenshot
              </MenuItem>
              <MenuItem
                data-testid="browser-menu-open-external"
                disabled={activeUrl === null}
                onClick={() => {
                  if (activeUrl !== null) {
                    void window.desktopBridge?.openExternal?.(activeUrl);
                  }
                }}
              >
                Open in default browser
              </MenuItem>
              <MenuItem
                data-testid="browser-pin-before"
                disabled={!isElectron || activeTabId === ""}
                onClick={pinBeforeCapture}
              >
                {pinnedBefore === null ? "Pin before capture" : "Update before capture"}
              </MenuItem>
              <MenuItem
                data-testid="browser-record-flow"
                disabled={
                  !isElectron ||
                  activeTabId === "" ||
                  window.desktopBridge?.previewStartFlowRecording === undefined
                }
                onClick={() => {
                  if (recordingSession !== null) {
                    stopFlowRecording();
                  } else {
                    startFlowRecording();
                  }
                }}
              >
                {recordingSession !== null ? "Stop & attach recording" : "Record flow"}
              </MenuItem>
              <MenuSeparator />
              <MenuRadioGroup
                value={appearance}
                onValueChange={(value) => setAppearance(value as BrowserAppearance)}
              >
                {/* The label belongs to the group: Base UI reads its context, and
                  outside one it throws and takes the whole menu with it. */}
                <MenuGroupLabel>Appearance</MenuGroupLabel>
                {(["system", "light", "dark"] as const).map((value) => (
                  <MenuRadioItem key={value} value={value} closeOnClick>
                    {value === "system" ? "Follow app" : value === "light" ? "Light" : "Dark"}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
              {approvalsProjectId === null ? null : (
                <>
                  <MenuSeparator />
                  <MenuRadioGroup
                    value={projectPolicy ?? "default"}
                    onValueChange={(value) =>
                      setProjectPolicy(
                        value === "default" ? null : (value as AgentBrowserSitePolicy),
                      )
                    }
                  >
                    <MenuGroupLabel>Sites agents can visit here</MenuGroupLabel>
                    <MenuRadioItem value="default" closeOnClick data-testid="browser-sites-default">
                      {`Use default (${defaultPolicy === "any" ? "Any site" : "Ask first"})`}
                    </MenuRadioItem>
                    <MenuRadioItem value="ask" closeOnClick data-testid="browser-sites-ask">
                      Ask first
                    </MenuRadioItem>
                    <MenuRadioItem value="any" closeOnClick data-testid="browser-sites-any">
                      Any site
                    </MenuRadioItem>
                  </MenuRadioGroup>
                  {access.allowAll || access.approvedHosts.length === 0 ? null : (
                    <MenuSub>
                      <MenuSubTrigger data-testid="browser-allowed-sites">
                        Allowed sites
                      </MenuSubTrigger>
                      <MenuSubPopup className="max-w-64">
                        <MenuGroup>
                          <MenuGroupLabel>Click a site to remove it</MenuGroupLabel>
                          {access.approvedHosts.map((host) => (
                            <MenuItem key={host} onClick={() => removeHost(host)}>
                              <span className="truncate">{host}</span>
                            </MenuItem>
                          ))}
                        </MenuGroup>
                      </MenuSubPopup>
                    </MenuSub>
                  )}
                  {(access.trustedCertificates ?? []).length === 0 ? null : (
                    <MenuSub>
                      <MenuSubTrigger data-testid="browser-trusted-certificates">
                        Trusted certificates
                      </MenuSubTrigger>
                      <MenuSubPopup className="max-w-72">
                        <MenuGroup>
                          <MenuGroupLabel>Click one to stop trusting it</MenuGroupLabel>
                          {(access.trustedCertificates ?? []).map((certificate) => (
                            <MenuItem
                              key={`${certificate.host} ${certificate.fingerprint}`}
                              onClick={() => removeTrustedCertificate(certificate)}
                            >
                              <span className="truncate">{certificate.host}</span>
                              <span className="ms-auto shrink-0 font-mono text-[11px] text-muted-foreground">
                                {certificate.fingerprint.replace(/^sha256\//, "").slice(0, 8)}
                              </span>
                            </MenuItem>
                          ))}
                        </MenuGroup>
                      </MenuSubPopup>
                    </MenuSub>
                  )}
                </>
              )}
              <MenuSeparator />
              <MenuItem
                disabled={activeUrl === null}
                onClick={() => {
                  if (activeUrl !== null) {
                    void window.desktopBridge?.openExternal?.(activeUrl);
                  }
                }}
              >
                Open in default browser
              </MenuItem>
              <MenuItem
                disabled={activeUrl === null}
                onClick={() => {
                  if (activeUrl !== null) void copyWithNotice(activeUrl, "address");
                }}
              >
                Copy address
              </MenuItem>
              <MenuItem data-testid="browser-open-devtools" onClick={openActiveDevTools}>
                Open developer tools
              </MenuItem>
              <MenuSeparator />
              <MenuRadioGroup
                value={browserSignIns}
                onValueChange={(value) =>
                  updateSettings({ browserSignIns: value as BrowserSignIns })
                }
              >
                <MenuGroupLabel>Sign-ins</MenuGroupLabel>
                <MenuRadioItem value="shared" closeOnClick data-testid="browser-signins-shared">
                  Shared across projects
                </MenuRadioItem>
                <MenuRadioItem value="separate" closeOnClick data-testid="browser-signins-separate">
                  Separate per project
                </MenuRadioItem>
              </MenuRadioGroup>
              <MenuSeparator />
              <MenuItem
                data-testid="browser-chrome-sign-in"
                disabled={
                  activeUrl === null ||
                  hostOf(activeUrl) === "" ||
                  isLoopbackHost(hostOf(activeUrl)) ||
                  window.desktopBridge?.previewStartChromeSignIn === undefined
                }
                onClick={startChromeSignIn}
              >
                Sign in with Chrome…
              </MenuItem>
              {/* Acts on this tab's profile: private tab, this project's own, or shared. */}
              <MenuItem
                data-testid="browser-import-cookies"
                disabled={
                  activePartition === null ||
                  window.desktopBridge?.previewImportCookies === undefined
                }
                onClick={() => {
                  if (activePartition === null) return;
                  void window.desktopBridge
                    ?.previewImportCookies?.({ partition: activePartition })
                    .then((result) => {
                      if (result.cancelled) return;
                      if (result.imported === 0) {
                        toastManager.add({
                          type: "info",
                          title: "No cookies imported",
                          description:
                            result.skipped > 0
                              ? `${result.skipped} expired or invalid entries were skipped.`
                              : "The selected file contained no usable cookies.",
                        });
                        return;
                      }
                      toastManager.add({
                        type: "success",
                        title: `Imported ${result.imported} cookie${result.imported === 1 ? "" : "s"}`,
                        description: `Loaded for ${result.hosts.length} site${result.hosts.length === 1 ? "" : "s"}${result.failed > 0 ? ` (${result.failed} failed)` : ""}.`,
                      });
                    })
                    .catch((error: unknown) => {
                      toastManager.add(
                        failureNotice({
                          title: "Couldn't import cookies",
                          reason: error instanceof Error ? error.message : String(error),
                        }),
                      );
                    });
                }}
              >
                Import cookies…
              </MenuItem>
              <MenuItem
                data-testid="browser-clear-cache"
                disabled={activePartition === null}
                onClick={() => {
                  if (activePartition === null) {
                    return;
                  }
                  void window.desktopBridge
                    ?.previewClearCache?.({ partition: activePartition })
                    .then(() => {
                      callWhenReady(() => webviewFor(activeTabId)?.reloadIgnoringCache());
                    })
                    .catch(() => {
                      toastManager.add(failureNotice({ title: "Couldn't clear the cache" }));
                    });
                }}
              >
                Clear cache
              </MenuItem>
              <MenuItem
                data-testid="browser-clear-data"
                disabled={activePartition === null}
                onClick={() => {
                  if (activePartition === null) {
                    return;
                  }
                  // Signing out of the preview is the point, so the desktop
                  // reloads every open tab of the profile after clearing: a page
                  // would otherwise keep looking signed in from memory.
                  const clear = () =>
                    window.desktopBridge
                      ?.previewClearBrowsingData?.({ partition: activePartition })
                      .catch(() => {
                        toastManager.add(
                          failureNotice({ title: "Couldn't clear cookies and storage" }),
                        );
                      });
                  if (!isSharedActivePartition) {
                    void clear();
                    return;
                  }
                  // Shared, it reaches past this project, so it asks first.
                  void ensureLocalApi()
                    .dialogs.confirm(
                      [
                        "Clear cookies and storage for every project?",
                        "Sign-ins are shared, so you'll be signed out of every site in the built-in browser, in every project on this computer.",
                      ].join("\n"),
                    )
                    .then((confirmed) => (confirmed ? clear() : undefined));
                }}
              >
                Clear cookies and storage
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
      </div>

      {/* One agent line, whichever it has to say: a pending question replaces
          the activity that raised it, since "went to X" describes the very
          navigation that was just refused. */}
      {pendingApproval !== null ? (
        <AgentApprovalLine
          host={pendingApproval.host}
          source={pendingApproval.source}
          fromHost={pendingApproval.fromHost}
          newTab={pendingApproval.newTab !== undefined}
          certificate={pendingApproval.certificate !== undefined}
          waitingCount={pendingApprovals.length - 1}
          onAllow={() => answerPendingApproval("allowSite")}
          onAllowAll={
            approvalsProjectId === null ? undefined : () => answerPendingApproval("allowAllSites")
          }
          onDismiss={() => answerPendingApproval("decline")}
        />
      ) : agentTabId !== null && agentActivity !== null ? (
        <AgentActivityLine
          activity={agentActivity}
          agentLabel={activeAgentLabel}
          isOnAgentTab={agentTabId === activeTabId}
          onGoToAgentTab={() => selectTab(threadRef, agentTabId)}
        />
      ) : null}

      {isElectron && activePermissionPrompt !== null ? (
        <BrowserPermissionBar
          request={activePermissionPrompt}
          onDecision={(decision) =>
            answerPermissionPrompt(activePermissionPrompt.requestId, decision)
          }
        />
      ) : null}

      {isElectron && chromeSignIn !== null ? (
        <BrowserChromeSignInBar
          step={chromeSignIn.step}
          onStart={startChromeSignIn}
          onCopy={(confirmedSite) =>
            copyChromeSignIn(chromeSignIn.webContentsId, activeTabId, confirmedSite)
          }
          onClose={() => useChromeSignInStore.getState().close(chromeSignIn.webContentsId)}
        />
      ) : null}

      {agentClips?.map((clip) => (
        <div
          key={clip.tabId}
          className="flex h-8 shrink-0 items-center gap-2 border-b border-border bg-card px-2.5 text-[11px] select-none"
        >
          <span className="size-2 shrink-0 rounded-full bg-destructive" />
          <span className="truncate font-medium text-foreground">
            Agent recording {browserState.tabs.find((tab) => tab.id === clip.tabId)?.title || "tab"}
          </span>
          <Button size="xs" variant="ghost" className="ms-auto" onClick={clip.cancel}>
            Discard
          </Button>
        </div>
      ))}
      {isElectron && recordingSession !== null ? (
        <div
          data-testid="browser-recording-bar"
          className="flex h-8 shrink-0 items-center gap-2 border-b border-border bg-card px-2.5 text-[11px] select-none"
        >
          <span className="size-2 shrink-0 animate-pulse rounded-full bg-destructive" />
          <span className="font-medium text-foreground">
            {recordingSession.status === "stopping"
              ? "Attaching recording…"
              : recordingSession.status === "starting"
                ? "Starting recording…"
                : "Recording flow"}
          </span>
          <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
            {formatBrowserRecordingDuration(
              Math.max(0, recordingTickNow - recordingSession.startedAt),
            )}
          </span>
          <div className="ms-auto flex items-center gap-1.5">
            <button
              type="button"
              disabled={recordingSession.status !== "recording"}
              data-testid="browser-recording-stop"
              className="inline-flex items-center gap-1 rounded-sm bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
              onClick={() => stopFlowRecording()}
            >
              <SquareIcon className="size-2.5 fill-current" />
              <span>Stop & attach</span>
            </button>
            <button
              type="button"
              disabled={recordingSession.status === "stopping"}
              data-testid="browser-recording-discard"
              className="rounded-sm px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
              onClick={discardFlowRecording}
            >
              Discard
            </button>
          </div>
        </div>
      ) : null}

      {keptRecordings.map((kept) => (
        <div
          key={kept.id}
          data-testid="browser-kept-recording-bar"
          className="flex min-h-8 shrink-0 flex-wrap items-center gap-2 border-b border-border bg-card px-2.5 py-1 text-[11px] text-muted-foreground"
        >
          <span className="min-w-0 flex-1 truncate">{kept.message}</span>
          {kept.files.map((file) => (
            <a
              key={file.fileName}
              href={file.url}
              download={file.fileName}
              className="inline-flex shrink-0 items-center gap-1 font-medium text-primary-readable hover:underline"
            >
              <DownloadIcon className="size-3" />
              <span>Download</span>
            </a>
          ))}
          <button
            type="button"
            aria-label="Dismiss kept recording"
            className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={() => dismissKeptBrowserRecording(threadKey, kept.id)}
          >
            <XIcon className="size-3" />
          </button>
        </div>
      ))}

      {isElectron && pinnedBefore !== null ? (
        <BrowserVisualDiffBar
          pinned={pinnedBefore}
          comparing={activeVisualDiff !== null}
          onCompare={compareWithPinnedBefore}
          onAttachPair={
            onScreenshot === undefined ? undefined : () => attachVisualDiffPair(activeVisualDiff)
          }
          onRepin={pinBeforeCapture}
          onClear={() => {
            useBrowserVisualDiffStore.getState().clearBefore(visualDiffKey);
            setVisualDiffState(null);
          }}
        />
      ) : null}

      {deviceToolbarOpen && activeTab !== null ? (
        <DeviceToolbar
          viewport={activeTab.viewport}
          zoomFactor={activeTab.zoomFactor}
          onViewportChange={(viewport) => setTabViewport(threadRef, activeTab.id, viewport)}
          onZoomChange={(factor) => setTabZoom(threadRef, activeTab.id, factor)}
          onClose={toggleDeviceToolbar}
        />
      ) : null}

      {revealMissing === null ? null : (
        <div
          className="shrink-0 border-b border-border bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-600 dark:text-amber-400"
          data-testid="browser-reveal-missing"
        >
          That element is not on this page any more.
        </div>
      )}
      <div
        className="relative min-h-0 flex-1 overflow-hidden bg-background"
        ref={viewportAreaRef}
        style={{ anchorName: BROWSER_SLOT_ANCHOR } as CSSProperties}
        data-testid="browser-slot"
      >
        {!isElectron ? (
          <BrowserUnavailableNotice
            title="The browser preview needs the desktop app."
            detail="It runs a real Chromium tab so pages can be inspected and driven, which a browser tab cannot host."
          />
        ) : profile.status === "no-project" ? (
          <BrowserUnavailableNotice
            title="The browser needs a project."
            detail="Each project keeps its own sign-ins and site data."
          />
        ) : profile.status === "failed" ? (
          <BrowserUnavailableNotice
            title="The browser couldn't load this project's profile."
            detail="Close the browser and open it again to retry."
          />
        ) : activeTab?.ephemeral === true && ephemeralProfile.status === "failed" ? (
          <BrowserUnavailableNotice
            title="Private tabs require an updated desktop app."
            detail="Update Threadlines Desktop to open isolated in-memory private tabs."
          />
        ) : partition === null || overlayElement === null ? null : (
          // Drawn in the layer, over the page: anything rendered in this panel
          // would sit underneath it.
          createPortal(
            <>
              {activeTab !== null && activeTab.url === null ? (
                <div className="pointer-events-auto absolute inset-0 z-10 overflow-auto bg-background px-3">
                  <LocalServerPicker
                    environmentId={threadRef.environmentId}
                    threadId={threadRef.threadId}
                    onSelect={(port) => openAddress(activeTab.id, `http://localhost:${port}`)}
                  />
                </div>
              ) : null}
              {findTarget === null ? null : (
                <div className="pointer-events-auto">
                  <BrowserFindBar webview={findTarget} onClose={() => setFindTarget(null)} />
                </div>
              )}
              {activeVisualDiff === null ? null : (
                <BrowserVisualDiffOverlay
                  comparison={activeVisualDiff}
                  onRefreshAfter={compareWithPinnedBefore}
                  onAttachPair={
                    onScreenshot === undefined
                      ? undefined
                      : () => attachVisualDiffPair(activeVisualDiff)
                  }
                  onClose={() => setVisualDiffState(null)}
                />
              )}
            </>,
            overlayElement,
          )
        )}
      </div>
      {isElectron && diagnosticsOpen ? (
        <BrowserDiagnosticsDrawer
          key={`${activeTabId}:${activeTabUrl ?? ""}`}
          getWebContentsId={getActiveWebContentsId}
          pageUrl={activeUrl}
          tab={diagnosticsTab}
          onTabChange={setDiagnosticsTab}
          onAttach={
            onAttachPageErrors === undefined
              ? undefined
              : (attachment) => onAttachPageErrors(attachment, threadKey)
          }
          onOpenDevTools={openActiveDevTools}
          onClose={() => setDiagnosticsOpen(false)}
        />
      ) : null}
    </section>
  );
}

/** The new-tab button's footprint in the strip: its size-6 box plus lead-in
 *  margin. A constant rather than a measurement, so the docking decision never
 *  depends on where the button currently is. */
const NEW_TAB_BUTTON_SLOT_PX = 26;

function NewTabButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label="New tab"
      data-testid="browser-new-tab"
      className="ms-0.5 inline-flex size-6 shrink-0 items-center justify-center self-center rounded-md text-muted-foreground/70 hover:bg-accent hover:text-foreground"
      onClick={onClick}
    >
      <PlusIcon className="size-3.5" />
    </button>
  );
}

function TabStripItem({
  tab,
  isActive,
  closable,
  agentState,
  agentLabel = null,
  onSelect,
  onClose,
}: {
  tab: BrowserTab;
  isActive: boolean;
  closable: boolean;
  /** Whether the agent is working in this tab, and whether right now. */
  agentState: "none" | "pinned" | "working";
  /** Optional named room agent label shown beside the indicator dot. */
  agentLabel?: string | null;
  onSelect: () => void;
  onClose: () => void;
}) {
  const label = tab.title ?? (tab.url === null ? "New tab" : tab.url.replace(/^https?:\/\//, ""));
  // Tabs rehydrated from storage predating the field arrive without it.
  const faviconUrl = tab.faviconUrl ?? null;
  // A favicon that fails to load falls back to the globe rather than a broken
  // image. Keyed by URL so a later navigation gets to try again.
  const [failedFaviconUrl, setFailedFaviconUrl] = useState<string | null>(null);
  const favicon = faviconUrl !== null && faviconUrl !== failedFaviconUrl ? faviconUrl : null;
  const agentAriaLabel =
    agentState === "working"
      ? agentLabel
        ? `${agentLabel} working here`
        : "Agent working here"
      : agentLabel
        ? `${agentLabel}'s tab`
        : "The agent's tab";
  return (
    <div
      className={cn(
        "group/tab flex min-w-0 max-w-52 shrink-0 items-center gap-1.5 rounded-t-md px-2 text-xs",
        // A hairline under the agent's tab, so it is findable at a glance
        // without competing with which tab is selected.
        agentState !== "none" && "border-b-2 border-primary-readable",
        isActive
          ? "bg-background text-foreground"
          : "text-muted-foreground/80 hover:bg-accent hover:text-foreground",
      )}
      data-testid={`browser-tab-${tab.id}`}
    >
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-1.5 py-1"
        onClick={onSelect}
        title={label}
      >
        {tab.ephemeral === true ? (
          <EyeOffIcon
            aria-label="Private tab"
            data-testid={`browser-tab-private-${tab.id}`}
            className="size-3 shrink-0 text-muted-foreground"
          />
        ) : favicon !== null ? (
          <img
            src={favicon}
            alt=""
            aria-hidden
            className="size-3 shrink-0"
            onError={() => setFailedFaviconUrl(favicon)}
          />
        ) : (
          <GlobeIcon className="size-3 shrink-0 opacity-70" />
        )}
        <span className="min-w-0 truncate">{label}</span>
        {agentState === "none" ? null : agentLabel ? (
          <span
            aria-label={agentAriaLabel}
            data-testid={`browser-tab-agent-${tab.id}`}
            className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-muted px-1 py-0.5 text-[10px] leading-none text-foreground"
          >
            <span
              className={cn(
                "size-1.5 shrink-0 rounded-full bg-primary-readable",
                agentState === "working" && "animate-pulse",
              )}
            />
            <span className="max-w-16 truncate">{agentLabel}</span>
          </span>
        ) : (
          <span
            aria-label={agentAriaLabel}
            data-testid={`browser-tab-agent-${tab.id}`}
            className={cn(
              "size-1.5 shrink-0 rounded-full bg-primary-readable",
              agentState === "working" && "animate-pulse",
            )}
          />
        )}
      </button>
      {closable ? (
        <button
          type="button"
          aria-label={`Close ${label}`}
          data-testid="browser-close-tab"
          className="inline-flex size-4 shrink-0 items-center justify-center rounded opacity-0 hover:bg-accent hover:text-foreground group-hover/tab:opacity-100"
          onClick={onClose}
        >
          <XIcon className="size-3" />
        </button>
      ) : null}
    </div>
  );
}

/**
 * The four ways of pointing at the page, behind one control.
 *
 * Four buttons in a row read as four unrelated things and crowd the address
 * out of a panel that is often narrow. They are one gesture aimed differently,
 * so they get one slot: the tool you last chose, and a caret to change it.
 * Choosing from the menu arms it too -- reaching for a tool is the same act as
 * picking it up.
 */
// One word each. The menu is a list of four things that differ only in what
// they point at, and a sentence apiece made the card wider than the panel it
// hangs off without saying more than the icon already does.
const PAGE_TOOLS = [
  { tool: "element", label: "Annotate", Icon: MousePointerClickIcon },
  { tool: "region", label: "Region", Icon: SquareDashedMousePointerIcon },
  { tool: "draw", label: "Draw", Icon: PencilIcon },
  { tool: "erase", label: "Erase", Icon: EraserIcon },
] as const satisfies ReadonlyArray<{ tool: PageTool; label: string; Icon: typeof PencilIcon }>;

type PageTool = DesktopPreviewPickMode | DesktopPreviewAnnotationMode;

/** Ink is armed and cleared differently from a pick, and survives the swap. */
function isInkTool(tool: PageTool | null): tool is DesktopPreviewAnnotationMode {
  return tool === "draw" || tool === "erase";
}

function PageToolControl({
  armed,
  selected,
  onArm,
  onSelect,
}: {
  armed: PageTool | null;
  selected: PageTool;
  onArm: (tool: PageTool) => void;
  onSelect: (tool: PageTool) => void;
}) {
  // The armed tool wins over the selected one: while something is live the
  // control has to show what the pointer is actually doing.
  const shown = PAGE_TOOLS.find((entry) => entry.tool === (armed ?? selected)) ?? PAGE_TOOLS[0];
  const isArmed = armed !== null;

  // A mouse press must not leave keyboard focus on the arm button -- its
  // pointerdown is prevented below, so only tabbing focuses it. The menu
  // trigger cannot get the same treatment (Base UI owns its pointer
  // handling), so disarming also sheds any focus left inside the control:
  // an escape press would promote that ring to visible on a control nobody
  // is using. The blur lands before paint so the ring never flashes.
  const rootRef = useRef<HTMLSpanElement | null>(null);
  useLayoutEffect(() => {
    if (armed !== null) {
      return;
    }
    const active = document.activeElement;
    if (active instanceof HTMLElement && rootRef.current?.contains(active)) {
      active.blur();
    }
  }, [armed]);
  const label = isArmed ? (isInkTool(armed) ? "Clear drawing" : "Cancel") : shown.label;

  return (
    <span
      ref={rootRef}
      className={cn(
        "inline-flex shrink-0 items-center rounded-md border",
        isArmed ? "border-transparent bg-accent text-foreground" : "border-border",
      )}
      data-testid="browser-page-tool"
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-label={label}
              data-testid="browser-page-tool-arm"
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => onArm(shown.tool)}
              className={cn(
                "inline-flex size-6 items-center justify-center rounded-l-md hover:bg-accent hover:text-foreground",
                isArmed ? "text-foreground" : "text-muted-foreground/70",
              )}
            />
          }
        >
          <shown.Icon className="size-3.5" />
        </TooltipTrigger>
        <TooltipPopup side="bottom">{label}</TooltipPopup>
      </Tooltip>
      <span className={cn("h-3.5 w-px", isArmed ? "bg-border/60" : "bg-border")} />
      <Menu>
        <MenuTrigger
          render={
            <button
              type="button"
              aria-label="Choose a page tool"
              data-testid="browser-page-tool-menu"
              className={cn(
                "inline-flex h-6 w-4 items-center justify-center rounded-r-md hover:bg-accent hover:text-foreground",
                isArmed ? "text-foreground" : "text-muted-foreground/70",
              )}
            />
          }
        >
          <ChevronDownIcon className="size-3" />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuRadioGroup value={selected} onValueChange={(value) => onSelect(value as PageTool)}>
            {PAGE_TOOLS.map((entry) => (
              <MenuRadioItem
                key={entry.tool}
                value={entry.tool}
                variant="fill"
                data-testid={`browser-page-tool-${entry.tool}`}
              >
                {/* Flexed because the reset makes an svg a block, which would
                    otherwise drop the label onto its own line. */}
                <span className="flex items-center gap-2">
                  <entry.Icon className="size-3.5 text-muted-foreground/70" />
                  {entry.label}
                </span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
    </span>
  );
}

/**
 * The one question the browser ever asks you, in the agent's own line.
 *
 * An agent may reach any private address it likes -- your dev server is the
 * whole point of the panel -- but the open internet is somewhere you decide it
 * goes. The question wears the activity line's grammar ("Agent wants to visit"
 * beside "Agent went to") because it is the same narration, paused: an amber
 * dot instead of a second bar, and the two answers where "show" would sit.
 *
 * The subject is whoever actually navigated. Saying "Agent" for a page's own
 * redirect or link would accuse it of something the user did -- the exact
 * confusion between your browsing and the agent's this bar is meant to keep
 * straight.
 *
 * Both answers are remembered for this project and reach no further, which the
 * buttons' titles say: allowing a docs site once does not quietly allow it
 * everywhere you work, and "Allow all sites" switches only this project to
 * "Any site". An agent waiting on the answer carries on by itself.
 */
export function AgentApprovalLine({
  host,
  source,
  fromHost,
  newTab = false,
  certificate = false,
  waitingCount = 0,
  onAllow,
  onAllowAll,
  onDismiss,
}: {
  host: string;
  source: "agent" | "page";
  fromHost: string | null;
  /** The page asked to open the site in a tab of its own. */
  newTab?: boolean;
  /** The question is whether to trust a local page's certificate, not a site. */
  certificate?: boolean;
  /** Further questions queued behind this one. */
  waitingCount?: number;
  onAllow: () => void;
  /** Absent when there is no project to remember the answer for. */
  onAllowAll?: (() => void) | undefined;
  onDismiss: () => void;
}) {
  const subject = source === "agent" ? "Agent" : (fromHost ?? "This page");
  return (
    <div
      className="flex h-[22px] w-full shrink-0 items-center gap-1.5 border-b border-border px-2 font-mono text-[11px] text-muted-foreground"
      data-testid="browser-approval-bar"
    >
      <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-amber-500" />
      <span className="min-w-0 truncate">
        {certificate ? (
          <>
            <span className="text-foreground">{host}</span> uses a certificate this browser doesn't
            trust
          </>
        ) : (
          <>
            <span className="text-foreground">{subject}</span>{" "}
            {newTab ? `wants to open ${host} in a new tab` : `wants to visit ${host}`}
          </>
        )}
      </span>
      {waitingCount > 0 ? (
        <span className="shrink-0 text-muted-foreground/60" data-testid="browser-approval-more">
          +{waitingCount} more
        </span>
      ) : null}
      <button
        type="button"
        data-testid="browser-approval-allow"
        title={
          certificate
            ? "Trusts this certificate for this project, until you remove it from the browser menu"
            : "Remembered for this project"
        }
        className="ms-auto shrink-0 text-amber-600/70 hover:text-amber-600 dark:text-amber-400/70 dark:hover:text-amber-400"
        onClick={onAllow}
      >
        {certificate ? "Continue anyway" : "Allow site"}
      </button>
      {onAllowAll === undefined || certificate ? null : (
        <button
          type="button"
          data-testid="browser-approval-allow-all"
          title="Lets agents visit any site in this project"
          className="shrink-0 text-amber-600/70 hover:text-amber-600 dark:text-amber-400/70 dark:hover:text-amber-400"
          onClick={onAllowAll}
        >
          Allow all sites
        </button>
      )}
      <button
        type="button"
        data-testid="browser-approval-dismiss"
        className="shrink-0 text-muted-foreground/60 hover:text-foreground"
        onClick={onDismiss}
      >
        Not now
      </button>
    </div>
  );
}

/**
 * What the agent is doing, in one line under the toolbar.
 *
 * The tab dot says where; this says what. Without it the only evidence an
 * agent is working is the page changing on its own, which reads the same as
 * the page being broken.
 *
 * Clicking it goes to the agent's tab, which is the whole follow affordance --
 * a mode that moved your selection for you would be the yanking this was built
 * to stop.
 */
export function AgentActivityLine({
  activity,
  agentLabel = null,
  isOnAgentTab,
  onGoToAgentTab,
}: {
  activity: AgentActivity;
  agentLabel?: string | null;
  isOnAgentTab: boolean;
  onGoToAgentTab: () => void;
}) {
  const body = (
    <>
      <span
        className={cn(
          "size-1.5 shrink-0 rounded-full bg-primary-readable",
          activity.phase === "running" && "animate-pulse",
        )}
      />
      <span className="shrink-0 text-foreground">{agentLabel ?? "Agent"}</span>
      <span className="min-w-0 truncate">
        {activity.verb}
        {activity.detail === null ? "" : ` ${activity.detail}`}
      </span>
    </>
  );
  const className =
    "flex h-[22px] w-full shrink-0 items-center gap-1.5 border-b border-border px-2 font-mono text-[11px] text-muted-foreground";

  if (isOnAgentTab) {
    return (
      <div className={className} data-testid="agent-activity-line">
        {body}
      </div>
    );
  }
  return (
    <button
      type="button"
      onClick={onGoToAgentTab}
      title="Go to the tab the agent is working in"
      data-testid="agent-activity-line"
      className={cn(className, "text-left hover:bg-accent hover:text-foreground")}
    >
      {body}
      <span className="ms-auto shrink-0 text-muted-foreground/60">show</span>
    </button>
  );
}

function describeRequestedPermission(request: DesktopPreviewPermissionPromptRequest): string {
  if (request.permission === "geolocation") return "your location";
  if (request.permission === "fullscreen") return "fullscreen mode";
  const hasAudio = request.mediaTypes?.includes("audio") === true;
  const hasVideo = request.mediaTypes?.includes("video") === true;
  if (hasAudio && hasVideo) return "camera and microphone";
  if (hasVideo) return "camera";
  if (hasAudio) return "microphone";
  return "camera or microphone";
}

function BrowserPermissionBar({
  request,
  onDecision,
}: {
  readonly request: DesktopPreviewPermissionPromptRequest;
  readonly onDecision: (decision: DesktopPreviewPermissionDecision) => void;
}) {
  return (
    <div
      data-testid="browser-permission-bar"
      className="flex min-h-8 shrink-0 flex-wrap items-center gap-2 border-b border-border bg-card px-2.5 py-1 text-[11px] text-muted-foreground"
    >
      <span className="min-w-0 flex-1 truncate">
        <span className="font-mono text-foreground">{request.origin}</span> wants to use{" "}
        <span className="font-medium text-foreground">{describeRequestedPermission(request)}</span>
      </span>
      <button
        type="button"
        data-testid="browser-permission-allow-once"
        className="shrink-0 font-medium text-primary-readable hover:underline"
        onClick={() => onDecision("allow-once")}
      >
        Allow once
      </button>
      <button
        type="button"
        data-testid="browser-permission-allow-site"
        className="shrink-0 font-medium text-foreground hover:underline"
        onClick={() => onDecision("allow-site")}
      >
        Allow for site
      </button>
      <button
        type="button"
        data-testid="browser-permission-deny"
        className="shrink-0 text-muted-foreground hover:text-foreground"
        onClick={() => onDecision("deny")}
      >
        Deny
      </button>
    </div>
  );
}

function NavButton({
  label,
  disabled,
  active,
  onClick,
  testId,
  className,
  children,
}: {
  label: string;
  disabled?: boolean;
  active?: boolean;
  onClick: () => void;
  testId?: string;
  className?: string | undefined;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={label}
            {...(testId === undefined ? {} : { "data-testid": testId })}
            disabled={disabled}
            onClick={onClick}
            className={cn(
              "inline-flex size-6 shrink-0 items-center justify-center rounded-md hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40",
              active === true ? "bg-accent text-foreground" : "text-muted-foreground/70",
              className,
            )}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipPopup side="bottom">{label}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * Why the panel has no page to show, in place of the tabs.
 *
 * The preview is a Chromium <webview>, which only exists in the desktop app.
 * Rather than degrade to an iframe -- which cannot be driven, inspected, or
 * navigated cross-origin -- the web build says so plainly. The desktop says so
 * too when a thread has no project to give it a browser profile, rather than
 * putting its pages in some other project's.
 */
function BrowserUnavailableNotice({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
      <ExternalLinkIcon className="size-5 text-muted-foreground/40" />
      <p className="text-sm text-muted-foreground">{title}</p>
      <p className="max-w-xs text-xs text-muted-foreground/70">{detail}</p>
    </div>
  );
}

/**
 * Size and zoom for the page under test.
 *
 * Hidden until asked for, because sizing is an occasional task and a permanent
 * control costs toolbar width on every page you ever look at. Width and height
 * are editable rather than a fixed menu of devices: the size menu fills them
 * in, and any other size is reachable by typing it. The same menu sets the
 * size new tabs open at, which Settings also offers.
 */
function DeviceToolbar({
  viewport,
  zoomFactor,
  onViewportChange,
  onZoomChange,
  onClose,
}: {
  viewport: BrowserViewport;
  zoomFactor: number;
  onViewportChange: (viewport: BrowserViewport) => void;
  onZoomChange: (factor: number) => void;
  onClose: () => void;
}) {
  const choiceId = pageSizeChoiceId(viewport);
  const sizeName = choiceId === null ? "Custom" : pageSizeName(viewport);
  const newTabSize = useSettings((settings) => settings.browserNewTabSize);
  const newTabViewport = newTabSize ?? RESPONSIVE_VIEWPORT;
  const isNewTabSize = sameViewport(viewport, newTabViewport);

  return (
    <div
      className="flex h-9 shrink-0 items-center justify-center gap-1.5 overflow-x-auto border-b border-border px-2"
      data-testid="browser-device-toolbar"
    >
      <Menu>
        <MenuTrigger
          render={
            <SelectButton
              variant="ghost"
              size="xs"
              aria-label={`Page size: ${sizeName}`}
              data-testid="browser-device-preset"
              className="min-w-0 max-w-36 shrink"
            />
          }
        >
          {sizeName}
        </MenuTrigger>
        <MenuPopup align="start" className="min-w-60">
          <MenuRadioGroup
            value={choiceId ?? ""}
            onValueChange={(id: string) => {
              const next = viewportForPageSizeChoice(id);
              if (next !== null) onViewportChange(next);
            }}
          >
            <PageSizeMenuItem
              id={RESPONSIVE_PAGE_SIZE_ID}
              label={RESPONSIVE_PAGE_SIZE_LABEL}
              detail="Fills the panel"
              mono={false}
            />
            {BROWSER_PAGE_SIZE_PRESETS.map((size) => (
              <PageSizeMenuItem
                key={size.id}
                id={size.id}
                label={size.label}
                detail={formatPageDimensions(size.width, size.height)}
              />
            ))}
          </MenuRadioGroup>
          <MenuSeparator />
          {isNewTabSize ? (
            <div
              className="flex min-h-7 items-center gap-2 py-1 ps-2 pe-4 text-xs text-muted-foreground"
              data-testid="browser-new-tab-size-status"
            >
              <CheckIcon className="size-3.5 shrink-0" />
              Used for new tabs
            </div>
          ) : (
            <MenuItem
              className="pe-4"
              data-testid="browser-new-tab-size"
              onClick={() => updateSettings({ browserNewTabSize: fixedPageSize(viewport) })}
            >
              Use for new tabs
              <span className="ms-auto ps-4 text-xs text-muted-foreground">
                {`instead of ${pageSizeName(newTabViewport)}`}
              </span>
            </MenuItem>
          )}
        </MenuPopup>
      </Menu>

      <DimensionInput
        label="Width"
        value={viewport.width}
        onCommit={(width) =>
          onViewportChange(
            width === null
              ? RESPONSIVE_VIEWPORT
              : {
                  width,
                  height: viewport.height ?? 800,
                  ...(viewport.mobile === undefined ? {} : { mobile: viewport.mobile }),
                },
          )
        }
      />
      <span className="text-muted-foreground/50">×</span>
      <DimensionInput
        label="Height"
        value={viewport.height}
        onCommit={(height) =>
          onViewportChange(
            height === null
              ? RESPONSIVE_VIEWPORT
              : {
                  width: viewport.width ?? 1280,
                  height,
                  ...(viewport.mobile === undefined ? {} : { mobile: viewport.mobile }),
                },
          )
        }
      />

      <button
        type="button"
        aria-label="Rotate"
        data-testid="browser-device-rotate"
        disabled={viewport.width === null}
        className="hidden size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground/70 hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40 @xs/browser:inline-flex"
        onClick={() =>
          onViewportChange({
            width: viewport.height,
            height: viewport.width,
            ...(viewport.mobile === undefined ? {} : { mobile: viewport.mobile }),
          })
        }
      >
        <RotateDeviceIcon className="size-3.5" />
      </button>

      <div className="hidden shrink-0 items-center gap-1 @sm/browser:flex">
        <button
          type="button"
          aria-label="Zoom out"
          className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground/70 hover:bg-accent hover:text-foreground"
          onClick={() => onZoomChange(steppedZoom(zoomFactor, -1))}
        >
          −
        </button>
        <button
          type="button"
          aria-label="Reset zoom"
          data-testid="browser-zoom-value"
          className="min-w-9 shrink-0 rounded-md px-0.5 font-mono text-[10px] text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={() => onZoomChange(1)}
        >
          {Math.round(zoomFactor * 100)}%
        </button>
        <button
          type="button"
          aria-label="Zoom in"
          className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground/70 hover:bg-accent hover:text-foreground"
          onClick={() => onZoomChange(steppedZoom(zoomFactor, 1))}
        >
          +
        </button>
      </div>

      <button
        type="button"
        aria-label="Hide device toolbar"
        className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground/70 hover:bg-accent hover:text-foreground"
        onClick={onClose}
      >
        <XIcon className="size-3.5" />
      </button>
    </div>
  );
}

/** One size in the size menu, chosen by its id. */
function PageSizeMenuItem({
  id,
  label,
  detail,
  mono = true,
}: {
  id: string;
  label: string;
  detail: string;
  mono?: boolean;
}) {
  return (
    <MenuRadioItem value={id} data-testid={`browser-page-size-${id}`}>
      <PageSizeLabel label={label} detail={detail} mono={mono} />
    </MenuRadioItem>
  );
}

/** Empty means "let it fill", which is how you get back to responsive by typing. */
function DimensionInput({
  label,
  value,
  onCommit,
}: {
  label: string;
  value: number | null;
  onCommit: (value: number | null) => void;
}) {
  const [draft, setDraft] = useState(value === null ? "" : String(value));
  useEffect(() => {
    setDraft(value === null ? "" : String(value));
  }, [value]);

  const commit = () => {
    const trimmed = draft.trim();
    if (trimmed === "") {
      onCommit(null);
      return;
    }
    const parsed = Number.parseInt(trimmed, 10);
    onCommit(
      Number.isNaN(parsed) || parsed < 1 ? value : Math.min(parsed, MAX_BROWSER_PAGE_DIMENSION),
    );
  };

  return (
    <input
      aria-label={label}
      data-testid={`browser-device-${label.toLowerCase()}`}
      inputMode="numeric"
      className="w-12 shrink-0 rounded-md border border-border bg-background px-1 py-1 text-center font-mono text-[11px] text-muted-foreground outline-none focus:border-ring focus:text-foreground"
      placeholder="auto"
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          commit();
        }
      }}
    />
  );
}
