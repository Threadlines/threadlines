import type {
  ComputerAppApprovalRequest,
  ComputerApprovalDecision,
  ComputerApprovalRequest,
  ComputerChromeOpenTabApprovalRequest,
  ComputerChromeRedirectApprovalRequest,
  ComputerChromeTabApprovalRequest,
  ComputerRespondApprovalInput,
  EligibleChromeTabSummary,
  EnvironmentId,
} from "@threadlines/contracts";
import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { CheckIcon, RefreshCwIcon, SearchIcon, TriangleAlertIcon } from "lucide-react";
import { Fragment, memo, useCallback, useEffect, useRef, useState } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { RadioGroup } from "../ui/radio-group";
import { Spinner } from "../ui/spinner";
import {
  computerErrorText,
  refreshComputerApprovalTabs,
  respondComputerApproval,
} from "./computerState";

/**
 * A site for display: `https://app.example.com` reads as app.example.com.
 * Any other scheme keeps it, so an http tab never reads like its https twin.
 */
export function originHost(origin: string): string {
  try {
    const url = new URL(origin);
    if (url.host.length === 0) return origin;
    return url.protocol === "https:" ? url.host : `${url.protocol}//${url.host}`;
  } catch {
    return origin;
  }
}

/** Answers one request, and keeps the card's own busy and failure state. */
function useApprovalAnswer(environmentId: EnvironmentId, requestId: string) {
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clearError = useCallback(() => setError(null), []);
  const respond = async (
    decision: ComputerApprovalDecision,
    extra?: Omit<ComputerRespondApprovalInput, "requestId" | "decision">,
  ) => {
    setResponding(true);
    setError(null);
    try {
      await respondComputerApproval(environmentId, { requestId, decision, ...extra });
      // The card leaves when the computer's state drops the request.
    } catch (cause) {
      setError(computerErrorText(cause));
      setResponding(false);
    }
  };
  return { responding, error, clearError, respond };
}

function CardHeading({
  heading,
  position,
  count,
}: {
  readonly heading: string;
  readonly position: number;
  readonly count: number;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-sm tracking-[0.2em] uppercase">Agent request</span>
      <span
        className="min-w-0 break-words text-sm font-medium"
        data-testid="computer-approval-heading"
      >
        {heading}
      </span>
      {count > 1 ? (
        <span className="text-xs text-muted-foreground">
          {position}/{count}
        </span>
      ) : null}
    </div>
  );
}

function CardError({ error }: { readonly error: string | null }) {
  return error === null ? null : (
    <p className="text-[13px] text-destructive-foreground" role="alert">
      {error}
    </p>
  );
}

/** Foreground requests can only be answered in the target PC's desktop app. */
export const ComputerApprovalCard = memo(function ComputerApprovalCard(props: {
  readonly environmentId: EnvironmentId;
  readonly request: ComputerApprovalRequest;
  readonly localDesktopClient?: boolean;
  /** Where this one sits among the thread's waiting requests, from 1. */
  readonly position: number;
  readonly count: number;
}) {
  return props.request.kind === "app" ? (
    <AppApprovalCard key={props.request.requestId} {...props} request={props.request} />
  ) : props.request.kind === "chrome_tab" ? (
    <ChromeTabApprovalCard {...props} request={props.request} />
  ) : props.request.kind === "chrome_open_tab" ? (
    <ChromeOpenTabApprovalCard {...props} request={props.request} />
  ) : (
    <ChromeRedirectApprovalCard {...props} request={props.request} />
  );
});

