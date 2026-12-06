import type {
  PreviewAutomationConsoleResult,
  PreviewAutomationNetworkResult,
  PreviewAutomationScreenshot,
  PreviewAutomationTabsSchema,
  PreviewRemoteCommandAction,
  ScopedThreadRef,
} from "@threadlines/contracts";
import { browserSearchUrl } from "@threadlines/shared/browserSearch";
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  CameraIcon,
  CheckIcon,
  GlobeIcon,
  MaximizeIcon,
  MinimizeIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCwIcon,
  SendHorizontalIcon,
  TerminalSquareIcon,
  WifiOffIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { scopedThreadKey } from "@threadlines/client-runtime";
import { readEnvironmentApi } from "../../environmentApi";
import { getClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { resolveAddressEntry } from "./addressEntry";
import { LocalServerPicker } from "./LocalServerPicker";

type RemoteTabsResult = typeof PreviewAutomationTabsSchema.Type;
type RemoteTab = RemoteTabsResult["tabs"][number];

const REMOTE_REFRESH_INTERVAL_MS = 1_200;
const DISCONNECTED_POLL_INTERVAL_MS = 4_000;

function formatScreenshotDataUrl(shot: PreviewAutomationScreenshot): string {
  const mime = shot.mimeType ?? "image/png";
  return `data:${mime};base64,${shot.data}`;
}

function hostSlugFromUrl(url: string): string {
  try {
    return new URL(url).host.replace(":", "-") || "page";
  } catch {
    return "page";
  }
}

export function BrowserRemoteView({
  threadRef,
  flexGrow,
  expanded,
  onToggleExpanded,
  onClose,
  onScreenshot,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly flexGrow: number;
  readonly expanded: boolean;
  readonly onToggleExpanded: () => void;
  readonly onClose: () => void;
  readonly onScreenshot?:
    | ((input: { dataUrl: string; name: string }, originThreadKey?: string) => boolean)
    | undefined;
}) {
  const threadKey = scopedThreadKey(threadRef);
  const [connected, setConnected] = useState<boolean | null>(null);
  const [tabs, setTabs] = useState<ReadonlyArray<RemoteTab>>([]);
  const [selectedTabId, setSelectedTabId] = useState<string | null>(null);
  const [screenshotState, setScreenshotState] = useState<{
    readonly tabId: string;
    readonly shot: PreviewAutomationScreenshot;
  } | null>(null);
  const [addressDraft, setAddressDraft] = useState("");
  const [addressEditing, setAddressEditing] = useState(false);
  const [liveRefresh, setLiveRefresh] = useState(true);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lastTap, setLastTap] = useState<{
    readonly tabId: string;
    readonly x: number;
    readonly y: number;
    readonly pctX: number;
    readonly pctY: number;
  } | null>(null);
  const [textDraft, setTextDraft] = useState("");
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [diagnosticsTab, setDiagnosticsTab] = useState<"console" | "network">("console");
  const [consoleResult, setConsoleResult] = useState<PreviewAutomationConsoleResult | null>(null);
  const [networkResult, setNetworkResult] = useState<PreviewAutomationNetworkResult | null>(null);
  const [captureConfirmed, setCaptureConfirmed] = useState(false);

  const imgRef = useRef<HTMLImageElement | null>(null);
  const refreshInFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const selectedTabIdRef = useRef<string | null>(null);
  const addressEditingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    selectedTabIdRef.current = selectedTabId;
  }, [selectedTabId]);

  useEffect(() => {
    addressEditingRef.current = addressEditing;
  }, [addressEditing]);

  const sendCommand = useCallback(
    async <T = unknown,>(command: PreviewRemoteCommandAction): Promise<T> => {
      const api = readEnvironmentApi(threadRef.environmentId)?.previewRemote;
      if (api === undefined) {
        throw new Error("Remote browser preview is not supported by this environment.");
      }
      return (await api.command({ threadId: threadRef.threadId, command })) as T;
    },
    [threadRef.environmentId, threadRef.threadId],
  );

  const activeTab =
    tabs.find((tab) => tab.id === selectedTabId) ??
    tabs.find((tab) => tab.active) ??
    tabs[0] ??
    null;
  const screenshot =
    screenshotState !== null && activeTab !== null && screenshotState.tabId === activeTab.id
      ? screenshotState.shot
      : null;
  const activeTap =
    lastTap !== null && activeTab !== null && lastTap.tabId === activeTab.id ? lastTap : null;

  const refreshDiagnostics = useCallback(
    async (tabId: string) => {
      const [con, net] = await Promise.all([
        sendCommand<PreviewAutomationConsoleResult>({
          _tag: "console",
          tabId,
          limit: 50,
        }).catch(() => null),
        sendCommand<PreviewAutomationNetworkResult>({
          _tag: "network",
          tabId,
          limit: 50,
        }).catch(() => null),
      ]);
      if (mountedRef.current) {
        if (con !== null) setConsoleResult(con);
        if (net !== null) setNetworkResult(net);
      }
    },
    [sendCommand],
  );

  const refreshAll = useCallback(
    async (options?: { readonly includeDiagnostics?: boolean }) => {
      if (refreshInFlightRef.current) return;
      refreshInFlightRef.current = true;
      try {
        const api = readEnvironmentApi(threadRef.environmentId)?.previewRemote;
        if (api === undefined) {
          if (mountedRef.current) setConnected(false);
          return;
        }
        const status = await api.status({ threadId: threadRef.threadId });
        if (!mountedRef.current) return;
        setConnected(status.connected);
        if (!status.connected) {
          return;
        }
        const tabsRes = await sendCommand<RemoteTabsResult>({ _tag: "tabs" });
        if (!mountedRef.current) return;
        const nextTabs = Array.isArray(tabsRes?.tabs) ? tabsRes.tabs : [];
        setTabs(nextTabs);
        const currentSelected = selectedTabIdRef.current;
        const resolvedTab =
          nextTabs.find((t) => t.id === currentSelected) ??
          nextTabs.find((t) => t.active) ??
          nextTabs[0] ??
          null;
        const targetTabId = resolvedTab?.id ?? null;
        if (targetTabId !== currentSelected) {
          setSelectedTabId(targetTabId);
        }
        if (resolvedTab !== null && !addressEditingRef.current) {
          setAddressDraft(resolvedTab.url);
        }
        if (resolvedTab !== null && resolvedTab.url !== "") {
          const shot = await sendCommand<PreviewAutomationScreenshot>({
            _tag: "screenshot",
            tabId: resolvedTab.id,
          });
          if (!mountedRef.current) return;
          if (typeof shot?.data === "string" && shot.data.length > 0) {
            setScreenshotState({ tabId: resolvedTab.id, shot });
          }
          if (options?.includeDiagnostics === true) {
            await refreshDiagnostics(resolvedTab.id);
          }
        } else if (mountedRef.current) {
          setScreenshotState(null);
        }
        if (mountedRef.current) {
          setErrorMessage(null);
        }
      } catch (error: unknown) {
        if (!mountedRef.current) return;
        const msg = error instanceof Error ? error.message : String(error);
        if (msg.includes("No Threadlines desktop browser is connected")) {
          setConnected(false);
        } else {
          setErrorMessage(msg);
        }
      } finally {
        refreshInFlightRef.current = false;
      }
    },
    [refreshDiagnostics, sendCommand, threadRef.environmentId, threadRef.threadId],
  );

  useEffect(() => {
    if (connected !== true || !diagnosticsOpen || activeTab === null || activeTab.url === "") {
      return;
    }
    let cancelled = false;
    const tabId = activeTab.id;
    void Promise.resolve().then(() => {
      if (!cancelled) void refreshDiagnostics(tabId);
    });
    return () => {
      cancelled = true;
    };
  }, [activeTab, connected, diagnosticsOpen, refreshDiagnostics]);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) void refreshAll({ includeDiagnostics: diagnosticsOpen });
    });
    const intervalMs =
      connected === false ? DISCONNECTED_POLL_INTERVAL_MS : REMOTE_REFRESH_INTERVAL_MS;
    if (connected === true && !liveRefresh) {
      return () => {
        cancelled = true;
      };
    }
    const timer = window.setInterval(() => {
      void refreshAll({ includeDiagnostics: diagnosticsOpen });
    }, intervalMs);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [connected, diagnosticsOpen, liveRefresh, refreshAll]);

  const runAction = useCallback(
    async (
      command: PreviewRemoteCommandAction,
      options?: { readonly followActiveTab?: boolean },
    ) => {
      setBusy(true);
      setErrorMessage(null);
      try {
        await sendCommand(command);
        if (options?.followActiveTab === true) {
          selectedTabIdRef.current = null;
          setSelectedTabId(null);
        }
        await refreshAll({ includeDiagnostics: diagnosticsOpen });
      } catch (error: unknown) {
        if (mountedRef.current) {
          setErrorMessage(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (mountedRef.current) {
          setBusy(false);
        }
      }
    },
    [diagnosticsOpen, refreshAll, sendCommand],
  );

  const navigateTo = useCallback(
    (rawUrl: string) => {
      const entry = resolveAddressEntry(rawUrl);
      if (entry === null) return;
      const url =
        entry.kind === "url"
          ? entry.url
          : browserSearchUrl(getClientSettings().browserSearchEngine, entry.query);
      setAddressEditing(false);
      setAddressDraft(url);
      if (activeTab === null) {
        void runAction({ _tag: "openTab", url }, { followActiveTab: true });
      } else {
        void runAction({ _tag: "navigate", tabId: activeTab.id, url });
      }
    },
    [activeTab, runAction],
  );

  const handleStageClick = (event: React.MouseEvent<HTMLImageElement>) => {
    if (screenshot === null || activeTab === null) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const relX = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const relY = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
    const x = Math.round(relX * screenshot.width);
    const y = Math.round(relY * screenshot.height);
    setLastTap({ tabId: activeTab.id, x, y, pctX: relX * 100, pctY: relY * 100 });
    void runAction({ _tag: "click", tabId: activeTab.id, x, y });
  };

  const handleSendText = (submit: boolean) => {
    if (activeTab === null || textDraft === "") return;
    const text = textDraft;
    setTextDraft("");
    if (activeTap !== null) {
      void runAction({
        _tag: "type",
        tabId: activeTab.id,
        x: activeTap.x,
        y: activeTap.y,
        text,
        submit,
      });
    } else if (submit) {
      void runAction({ _tag: "press", tabId: activeTab.id, key: "Enter" });
    }
  };

  const attachCurrentScreenshot = () => {
    if (screenshot === null || onScreenshot === undefined) return;
    const dataUrl = formatScreenshotDataUrl(screenshot);
    const ext = screenshot.mimeType === "image/jpeg" ? "jpg" : "png";
    const name = `${hostSlugFromUrl(activeTab?.url ?? "")}.${ext}`;
    if (onScreenshot({ dataUrl, name }, threadKey)) {
      setCaptureConfirmed(true);
      window.setTimeout(() => {
        if (mountedRef.current) setCaptureConfirmed(false);
      }, 1400);
    }
  };

  return (
    <section
      className="flex min-w-0 flex-col border-l border-border bg-rail"
      style={{ flex: `${flexGrow} 1 0%` }}
      data-testid="browser-remote-panel"
      aria-label="Remote browser preview"
    >
      {/* Top tab strip */}
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border px-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {tabs.map((tab) => {
            const isSelected = tab.id === activeTab?.id;
            const label =
              tab.title || (tab.url === "" ? "New tab" : tab.url.replace(/^https?:\/\//, ""));
            return (
              <div
                key={tab.id}
                data-testid={`browser-remote-tab-${tab.id}`}
                className={cn(
                  "flex max-w-44 shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs",
                  isSelected
                    ? "bg-background font-medium text-foreground"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-center gap-1 truncate"
                  onClick={() => {
                    selectedTabIdRef.current = tab.id;
                    setSelectedTabId(tab.id);
                    void runAction({ _tag: "selectTab", tabId: tab.id });
                  }}
                >
                  <GlobeIcon className="size-3 shrink-0" />
                  <span className="truncate">{label}</span>
                </button>
                {tabs.length > 1 ? (
                  <button
                    type="button"
                    aria-label={`Close ${label}`}
                    className="inline-flex size-4 shrink-0 items-center justify-center rounded hover:bg-accent"
                    onClick={() => void runAction({ _tag: "closeTab", tabId: tab.id })}
                  >
                    <XIcon className="size-3" />
                  </button>
                ) : null}
              </div>
            );
          })}
          {connected ? (
            <button
              type="button"
              aria-label="New tab"
              data-testid="browser-remote-new-tab"
              className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              onClick={() => void runAction({ _tag: "openTab" }, { followActiveTab: true })}
            >
              <PlusIcon className="size-3.5" />
            </button>
          ) : null}
        </div>
        <span className="hidden shrink-0 rounded-sm bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground sm:inline-block">
          Remote
        </span>
        <button
          type="button"
          aria-label={expanded ? "Restore chat" : "Expand browser"}
          className="hidden size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground sm:inline-flex"
          onClick={onToggleExpanded}
        >
          {expanded ? <MinimizeIcon className="size-3.5" /> : <MaximizeIcon className="size-3.5" />}
        </button>
        <button
          type="button"
          aria-label="Close browser"
          data-testid="browser-remote-close"
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={onClose}
        >
          <XIcon className="size-3.5" />
        </button>
      </div>

      {/* Toolbar */}
      <div className="flex h-11 shrink-0 items-center gap-1 border-b border-border px-2">
        <button
          type="button"
          aria-label="Back"
          disabled={!connected || activeTab === null || busy}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
          onClick={() =>
            activeTab && void runAction({ _tag: "history", tabId: activeTab.id, action: "back" })
          }
        >
          <ArrowLeftIcon className="size-3.5" />
        </button>
        <button
          type="button"
          aria-label="Forward"
          disabled={!connected || activeTab === null || busy}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
          onClick={() =>
            activeTab && void runAction({ _tag: "history", tabId: activeTab.id, action: "forward" })
          }
        >
          <ArrowRightIcon className="size-3.5" />
        </button>
        <button
          type="button"
          aria-label="Reload"
          disabled={!connected || activeTab === null || busy}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
          onClick={() =>
            activeTab && void runAction({ _tag: "history", tabId: activeTab.id, action: "reload" })
          }
        >
          <RotateCwIcon className={cn("size-3.5", busy && "animate-spin")} />
        </button>

        <form
          className="min-w-0 flex-1"
          onSubmit={(event) => {
            event.preventDefault();
            navigateTo(addressDraft);
          }}
        >
          <input
            aria-label="Remote address"
            data-testid="browser-remote-address"
            disabled={!connected}
            className="w-full truncate rounded-md border border-border bg-background px-2 py-1 font-mono text-xs text-foreground outline-none focus:border-ring disabled:opacity-50"
            placeholder="Enter URL or localhost port"
            value={addressDraft}
            onFocus={() => setAddressEditing(true)}
            onBlur={() => setAddressEditing(false)}
            onChange={(event) => setAddressDraft(event.target.value)}
          />
        </form>

        <button
          type="button"
          aria-label={liveRefresh ? "Pause live refresh" : "Resume live refresh"}
          data-testid="browser-remote-live-toggle"
          disabled={!connected}
          className={cn(
            "inline-flex size-7 shrink-0 items-center justify-center rounded-md hover:bg-accent hover:text-foreground disabled:opacity-40",
            liveRefresh ? "text-primary-readable" : "text-muted-foreground",
          )}
          onClick={() => setLiveRefresh((prev) => !prev)}
        >
          {liveRefresh ? <PauseIcon className="size-3.5" /> : <PlayIcon className="size-3.5" />}
        </button>

        <button
          type="button"
          aria-label={diagnosticsOpen ? "Hide diagnostics" : "Show diagnostics"}
          data-testid="browser-remote-diagnostics-toggle"
          disabled={!connected}
          className={cn(
            "inline-flex size-7 shrink-0 items-center justify-center rounded-md hover:bg-accent hover:text-foreground disabled:opacity-40",
            diagnosticsOpen ? "bg-accent text-foreground" : "text-muted-foreground",
          )}
          onClick={() => setDiagnosticsOpen((prev) => !prev)}
        >
          <TerminalSquareIcon className="size-3.5" />
        </button>

        {onScreenshot !== undefined ? (
          <button
            type="button"
            aria-label={captureConfirmed ? "Screenshot attached" : "Attach screenshot"}
            data-testid="browser-remote-screenshot"
            disabled={screenshot === null}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
            onClick={attachCurrentScreenshot}
          >
            {captureConfirmed ? (
              <CheckIcon className="size-3.5 text-primary-readable" />
            ) : (
              <CameraIcon className="size-3.5" />
            )}
          </button>
        ) : null}
      </div>

      {errorMessage !== null ? (
        <div
          data-testid="browser-remote-error"
          className="shrink-0 border-b border-border bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
        >
          {errorMessage}
        </div>
      ) : null}

      {/* Viewport */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-auto bg-background">
        {connected === false ? (
          <div
            data-testid="browser-remote-disconnected"
            className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center"
          >
            <WifiOffIcon className="size-6 text-muted-foreground" />
            <div className="space-y-1">
              <p className="text-sm font-medium text-foreground">Desktop browser not connected</p>
              <p className="max-w-xs text-xs text-muted-foreground">
                Open Threadlines on your computer to view and control this thread's live browser
                from here.
              </p>
            </div>
            <button
              type="button"
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground hover:bg-accent"
              onClick={() => void refreshAll({ includeDiagnostics: diagnosticsOpen })}
            >
              <RefreshCwIcon className="size-3.5" />
              <span>Retry</span>
            </button>
          </div>
        ) : connected === null ? (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            Connecting to desktop browser…
          </div>
        ) : activeTab === null || activeTab.url === "" ? (
          <div className="h-full overflow-auto px-3">
            <LocalServerPicker
              environmentId={threadRef.environmentId}
              threadId={threadRef.threadId}
              onSelect={(port) => navigateTo(`http://localhost:${port}`)}
            />
          </div>
        ) : (
          <div
            className="flex min-h-0 flex-1 items-center justify-center p-2"
            onWheel={(event) => {
              if (activeTab === null || busy) return;
              void runAction({
                _tag: "scroll",
                tabId: activeTab.id,
                deltaX: Math.round(event.deltaX),
                deltaY: Math.round(event.deltaY),
              });
            }}
          >
            {screenshot !== null ? (
              <div className="relative inline-block max-h-full max-w-full overflow-hidden rounded-md border border-border bg-card">
                <img
                  ref={imgRef}
                  src={formatScreenshotDataUrl(screenshot)}
                  alt={activeTab.title || activeTab.url}
                  data-testid="browser-remote-viewport-image"
                  draggable={false}
                  className="block max-h-full max-w-full cursor-pointer object-contain select-none"
                  onClick={handleStageClick}
                />
                {activeTap !== null ? (
                  <span
                    aria-hidden
                    className="pointer-events-none absolute size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-primary bg-primary/30"
                    style={{ left: `${activeTap.pctX}%`, top: `${activeTap.pctY}%` }}
                  />
                ) : null}
              </div>
            ) : (
              <div className="text-xs text-muted-foreground">Loading live preview…</div>
            )}
          </div>
        )}
      </div>

      {/* Compact touch/input control bar */}
      {connected && activeTab !== null && activeTab.url !== "" ? (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-border bg-card px-2 py-1.5">
          <form
            className="flex min-w-0 flex-1 items-center gap-1"
            onSubmit={(event) => {
              event.preventDefault();
              handleSendText(true);
            }}
          >
            <input
              aria-label="Type into tapped field"
              data-testid="browser-remote-type-input"
              className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground outline-none focus:border-ring"
              placeholder={activeTap ? "Type into tapped field…" : "Tap a field, then type…"}
              value={textDraft}
              onChange={(event) => setTextDraft(event.target.value)}
            />
            <button
              type="submit"
              aria-label="Send text"
              disabled={busy || textDraft === "" || activeTap === null}
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground hover:opacity-90 disabled:opacity-40"
            >
              <SendHorizontalIcon className="size-3.5" />
            </button>
          </form>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              aria-label="Scroll up"
              disabled={busy}
              className="inline-flex size-7 items-center justify-center rounded-md border border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
              onClick={() => void runAction({ _tag: "scroll", tabId: activeTab.id, deltaY: -360 })}
            >
              <ArrowUpIcon className="size-3.5" />
            </button>
            <button
              type="button"
              aria-label="Scroll down"
              disabled={busy}
              className="inline-flex size-7 items-center justify-center rounded-md border border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
              onClick={() => void runAction({ _tag: "scroll", tabId: activeTab.id, deltaY: 360 })}
            >
              <ArrowDownIcon className="size-3.5" />
            </button>
            <button
              type="button"
              disabled={busy}
              className="rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
              onClick={() => void runAction({ _tag: "press", tabId: activeTab.id, key: "Enter" })}
            >
              Enter
            </button>
          </div>
        </div>
      ) : null}

      {/* Remote diagnostics drawer */}
      {connected && diagnosticsOpen ? (
        <div
          data-testid="browser-remote-diagnostics"
          className="flex h-48 shrink-0 flex-col border-t border-border bg-card text-xs"
        >
          <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-2">
            <button
              type="button"
              className={cn(
                "rounded-sm px-2 py-0.5 text-[11px]",
                diagnosticsTab === "console"
                  ? "bg-accent font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
              onClick={() => setDiagnosticsTab("console")}
            >
              Console ({consoleResult?.total ?? 0})
            </button>
            <button
              type="button"
              className={cn(
                "rounded-sm px-2 py-0.5 text-[11px]",
                diagnosticsTab === "network"
                  ? "bg-accent font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
              onClick={() => setDiagnosticsTab("network")}
            >
              Network ({networkResult?.total ?? 0})
            </button>
            <button
              type="button"
              aria-label="Refresh diagnostics"
              className="ms-auto inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
              onClick={() => {
                if (activeTab !== null) void refreshDiagnostics(activeTab.id);
              }}
            >
              <RefreshCwIcon className="size-3" />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-auto p-2 font-mono text-[11px]">
            {diagnosticsTab === "console" ? (
              (consoleResult?.entries ?? []).length === 0 ? (
                <p className="text-muted-foreground">No console messages.</p>
              ) : (
                <ul className="space-y-1">
                  {(() => {
                    const seen = new Map<string, number>();
                    return consoleResult!.entries.map((entry) => {
                      const base = `${entry.at}:${entry.level}:${entry.text}`;
                      const count = (seen.get(base) ?? 0) + 1;
                      seen.set(base, count);
                      return (
                        <li
                          key={`${base}#${count}`}
                          className={cn(
                            "break-words",
                            entry.level === "error" ? "text-destructive" : "text-foreground",
                          )}
                        >
                          <span className="me-1.5 uppercase text-muted-foreground">
                            [{entry.level}]
                          </span>
                          {entry.text}
                        </li>
                      );
                    });
                  })()}
                </ul>
              )
            ) : (networkResult?.requests ?? []).length === 0 ? (
              <p className="text-muted-foreground">No network requests recorded.</p>
            ) : (
              <ul className="space-y-1">
                {networkResult!.requests.map((req) => (
                  <li key={req.requestId} className="flex items-center gap-2 truncate">
                    <span
                      className={cn(
                        "w-8 shrink-0 tabular-nums",
                        req.errorText !== null || (req.status !== null && req.status >= 400)
                          ? "text-destructive"
                          : "text-muted-foreground",
                      )}
                    >
                      {req.status ?? "ERR"}
                    </span>
                    <span className="w-10 shrink-0 text-muted-foreground">{req.method}</span>
                    <span className="min-w-0 flex-1 truncate text-foreground">{req.url}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}
