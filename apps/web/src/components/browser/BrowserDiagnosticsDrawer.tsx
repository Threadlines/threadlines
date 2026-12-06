import type {
  DesktopPreviewConsoleEntry,
  DesktopPreviewDiagnostics,
  DesktopPreviewNetworkBodyResult,
  DesktopPreviewNetworkRequest,
} from "@threadlines/contracts";
import {
  BanIcon,
  CheckIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  PaperclipIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export type DiagnosticsDrawerTab = "console" | "network";

const DIAGNOSTICS_POLL_MS = 1_500;

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function consoleLevelTag(level: string): { label: string; className: string } {
  const lower = level.toLowerCase();
  if (lower === "error") {
    return { label: "ERR", className: "text-destructive" };
  }
  if (lower === "warn" || lower === "warning") {
    return { label: "WRN", className: "text-warning-foreground" };
  }
  if (lower === "info") {
    return { label: "INF", className: "text-muted-foreground" };
  }
  return { label: "LOG", className: "text-muted-foreground" };
}

function isFailedRequest(request: DesktopPreviewNetworkRequest): boolean {
  return request.errorText !== null || (request.status !== null && request.status >= 400);
}

function formatConsoleAttachment(
  pageUrl: string | null,
  entry: DesktopPreviewConsoleEntry,
): { name: string; text: string } {
  const lines = [
    ...(pageUrl === null ? [] : [`Page: ${pageUrl}`]),
    `Console (${entry.level}) at ${entry.at}:`,
    "",
    entry.text,
  ];
  return { name: `console-${entry.level}.txt`, text: lines.join("\n") };
}

function formatNetworkAttachment(
  pageUrl: string | null,
  request: DesktopPreviewNetworkRequest,
  body?: DesktopPreviewNetworkBodyResult | undefined,
): { name: string; text: string } {
  const statusLine =
    request.status !== null
      ? `${request.status}${request.statusText ? ` ${request.statusText}` : ""}`
      : (request.errorText ?? "pending");
  const lines = [
    ...(pageUrl === null ? [] : [`Page: ${pageUrl}`]),
    `${request.method} ${request.url}`,
    `Status: ${statusLine}`,
    `Type: ${request.resourceType}${request.mimeType ? ` (${request.mimeType})` : ""}`,
    ...(request.durationMs === null ? [] : [`Duration: ${Math.round(request.durationMs)}ms`]),
    ...(request.encodedBytes === null ? [] : [`Size: ${formatBytes(request.encodedBytes)}`]),
  ];
  if (body?.ok) {
    lines.push("", body.truncated ? "Response body (truncated):" : "Response body:", body.body);
  }
  return { name: `network-${request.requestId}.txt`, text: lines.join("\n") };
}

/**
 * Collapsible console and network diagnostics drawer mounted below the browser
 * slot so the live `<webview>` resizes above it via CSS anchor positioning.
 *
 * Polls `previewDiagnostics` passively only while open, keeps response body
 * capture opt-in (off by default), and lets the user attach individual console
 * entries or network requests to the active thread's composer.
 */
export function BrowserDiagnosticsDrawer({
  getWebContentsId,
  pageUrl,
  tab,
  onTabChange,
  onAttach,
  onOpenDevTools,
  onClose,
}: {
  getWebContentsId: () => number | null;
  pageUrl: string | null;
  tab: DiagnosticsDrawerTab;
  onTabChange: (tab: DiagnosticsDrawerTab) => void;
  onAttach?: ((attachment: { name: string; text: string }) => void) | undefined;
  onOpenDevTools: () => void;
  onClose: () => void;
}) {
  const [diagnostics, setDiagnostics] = useState<DesktopPreviewDiagnostics>({
    attached: true,
    capturingBodies: false,
    console: [],
    requests: [],
  });
  const [hasPage, setHasPage] = useState(() => getWebContentsId() !== null);
  const [filter, setFilter] = useState("");
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [failedOnly, setFailedOnly] = useState(false);
  const [expandedConsoleIndex, setExpandedConsoleIndex] = useState<number | null>(null);
  const [expandedRequestId, setExpandedRequestId] = useState<string | null>(null);
  const [bodiesByRequestId, setBodiesByRequestId] = useState<
    Record<string, DesktopPreviewNetworkBodyResult>
  >({});
  const [loadingBodyId, setLoadingBodyId] = useState<string | null>(null);
  const [attachedKey, setAttachedKey] = useState<string | null>(null);
  const attachedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (attachedTimerRef.current !== null) {
        window.clearTimeout(attachedTimerRef.current);
      }
    };
  }, []);

  const refreshDiagnostics = useCallback(async () => {
    const webContentsId = getWebContentsId();
    setHasPage(webContentsId !== null);
    if (webContentsId === null) {
      setDiagnostics({ attached: true, capturingBodies: false, console: [], requests: [] });
      return;
    }
    const read = window.desktopBridge?.previewDiagnostics;
    if (read === undefined) return;
    try {
      const next = await read({ webContentsId });
      setDiagnostics(next);
    } catch {
      // Guest detached or navigated mid-poll; next tick recovers.
    }
  }, [getWebContentsId]);

  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    const poll = () => {
      if (cancelled || inFlight) return;
      const webContentsId = getWebContentsId();
      if (webContentsId === null) {
        if (!cancelled) {
          setHasPage(false);
          setDiagnostics({ attached: true, capturingBodies: false, console: [], requests: [] });
        }
        return;
      }
      if (!cancelled) setHasPage(true);
      const read = window.desktopBridge?.previewDiagnostics;
      if (read === undefined) return;
      inFlight = true;
      void read({ webContentsId })
        .then((next) => {
          if (!cancelled) setDiagnostics(next);
        })
        .catch(() => undefined)
        .finally(() => {
          inFlight = false;
        });
    };
    poll();
    const interval = window.setInterval(poll, DIAGNOSTICS_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [getWebContentsId]);

  const handleControl = useCallback(
    async (action: "clear" | "clear-console" | "enable-bodies" | "disable-bodies") => {
      const webContentsId = getWebContentsId();
      if (webContentsId === null) return;
      const control = window.desktopBridge?.previewDiagnosticsControl;
      if (control === undefined) return;
      try {
        await control({ webContentsId, action });
        if (action === "clear") {
          setBodiesByRequestId({});
          setExpandedRequestId(null);
          setExpandedConsoleIndex(null);
        } else if (action === "clear-console") {
          setExpandedConsoleIndex(null);
        }
        await refreshDiagnostics();
      } catch {
        // Ignored when guest disappeared.
      }
    },
    [getWebContentsId, refreshDiagnostics],
  );

  const handlePreviewBody = useCallback(
    async (requestId: string) => {
      const webContentsId = getWebContentsId();
      if (webContentsId === null) return;
      const readBody = window.desktopBridge?.previewNetworkBody;
      if (readBody === undefined) return;
      setLoadingBodyId(requestId);
      try {
        const result = await readBody({ webContentsId, requestId });
        setBodiesByRequestId((current) => ({ ...current, [requestId]: result }));
      } catch {
        setBodiesByRequestId((current) => ({
          ...current,
          [requestId]: { ok: false, reason: "Could not read response body." },
        }));
      } finally {
        setLoadingBodyId((current) => (current === requestId ? null : current));
      }
    },
    [getWebContentsId],
  );

  const triggerAttach = useCallback(
    (key: string, attachment: { name: string; text: string }) => {
      if (onAttach === undefined) return;
      onAttach(attachment);
      setAttachedKey(key);
      if (attachedTimerRef.current !== null) {
        window.clearTimeout(attachedTimerRef.current);
      }
      attachedTimerRef.current = window.setTimeout(() => setAttachedKey(null), 1_400);
    },
    [onAttach],
  );

  const query = filter.trim().toLowerCase();

  const consoleErrorCount = useMemo(
    () => diagnostics.console.filter((entry) => entry.level.toLowerCase() === "error").length,
    [diagnostics.console],
  );
  const networkFailedCount = useMemo(
    () => diagnostics.requests.filter(isFailedRequest).length,
    [diagnostics.requests],
  );

  const filteredConsole = useMemo(() => {
    return diagnostics.console
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) => {
        if (errorsOnly && entry.level.toLowerCase() !== "error") return false;
        if (query !== "" && !`${entry.level} ${entry.text}`.toLowerCase().includes(query)) {
          return false;
        }
        return true;
      });
  }, [diagnostics.console, errorsOnly, query]);

  const filteredRequests = useMemo(() => {
    return diagnostics.requests.filter((request) => {
      if (failedOnly && !isFailedRequest(request)) return false;
      if (query !== "") {
        const hay =
          `${request.method} ${request.url} ${request.status ?? ""} ${request.resourceType}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });
  }, [diagnostics.requests, failedOnly, query]);

  return (
    <div
      data-testid="browser-diagnostics-drawer"
      className="flex h-56 shrink-0 flex-col border-t border-border bg-card text-foreground"
    >
      {/* Header bar */}
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-border/70 px-2 select-none">
        <div className="flex h-full items-center gap-1" role="tablist" aria-label="Diagnostics">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "console"}
            data-testid="browser-diagnostics-tab-console"
            className={cn(
              "inline-flex h-full items-center gap-1.5 border-b-2 px-1.5 text-[11px] font-medium transition-colors",
              tab === "console"
                ? "border-foreground text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
            onClick={() => onTabChange("console")}
          >
            <span>Console</span>
            {diagnostics.console.length > 0 ? (
              <span
                className={cn(
                  "font-mono text-[10px] tabular-nums",
                  consoleErrorCount > 0 ? "text-destructive" : "text-muted-foreground",
                )}
              >
                {diagnostics.console.length}
              </span>
            ) : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "network"}
            data-testid="browser-diagnostics-tab-network"
            className={cn(
              "inline-flex h-full items-center gap-1.5 border-b-2 px-1.5 text-[11px] font-medium transition-colors",
              tab === "network"
                ? "border-foreground text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
            onClick={() => onTabChange("network")}
          >
            <span>Network</span>
            {diagnostics.requests.length > 0 ? (
              <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                {diagnostics.requests.length}
              </span>
            ) : null}
            {networkFailedCount > 0 ? (
              <span className="font-mono text-[10px] tabular-nums text-destructive">
                ({networkFailedCount})
              </span>
            ) : null}
          </button>
        </div>

        <input
          type="text"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          placeholder="Filter…"
          aria-label="Filter diagnostics"
          data-testid="browser-diagnostics-filter"
          className="ms-1 h-5.5 min-w-16 max-w-44 flex-1 rounded-sm border border-border/70 bg-background px-1.5 text-[11px] text-foreground placeholder:text-muted-foreground focus:border-ring focus:outline-none"
        />

        {tab === "console" ? (
          <button
            type="button"
            aria-pressed={errorsOnly}
            data-testid="browser-diagnostics-errors-only"
            className={cn(
              "inline-flex h-5.5 shrink-0 items-center rounded-sm border px-1.5 text-[10px] font-medium transition-colors",
              errorsOnly
                ? "border-destructive/40 bg-destructive/10 text-destructive"
                : "border-border/70 text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
            onClick={() => setErrorsOnly((current) => !current)}
          >
            Errors
          </button>
        ) : (
          <>
            <button
              type="button"
              aria-pressed={failedOnly}
              data-testid="browser-diagnostics-failed-only"
              className={cn(
                "inline-flex h-5.5 shrink-0 items-center rounded-sm border px-1.5 text-[10px] font-medium transition-colors",
                failedOnly
                  ? "border-destructive/40 bg-destructive/10 text-destructive"
                  : "border-border/70 text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
              onClick={() => setFailedOnly((current) => !current)}
            >
              Failed
            </button>
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-pressed={diagnostics.capturingBodies}
                    data-testid="browser-diagnostics-capture-bodies"
                    className={cn(
                      "inline-flex h-5.5 shrink-0 items-center rounded-sm border px-1.5 text-[10px] font-medium transition-colors",
                      diagnostics.capturingBodies
                        ? "border-primary/40 bg-primary/10 text-primary"
                        : "border-border/70 text-muted-foreground hover:bg-accent hover:text-foreground",
                    )}
                    onClick={() =>
                      void handleControl(
                        diagnostics.capturingBodies ? "disable-bodies" : "enable-bodies",
                      )
                    }
                  />
                }
              >
                Bodies
              </TooltipTrigger>
              <TooltipPopup side="top">
                {diagnostics.capturingBodies
                  ? "Stop buffering response bodies for new requests"
                  : "Buffer text response bodies for new requests"}
              </TooltipPopup>
            </Tooltip>
          </>
        )}

        <div className="ms-auto flex shrink-0 items-center gap-0.5">
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={tab === "console" ? "Clear console" : "Clear diagnostics"}
                  data-testid="browser-diagnostics-clear"
                  className="inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
                  onClick={() => void handleControl(tab === "console" ? "clear-console" : "clear")}
                />
              }
            >
              <BanIcon className="size-3" />
            </TooltipTrigger>
            <TooltipPopup side="top">
              {tab === "console" ? "Clear console" : "Clear diagnostics"}
            </TooltipPopup>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label="Open full DevTools"
                  data-testid="browser-diagnostics-open-devtools"
                  className="inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
                  onClick={onOpenDevTools}
                />
              }
            >
              <ExternalLinkIcon className="size-3" />
            </TooltipTrigger>
            <TooltipPopup side="top">Open full DevTools</TooltipPopup>
          </Tooltip>
          <button
            type="button"
            aria-label="Close diagnostics"
            data-testid="browser-diagnostics-close"
            className="inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={onClose}
          >
            <XIcon className="size-3.5" />
          </button>
        </div>
      </div>

      {/* DevTools-open notice */}
      {!diagnostics.attached ? (
        <div
          data-testid="browser-diagnostics-detached-notice"
          className="shrink-0 border-b border-border/60 bg-muted/40 px-2.5 py-1.5 text-[11px] text-muted-foreground"
        >
          DevTools is open in another window. Close DevTools to inspect here.
        </div>
      ) : null}

      {/* Scrollable body */}
      <div className="min-h-0 flex-1 overflow-y-auto font-mono text-[11px] select-text">
        {!hasPage ? (
          <p className="px-3 py-4 font-sans text-xs text-muted-foreground">
            Open a page to inspect console and network activity.
          </p>
        ) : tab === "console" ? (
          filteredConsole.length === 0 ? (
            <p className="px-3 py-4 font-sans text-xs text-muted-foreground">
              {diagnostics.console.length === 0
                ? "No console messages yet."
                : "No console messages match this filter."}
            </p>
          ) : (
            <div className="divide-y divide-border/40">
              {filteredConsole.map(({ entry, index }) => {
                const tag = consoleLevelTag(entry.level);
                const expanded = expandedConsoleIndex === index;
                const key = `console-${index}`;
                return (
                  <div
                    key={key}
                    className={cn(
                      "group px-2 py-1 hover:bg-accent/40",
                      entry.level.toLowerCase() === "error" && "bg-destructive/[0.04]",
                    )}
                  >
                    <div className="flex items-start gap-2">
                      <button
                        type="button"
                        className="flex min-w-0 flex-1 items-start gap-2 text-left"
                        onClick={() => setExpandedConsoleIndex(expanded ? null : index)}
                      >
                        <span
                          className={cn("w-7 shrink-0 text-[10px] font-semibold", tag.className)}
                        >
                          {tag.label}
                        </span>
                        <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
                          {formatTime(entry.at)}
                        </span>
                        <span
                          className={cn(
                            "min-w-0 flex-1 text-foreground",
                            expanded ? "whitespace-pre-wrap break-all" : "truncate",
                          )}
                        >
                          {entry.text}
                        </span>
                      </button>
                      {onAttach === undefined ? null : (
                        <button
                          type="button"
                          data-testid={`browser-diagnostics-attach-console-${index}`}
                          className={cn(
                            "inline-flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-0.5 font-sans text-[10px] text-muted-foreground transition-opacity hover:bg-accent hover:text-foreground",
                            expanded || attachedKey === key
                              ? "opacity-100"
                              : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
                          )}
                          onClick={() =>
                            triggerAttach(key, formatConsoleAttachment(pageUrl, entry))
                          }
                        >
                          {attachedKey === key ? (
                            <>
                              <CheckIcon className="size-2.5 text-primary" />
                              <span>Attached</span>
                            </>
                          ) : (
                            <>
                              <PaperclipIcon className="size-2.5" />
                              <span>Attach</span>
                            </>
                          )}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : filteredRequests.length === 0 ? (
          <p className="px-3 py-4 font-sans text-xs text-muted-foreground">
            {diagnostics.requests.length === 0
              ? "No network requests recorded yet."
              : "No requests match this filter."}
          </p>
        ) : (
          <div className="divide-y divide-border/40">
            {filteredRequests.map((request) => {
              const failed = isFailedRequest(request);
              const expanded = expandedRequestId === request.requestId;
              const bodyResult = bodiesByRequestId[request.requestId];
              const key = `network-${request.requestId}`;
              return (
                <div key={request.requestId} className={cn(failed && "bg-destructive/[0.04]")}>
                  <div className="group flex items-center gap-2 px-2 py-1 hover:bg-accent/40">
                    <button
                      type="button"
                      data-testid={`browser-diagnostics-request-${request.requestId}`}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                      onClick={() => setExpandedRequestId(expanded ? null : request.requestId)}
                    >
                      <ChevronRightIcon
                        className={cn(
                          "size-3 shrink-0 text-muted-foreground transition-transform",
                          expanded && "rotate-90",
                        )}
                      />
                      <span className="w-10 shrink-0 text-[10px] text-muted-foreground">
                        {request.method}
                      </span>
                      <span
                        className={cn(
                          "w-9 shrink-0 text-[10px] tabular-nums",
                          failed ? "font-semibold text-destructive" : "text-foreground/80",
                        )}
                      >
                        {request.status !== null
                          ? request.status
                          : request.errorText !== null
                            ? "ERR"
                            : "…"}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-foreground">{request.url}</span>
                      <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
                        {request.durationMs !== null ? `${Math.round(request.durationMs)}ms` : ""}
                      </span>
                      <span className="w-14 shrink-0 text-right text-[10px] tabular-nums text-muted-foreground">
                        {formatBytes(request.encodedBytes)}
                      </span>
                    </button>
                    {onAttach === undefined ? null : (
                      <button
                        type="button"
                        data-testid={`browser-diagnostics-attach-network-${request.requestId}`}
                        className={cn(
                          "inline-flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-0.5 font-sans text-[10px] text-muted-foreground transition-opacity hover:bg-accent hover:text-foreground",
                          expanded || attachedKey === key
                            ? "opacity-100"
                            : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
                        )}
                        onClick={() =>
                          triggerAttach(key, formatNetworkAttachment(pageUrl, request, bodyResult))
                        }
                      >
                        {attachedKey === key ? (
                          <>
                            <CheckIcon className="size-2.5 text-primary" />
                            <span>Attached</span>
                          </>
                        ) : (
                          <>
                            <PaperclipIcon className="size-2.5" />
                            <span>Attach</span>
                          </>
                        )}
                      </button>
                    )}
                  </div>
                  {expanded ? (
                    <div className="border-t border-border/40 bg-muted/25 px-3 py-2 text-[11px]">
                      <p className="break-all text-foreground">{request.url}</p>
                      <p className="mt-1 font-sans text-[10px] text-muted-foreground">
                        {request.resourceType}
                        {request.mimeType ? ` · ${request.mimeType}` : ""}
                        {request.statusText ? ` · ${request.statusText}` : ""}
                        {request.errorText ? ` · ${request.errorText}` : ""}
                      </p>
                      <div className="mt-2 flex flex-wrap items-center gap-2 font-sans">
                        {request.bodyAvailable ? (
                          <button
                            type="button"
                            disabled={loadingBodyId === request.requestId}
                            data-testid={`browser-diagnostics-preview-body-${request.requestId}`}
                            className="inline-flex h-6 items-center rounded-sm border border-border/80 bg-background px-2 text-[11px] text-foreground hover:bg-accent disabled:opacity-50"
                            onClick={() => void handlePreviewBody(request.requestId)}
                          >
                            {loadingBodyId === request.requestId
                              ? "Loading body…"
                              : bodyResult !== undefined
                                ? "Reload body"
                                : "Preview body"}
                          </button>
                        ) : (
                          <span className="text-[11px] text-muted-foreground">
                            {diagnostics.capturingBodies
                              ? "Response body is unavailable for this request."
                              : "Enable Bodies above to buffer new responses."}
                          </span>
                        )}
                      </div>
                      {bodyResult !== undefined ? (
                        bodyResult.ok ? (
                          <pre
                            data-testid={`browser-diagnostics-body-${request.requestId}`}
                            className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-sm border border-border/60 bg-background p-2 text-[10px] text-foreground"
                          >
                            {bodyResult.body}
                            {bodyResult.truncated ? "\n… (truncated)" : ""}
                          </pre>
                        ) : (
                          <p
                            data-testid={`browser-diagnostics-body-refusal-${request.requestId}`}
                            className="mt-2 font-sans text-[11px] text-muted-foreground"
                          >
                            {bodyResult.reason}
                          </p>
                        )
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