function AppApprovalCard({
  localDesktopClient,
  environmentId,
  request,
  position,
  count,
}: {
  readonly environmentId: EnvironmentId;
  readonly request: ComputerAppApprovalRequest;
  readonly localDesktopClient?: boolean;
  readonly position: number;
  readonly count: number;
}) {
  const { responding, error, respond } = useApprovalAnswer(environmentId, request.requestId);
  const appName = request.appName.trim() || request.bundleId;
  const [selectedWindowId, selectWindow] = useState<number>();
  const launch = request.launch;
  if (launch) {
    const local = localDesktopClient === true && Boolean(launch.resolvedTarget);
    return (
      <div
        className="@container max-h-[72dvh] space-y-2 overflow-y-auto px-4 py-3 text-[13px] leading-snug wrap-anywhere sm:px-5 sm:py-4"
        data-testid="computer-approval-card"
        data-kind="launch"
      >
        <CardHeading
          heading={request.agentLabel + " wants to launch " + appName}
          position={position}
          count={count}
        />
        <p className="text-muted-foreground">
          <bdi>{launch.computerName}</bdi> · Verified publisher · <bdi>{launch.publisher}</bdi>
        </p>
        {local ? (
          <p className="rounded-md bg-muted px-2 py-1.5 font-mono text-xs">
            <bdi dir="ltr">{launch.resolvedTarget}</bdi>
          </p>
        ) : null}
        {request.reason ? (
          <p>
            <bdi>{request.reason}</bdi>
          </p>
        ) : null}
        {local ? (
          <>
            <p>
              <span className="font-medium">Launch only</span> opens the app without granting
              access.
            </p>
            <p className="font-medium">
              Allowing this thread lets the agent reopen the app and use one new window without
              asking again.
            </p>
            <ul className="list-disc space-y-1 pl-4">
              <li>Read controls and take screenshots.</li>
              {launch.includesInteraction ? (
                <li>Click, type and scroll in the background. Typing can replace existing text.</li>
              ) : null}
              {launch.includesForeground ? (
                <li>
                  Bring the window forward and use your mouse and keyboard. Move your mouse or press
                  a key to stop.
                </li>
              ) : null}
            </ul>
          </>
        ) : (
          <p className="font-medium">
            Approve on <bdi>{launch.computerName}</bdi>.
          </p>
        )}
        <CardError error={error} />
        <div className="grid grid-cols-2 gap-2 @xl:flex @xl:flex-wrap @xl:justify-end">
          <Button
            size="sm"
            variant="destructive-outline"
            disabled={responding}
            onClick={() => void respond("deny")}
          >
            Deny
          </Button>
          {local ? (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={responding}
                onClick={() => void respond("launch_only", { confirmLaunch: true })}
              >
                Launch only
              </Button>
              <Button
                size="sm"
                className="col-span-2 h-auto min-h-8 whitespace-normal"
                disabled={responding}
                onClick={() =>
                  void respond("launch_thread", {
                    confirmLaunch: true,
                    ...(launch.includesInteraction ? { confirmInteraction: true } : {}),
                    ...(launch.includesForeground ? { confirmForeground: true } : {}),
                  })
                }
              >
                Launch and allow in this thread
              </Button>
            </>
          ) : null}
        </div>
      </div>
    );
  }
  const w = request.windows;
  if (w) {
    // Older linked PCs request a single operation and only allow foreground access once.
    const unified = w.includesInteraction !== undefined || w.includesForeground !== undefined;
    const foreground = w.includesForeground ?? w.operation === "foreground";
    const interact = w.includesInteraction ?? w.operation === "interact";
    const canAnswer = !foreground || localDesktopClient === true;
    const canSave = unified && w.canAlwaysAllow === true;
    const target = w.candidates.length === 1 ? w.candidates[0] : undefined;
    const windowId =
      target?.windowId ?? w.candidates.find((c) => c.windowId === selectedWindowId)?.windowId;
    const allow = (decision: "allow_once" | "allow_thread" | "always_allow") => {
      if (!canAnswer || windowId === undefined) return;
      void respond(decision, {
        windowId,
        ...(unified ? { confirmWindow: true } : {}),
        ...(interact ? { confirmInteraction: true } : {}),
        ...(foreground ? { confirmForeground: true } : {}),
      });
    };
    const disabled = responding || windowId === undefined;
    return (
      <div
        className="@container max-h-[72dvh] space-y-2 overflow-y-auto px-4 py-3 text-[13px] leading-snug wrap-anywhere sm:px-5 sm:py-4"
        data-testid="computer-approval-card"
        data-kind="windows"
      >
        <CardHeading
          heading={
            request.agentLabel +
            (foreground
              ? " wants to use your mouse and keyboard in "
              : interact
                ? " wants to interact with "
                : " wants to inspect ") +
            appName
          }
          position={position}
          count={count}
        />
        <p className="text-muted-foreground">
          {w.computer} ·{" "}
          {w.publisher ? "Verified publisher · " + w.publisher : "Unverified publisher"}
        </p>
        {request.reason ? <p>{request.reason}</p> : null}
        {w.candidates.length > 1 ? (
          <fieldset className="min-w-0" disabled={responding || !canAnswer}>
            <legend className="font-medium">
              {canAnswer ? "Choose a window" : "Available windows"}
            </legend>
            {w.candidates.map((c, i) => (
              <label
                key={c.windowId}
                className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 hover:bg-muted"
              >
                <input
                  type="radio"
                  name={request.requestId}
                  checked={windowId === c.windowId}
                  onChange={() => selectWindow(c.windowId)}
                />
                <bdi className="min-w-0">{c.title.trim() || "Untitled window " + (i + 1)}</bdi>
              </label>
            ))}
          </fieldset>
        ) : (
          <p>
            <span className="text-muted-foreground">Window · </span>
            <bdi className="font-medium">
              {target ? target.title.trim() || "Untitled window" : "Window unavailable"}
            </bdi>
          </p>
        )}
        {w.actionSummary ? (
          <p>
            <span className="text-muted-foreground">First action · </span>
            {w.actionSummary}
          </p>
        ) : null}
        <ul className="list-disc space-y-1 pl-4">
          {unified ? (
            <li>The agent can read text and controls and take screenshots.</li>
          ) : w.operation === "screenshot" ? (
            <li>The agent can take screenshots of this window.</li>
          ) : w.operation === "snapshot" ? (
            <li>The agent can read text and controls in this window.</li>
          ) : null}
          {interact ? <li>The agent can click, type and scroll in the background.</li> : null}
          {foreground ? (
            <li>
              Threadlines can bring this window forward and send real mouse or keyboard input. Move
              the mouse or press a key on the PC to stop.
            </li>
          ) : null}
        </ul>
        {w.overwriteWarning || interact ? (
          <p className="font-medium text-warning-foreground">Typing can replace existing text.</p>
        ) : null}
        <CardError error={error} />
        {!canAnswer ? (
          <p className="font-medium">
            Answer this request on <bdi>{w.computer}</bdi>. Mouse and keyboard access requires
            approval on that PC.
          </p>
        ) : (
          <>
            {canSave ? (
              <p>
                <span className="font-medium">Allow in this thread</span> still applies if you
                reopen this app with one window.
                {localDesktopClient
                  ? " If app launching is on, the agent can also reopen it without asking again."
                  : null}
              </p>
            ) : null}
            {canSave ? (
              <p className="text-muted-foreground">
                <span className="font-medium">Always allow</span> applies to all windows of this app
                across threads.
              </p>
            ) : null}
            <div className="grid grid-cols-2 gap-2 gap-y-3 @xl:flex @xl:flex-wrap @xl:items-center @xl:justify-end">
              <Button
                size="sm"
                variant="ghost"
                disabled={responding}
                onClick={() => void respond("block")}
              >
                Block app
              </Button>
              <Button
                size="sm"
                variant="destructive-outline"
                disabled={responding}
                onClick={() => void respond("deny")}
              >
                Deny
              </Button>
              {unified || !foreground ? (
                <Button
                  size="sm"
                  variant="outline"
                  className="col-span-2"
                  disabled={disabled}
                  onClick={() => allow("allow_thread")}
                >
                  Allow in this thread
                </Button>
              ) : null}
              {canSave ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={disabled}
                  onClick={() => allow("always_allow")}
                >
                  Always allow
                </Button>
              ) : null}
              <Button
                size="sm"
                className={canSave ? undefined : "col-span-2"}
                disabled={disabled}
                onClick={() => allow("allow_once")}
              >
                Allow once
              </Button>
            </div>
          </>
        )}
      </div>
    );
  }

  return (
    <div
      className="px-4 py-3.5 sm:px-5 sm:py-4"
      data-testid="computer-approval-card"
      data-kind="app"
    >
      <div className="space-y-2">
        <CardHeading
          heading={`${request.agentLabel} wants to control ${appName}`}
          position={position}
          count={count}
        />
        {request.reason ? (
          <p className="text-[13px] break-words text-muted-foreground">Why: {request.reason}</p>
        ) : null}
        <p className="font-mono text-[12px] break-all text-muted-foreground">{request.bundleId}</p>
        {request.isBrowser ? (
          <p
            className="flex items-start gap-1.5 text-[13px] text-warning-foreground"
            data-testid="computer-approval-browser-warning"
          >
            <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <span>
              This gives the agent all of {appName}: every window and tab it has open, and whatever
              you are signed in to. To share one tab, deny this and ask it to use Chrome control.
            </span>
          </p>
        ) : null}
        <CardError error={error} />
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <Button
          size="sm"
          variant="destructive-outline"
          disabled={responding}
          onClick={() => void respond("deny")}
        >
          Deny
        </Button>
        {request.isBrowser ? null : (
          <Button
            size="sm"
            variant="outline"
            disabled={responding}
            onClick={() => void respond("always_allow")}
          >
            Always allow
          </Button>
        )}
        <Button
          size="sm"
          variant="outline"
          disabled={responding}
          onClick={() => void respond("allow_thread")}
        >
          Allow for this thread
        </Button>
        <Button
          size="sm"
          variant="default"
          disabled={responding}
          onClick={() => void respond("allow_once")}
        >
          Allow once
        </Button>
      </div>
    </div>
  );
}

function ChromeTabApprovalCard({
  environmentId,
  request,
  position,
  count,
}: {
  readonly environmentId: EnvironmentId;
  readonly request: ComputerChromeTabApprovalRequest;
  readonly position: number;
  readonly count: number;
}) {
  if (request.phase === "connecting") {
    const browserLabel = request.connectingBrowserLabel?.trim() || "Chrome";
    return (
      <ChromeConnectingCard
        environmentId={environmentId}
        request={request}
        heading={`${request.agentLabel} wants to use a tab in ${browserLabel}`}
        nextStep={
          request.automatic
            ? "Always allow shares the active or only eligible tab."
            : "You'll pick the tab here next."
        }
        position={position}
        count={count}
      />
    );
  }
  return (
    <ChromeTabPickerCard
      environmentId={environmentId}
      request={request}
      position={position}
      count={count}
    />
  );
}

/**
 * Before the tab list: the browser shows its own "Allow remote debugging?"
 * prompt, which doesn't say who is asking. This card says it is Threadlines,
 * so the user knows to click Allow there.
 */
function ChromeConnectingCard({
  environmentId,
  request,
  heading,
  nextStep,
  position,
  count,
}: {
  readonly environmentId: EnvironmentId;
  readonly request: ComputerChromeTabApprovalRequest | ComputerChromeOpenTabApprovalRequest;
  readonly heading: string;
  /** What the card asks for once the browser connects. */
  readonly nextStep: string;
  readonly position: number;
  readonly count: number;
}) {
  const { responding, error, respond } = useApprovalAnswer(environmentId, request.requestId);
  const browserLabel = request.connectingBrowserLabel?.trim() || "Chrome";
  return (
    <div
      className="px-4 py-3.5 sm:px-5 sm:py-4"
      data-testid="computer-approval-card"
      data-kind={request.kind}
      data-phase="connecting"
    >
      <div className="space-y-2">
        <CardHeading heading={heading} position={position} count={count} />
        {request.reason ? (
          <p className="text-[13px] break-words text-muted-foreground">Why: {request.reason}</p>
        ) : null}
        <div className="flex items-start gap-2 text-[13px]" role="status">
          <Spinner className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
          <p className="min-w-0">
            <span className="font-medium text-foreground">Click Allow in {browserLabel}.</span>{" "}
            <span className="text-muted-foreground">
              {browserLabel} is asking whether to allow remote debugging. That's Threadlines
              connecting, though the prompt doesn't name it. {nextStep}
            </span>
          </p>
        </div>
        <CardError error={error} />
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <Button
          size="sm"
          variant="destructive-outline"
          disabled={responding}
          onClick={() => void respond("deny")}
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}

/**
 * The agent asks to open an address in a new background tab, which it then
 * controls on that site only. The card shows the site large and whole, since
 * the site is what the user approves (a look-alike host must be easy to spot),
 * and the rest of the address small.
 */
function ChromeOpenTabApprovalCard({
  environmentId,
  request,
  position,
  count,
}: {
  readonly environmentId: EnvironmentId;
  readonly request: ComputerChromeOpenTabApprovalRequest;
  readonly position: number;
  readonly count: number;
}) {
  const { responding, error, respond } = useApprovalAnswer(environmentId, request.requestId);
  const host = originHost(request.origin);
  if (request.phase === "connecting") {
    const browserLabel = request.connectingBrowserLabel?.trim() || request.browserLabel;
    return (
      <ChromeConnectingCard
        environmentId={environmentId}
        request={request}
        heading={`${request.agentLabel} wants to open ${host} in ${browserLabel}`}
        nextStep={
          request.automatic
            ? "Always allow opens the page in a background tab."
            : "You'll confirm the page here next."
        }
        position={position}
        count={count}
      />
    );
  }
  const rest = request.displayUrl.startsWith(request.origin)
    ? request.displayUrl.slice(request.origin.length)
    : "";
  const open = (decision: "allow_once" | "allow_thread") =>
    void respond(decision, { browserId: request.browserId, expectedOrigin: request.origin });
  return (
    <div
      className="px-4 py-3.5 sm:px-5 sm:py-4"
      data-testid="computer-approval-card"
      data-kind="chrome_open_tab"
    >
      <div className="space-y-2">
        <CardHeading
          heading={`${request.agentLabel} wants to open a tab in ${request.browserLabel}`}
          position={position}
          count={count}
        />
        {request.reason ? (
          <p className="text-[13px] break-words text-muted-foreground">Why: {request.reason}</p>
        ) : null}
        <div className="surface-group px-3 py-2" data-testid="computer-open-tab-address">
          <p className="text-sm font-medium break-all text-foreground">{host}</p>
          {rest.length > 0 ? (
            <p className="line-clamp-2 font-mono text-[12px] break-all text-muted-foreground">
              {rest}
            </p>
          ) : null}
        </div>
        <p className="text-[12.5px] text-muted-foreground">
          It opens in the background. The agent sees only this tab, and loses it if the tab leaves{" "}
          {host}.
        </p>
        <CardError error={error} />
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <Button
          size="sm"
          variant="destructive-outline"
          disabled={responding}
          onClick={() => void respond("deny")}
        >
          Deny
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={responding}
          onClick={() => open("allow_once")}
        >
          Open once
        </Button>
        <Button
          size="sm"
          variant="default"
          disabled={responding}
          onClick={() => open("allow_thread")}
        >
          Open for this thread
        </Button>
      </div>
    </div>
  );
}

/** "Chrome" for Google Chrome, as the live rows say it; any other browser by its name. */
function shortBrowserLabel(label: string): string {
  return label === "Google Chrome" ? "Chrome" : label;
}

/**
 * A tab the agent controls went to another site (a sign-in, or stripe.com
 * sending it to docs.stripe.com). Threadlines has already let go of the tab;
 * this card asks whether the agent may follow it there. Like the open-tab
 * card, the new site is shown large and whole so a look-alike is easy to spot.
 */
function ChromeRedirectApprovalCard({
  environmentId,
  request,
  position,
  count,
}: {
  readonly environmentId: EnvironmentId;
  readonly request: ComputerChromeRedirectApprovalRequest;
  readonly position: number;
  readonly count: number;
}) {
  const { responding, error, respond } = useApprovalAnswer(environmentId, request.requestId);
  const fromHost = originHost(request.fromOrigin);
  const toHost = originHost(request.toOrigin);
  const rest = request.toDisplayUrl.startsWith(request.toOrigin)
    ? request.toDisplayUrl.slice(request.toOrigin.length)
    : "";
  return (
    <div
      className="px-4 py-3.5 sm:px-5 sm:py-4"
      data-testid="computer-approval-card"
      data-kind="chrome_redirect"
    >
      <div className="space-y-2">
        <CardHeading
          heading={`${request.agentLabel}'s tab in ${shortBrowserLabel(request.browserLabel)} went to another site`}
          position={position}
          count={count}
        />
        <p className="text-[13px] break-words text-muted-foreground">{fromHost} sent the tab to:</p>
        <div className="surface-group px-3 py-2" data-testid="computer-redirect-destination">
          <p className="text-sm font-medium break-all text-foreground">{toHost}</p>
          {rest.length > 1 ? (
            <p className="line-clamp-2 font-mono text-[12px] break-all text-muted-foreground">
              {rest}
            </p>
          ) : null}
        </div>
        <p className="text-[12.5px] text-muted-foreground">
          {request.agentLabel} can't use the tab until you choose. Follow lets it keep this tab on{" "}
          {toHost} only. Stop leaves the tab open without {request.agentLabel}.
        </p>
        <CardError error={error} />
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <Button
          size="sm"
          variant="destructive-outline"
          disabled={responding}
          onClick={() => void respond("deny")}
        >
          Stop
        </Button>
        <Button
          size="sm"
          variant="default"
          disabled={responding}
          onClick={() =>
            void respond("allow_thread", {
              browserId: request.browserId,
              expectedOrigin: request.toOrigin,
            })
          }
        >
          Follow
        </Button>
      </div>
    </div>
  );
}

/** More tabs than this, and the list gets a filter. */
const TAB_FILTER_FROM = 6;

/** Whether a tab's title or site contains the filter text. */
function tabMatches(tab: EligibleChromeTabSummary, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase();
  if (needle.length === 0) return true;
  return [tab.title, originHost(tab.origin)].some((text) =>
    text.toLocaleLowerCase().includes(needle),
  );
}

/**
 * A pick names the tab and the site it showed. If the tab moves to another
 * site before Share, a refresh drops the pick, so the user confirms the new one.
 */
function tabKey(tab: EligibleChromeTabSummary): string {
  return `${tab.browserId}:${tab.targetId}:${tab.origin}`;
}

/**
 * Keeps the card's tab list current: it asks again when the user comes back
 * to Threadlines (from Chrome, most likely, with a new tab open), and on
 * Refresh. Coming back only asks browsers already connected, so it never
 * brings up the browser's Allow prompt; Refresh may connect again.
 */
function useTabListRefresh(environmentId: EnvironmentId, requestId: string, paused: boolean) {
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clearError = useCallback(() => setError(null), []);
  const inFlightCount = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (paused) return;
    const refreshQuietly = () => {
      if (inFlightCount.current > 0 || document.visibilityState !== "visible") return;
      inFlightCount.current += 1;
      // A quiet refresh that fails (the card is closing, the browser quit) says
      // nothing: the list on screen stays, and Refresh is there to try again.
      // Async, so a computer gone offline (which throws at once) lands in catch too.
      void (async () => refreshComputerApprovalTabs(environmentId, requestId))()
        .catch(() => undefined)
        .finally(() => {
          inFlightCount.current = Math.max(0, inFlightCount.current - 1);
        });
    };
    window.addEventListener("focus", refreshQuietly);
    document.addEventListener("visibilitychange", refreshQuietly);
    return () => {
      window.removeEventListener("focus", refreshQuietly);
      document.removeEventListener("visibilitychange", refreshQuietly);
    };
  }, [environmentId, requestId, paused]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    setError(null);
    inFlightCount.current += 1;
    try {
      await refreshComputerApprovalTabs(environmentId, requestId, { allowReconnect: true });
    } catch (cause) {
      if (mounted.current) setError(computerErrorText(cause));
    } finally {
      inFlightCount.current = Math.max(0, inFlightCount.current - 1);
      if (mounted.current) setRefreshing(false);
    }
  }, [environmentId, requestId]);

  return { refreshing, error, clearError, refresh };
}

function ChromeTabPickerCard({
  environmentId,
  request,
  position,
  count,
}: {
  readonly environmentId: EnvironmentId;
  readonly request: ComputerChromeTabApprovalRequest;
  readonly position: number;
  readonly count: number;
}) {
  const {
    responding,
    error,
    clearError: clearAnswerError,
    respond,
  } = useApprovalAnswer(environmentId, request.requestId);
  // The list doesn't say which tab is in front, so with several the user picks one.
  const [picked, setPicked] = useState<string | null>(
    request.tabs.length === 1 ? tabKey(request.tabs[0]!) : null,
  );
  const [prevTabs, setPrevTabs] = useState(request.tabs);
  // Once a picked tab leaves its origin or closes on refresh, clear the selection so
  // returning to the old origin later still requires an explicit pick.
  if (prevTabs !== request.tabs) {
    setPrevTabs(request.tabs);
    if (picked !== null && !request.tabs.some((candidate) => tabKey(candidate) === picked)) {
      setPicked(null);
    }
  }
  const [query, setQuery] = useState("");
  const tabList = useTabListRefresh(environmentId, request.requestId, responding);
  const listRef = useRef<HTMLDivElement>(null);
  const filterable = request.tabs.length >= TAB_FILTER_FROM;
  const shown = filterable
    ? request.tabs.filter((candidate) => tabMatches(candidate, query))
    : request.tabs;
  // Only a tab the user can see can be shared: a pick the filter hides waits
  // until the filter shows it again.
  const tab = shown.find((candidate) => tabKey(candidate) === picked) ?? null;
  const browserLabels = new Set(request.tabs.map((candidate) => candidate.browserLabel));
  const browserLabel =
    browserLabels.size === 1
      ? request.tabs[0]!.browserLabel
      : request.tabs.length === 0
        ? "Chrome"
        : null;
  // With tabs from several browsers, each browser's tabs sit under its name.
  const groups =
    browserLabel === null
      ? [...browserLabels]
          .map((label) => ({
            label,
            tabs: shown.filter((candidate) => candidate.browserLabel === label),
          }))
          .filter((group) => group.tabs.length > 0)
      : [{ label: null, tabs: shown }];

  const share = (decision: "allow_once" | "allow_thread") => {
    if (tab === null) return;
    tabList.clearError();
    void respond(decision, {
      browserId: tab.browserId,
      targetId: tab.targetId,
      expectedOrigin: tab.origin,
    });
  };

  const focusList = () => {
    const radios = [...(listRef.current?.querySelectorAll<HTMLElement>('[role="radio"]') ?? [])];
    (radios.find((radio) => radio.getAttribute("aria-checked") === "true") ?? radios[0])?.focus();
  };

  return (
    <div
      className="px-4 py-3.5 sm:px-5 sm:py-4"
      data-testid="computer-approval-card"
      data-kind="chrome_tab"
    >
      <div className="space-y-2">
        <CardHeading
          heading={
            browserLabel === null
              ? `${request.agentLabel} wants to use a browser tab`
              : `${request.agentLabel} wants to use a tab in ${browserLabel}`
          }
          position={position}
          count={count}
        />
        {request.reason ? (
          <p className="text-[13px] break-words text-muted-foreground">Why: {request.reason}</p>
        ) : null}
        {request.tabs.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">
            No tab can be shared. Open the page in {browserLabel ?? "your browser"}, then click
            Refresh.
          </p>
        ) : (
          <div
            ref={listRef}
            className="surface-group overflow-hidden"
            data-testid="computer-tab-list"
          >
            {filterable ? (
              <div className="flex items-center gap-2.5 border-b border-(--group-divider) ps-3 pe-3">
                <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <Input
                  unstyled
                  nativeInput
                  type="search"
                  size="sm"
                  value={query}
                  placeholder="Filter tabs"
                  aria-label="Filter tabs"
                  className="min-w-0 flex-1 text-sm [&_input]:px-0 [&_input]:placeholder:text-muted-foreground"
                  onChange={(event) => setQuery(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowDown") {
                      event.preventDefault();
                      focusList();
                    } else if (event.key === "Enter" && shown.length === 1) {
                      event.preventDefault();
                      setPicked(tabKey(shown[0]!));
                    } else if (event.key === "Escape" && query.length > 0) {
                      event.preventDefault();
                      event.stopPropagation();
                      setQuery("");
                    }
                  }}
                />
                <span
                  className="shrink-0 text-xs text-muted-foreground tabular-nums select-none"
                  data-testid="computer-tab-count"
                >
                  {shown.length === request.tabs.length
                    ? `${request.tabs.length} tabs`
                    : `${shown.length} of ${request.tabs.length}`}
                </span>
              </div>
            ) : null}
            {shown.length === 0 ? (
              <div className="flex items-center justify-between gap-2 py-1.5 ps-3 pe-1.5">
                <p className="min-w-0 truncate text-[13px] text-muted-foreground" role="status">
                  No tab matches "{query.trim()}".
                </p>
                <Button size="xs" variant="ghost" onClick={() => setQuery("")}>
                  Clear
                </Button>
              </div>
            ) : (
              <RadioGroup
                aria-label="Tab to share"
                value={tab ? tabKey(tab) : null}
                onValueChange={(value) => setPicked(typeof value === "string" ? value : null)}
                // Seven rows, then it scrolls. The height is whole rows, so none is cut in half at rest.
                className="max-h-[calc(7*--spacing(8)+--spacing(2))] gap-0 overflow-y-auto p-1 sm:max-h-[calc(7*--spacing(7)+--spacing(2))]"
              >
                {groups.map((group) => (
                  <Fragment key={group.label ?? "tabs"}>
                    {group.label === null ? null : (
                      <p className="shrink-0 px-2 pt-1.5 pb-0.5 text-xs text-muted-foreground select-none">
                        {group.label}
                      </p>
                    )}
                    {group.tabs.map((candidate) => (
                      <TabOption
                        key={`${candidate.browserId}:${candidate.targetId}`}
                        tab={candidate}
                      />
                    ))}
                  </Fragment>
                ))}
              </RadioGroup>
            )}
          </div>
        )}
        {tab !== null ? (
          <p className="text-[12.5px] text-muted-foreground">
            The agent sees only this tab, and loses it if the tab leaves {originHost(tab.origin)}.
          </p>
        ) : null}
        <CardError error={error ?? tabList.error} />
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <Button
          size="sm"
          variant="ghost"
          className="me-auto"
          disabled={responding || tabList.refreshing}
          onClick={() => {
            clearAnswerError();
            void tabList.refresh();
          }}
        >
          <RefreshCwIcon className={tabList.refreshing ? "animate-spin" : undefined} aria-hidden />
          Refresh
        </Button>
        <Button
          size="sm"
          variant="destructive-outline"
          disabled={responding}
          onClick={() => {
            tabList.clearError();
            void respond("deny");
          }}
        >
          Deny
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={responding || tab === null}
          onClick={() => share("allow_once")}
        >
          Share once
        </Button>
        <Button
          size="sm"
          variant="default"
          disabled={responding || tab === null}
          onClick={() => share("allow_thread")}
        >
          Share for this thread
        </Button>
      </div>
    </div>
  );
}

/** One tab on one line: a check when picked, the title, and its site on the right. */
function TabOption({ tab }: { readonly tab: EligibleChromeTabSummary }) {
  const host = originHost(tab.origin);
  const title = tab.title.trim() || host;
  return (
    <RadioPrimitive.Root
      value={tabKey(tab)}
      data-testid="computer-tab-option"
      data-target-id={tab.targetId}
      className="grid h-8 w-full shrink-0 cursor-pointer grid-cols-[1rem_minmax(0,1fr)_auto] items-center gap-x-2 rounded-md px-2 text-sm text-foreground outline-none select-none hover:bg-accent/60 focus-visible:inset-ring-2 focus-visible:inset-ring-focus-ring data-checked:bg-accent sm:h-7"
    >
      <RadioPrimitive.Indicator className="col-start-1 flex items-center">
        <CheckIcon className="size-3.5" strokeWidth={2.5} aria-hidden />
      </RadioPrimitive.Indicator>
      <span className="col-start-2 truncate">{title}</span>
      <span className="col-start-3 max-w-40 truncate text-xs text-muted-foreground sm:max-w-56">
        {host}
      </span>
    </RadioPrimitive.Root>
  );
}
