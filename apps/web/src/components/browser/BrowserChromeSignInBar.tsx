import type { ReactNode } from "react";

import { REMOTE_DEBUGGING_PAGE } from "../../lib/chromeRemoteDebugging";
import { cn, isMacPlatform } from "../../lib/utils";
import { copyWithNotice } from "../ui/copyWithNotice";
import type { ChromeSignInStep } from "./browserChromeSignInStore";

interface BrowserChromeSignInBarProps {
  readonly step: ChromeSignInStep;
  readonly onStart: () => void;
  readonly onCopy: (confirmedSite?: string) => void;
  readonly onClose: () => void;
}

/** One line under the toolbar that walks the user through signing in with Chrome. */
export function BrowserChromeSignInBar(props: BrowserChromeSignInBarProps) {
  const { message, actions, closeLabel } = contentOf(props);
  return (
    <div
      data-testid="browser-chrome-sign-in-bar"
      data-step={props.step.step}
      className="flex min-h-8 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-card px-2.5 py-1 text-[11px] text-muted-foreground"
    >
      {/* Wraps rather than cuts off: it is the instruction. */}
      <span role="status" className="min-w-40 flex-1 break-words">
        {message}
      </span>
      <span className="ms-auto flex shrink-0 items-center gap-3">
        {actions}
        <BarAction quiet testId="browser-chrome-sign-in-close" onClick={props.onClose}>
          {closeLabel}
        </BarAction>
      </span>
    </div>
  );
}

function contentOf({ step, onStart, onCopy }: BrowserChromeSignInBarProps): {
  readonly message: ReactNode;
  readonly actions?: ReactNode;
  readonly closeLabel: string;
} {
  const tryAgain = (
    <BarAction testId="browser-chrome-sign-in-start" onClick={onStart}>
      Try again
    </BarAction>
  );
  switch (step.step) {
    case "offered":
      return {
        message: (
          <>
            Passkey not working? Sign in to <Name>{step.site}</Name> with Chrome instead.
          </>
        ),
        actions: (
          <BarAction testId="browser-chrome-sign-in-start" onClick={onStart}>
            Sign in with Chrome
          </BarAction>
        ),
        closeLabel: "Dismiss",
      };
    case "connecting":
      return {
        message: "Connecting to your browser. If it asks to allow remote debugging, click Allow.",
        closeLabel: "Cancel",
      };
    case "waiting": {
      if (step.copying === true)
        return { message: <Copying site={step.site} />, closeLabel: "Cancel" };
      const site = <Name>{step.site}</Name>;
      return {
        message:
          step.missed === "nothing-to-copy" ? (
            <>
              No {site} sign-in in {step.browserLabel} yet. Sign in there, then copy it here.
            </>
          ) : step.missed === "unsupported-page" ? (
            <>
              Threadlines can't copy from that page. Go back to {site} in {step.browserLabel}.
            </>
          ) : (
            <>
              Sign in to {site} in {step.browserLabel}, then click Copy sign-in.
            </>
          ),
        actions: (
          <BarAction testId="browser-chrome-sign-in-copy" onClick={() => onCopy()}>
            Copy sign-in
          </BarAction>
        ),
        closeLabel: "Cancel",
      };
    }
    case "other-site":
      if (step.copying === true)
        return { message: <Copying site={step.site} />, closeLabel: "Cancel" };
      return {
        message: (
          <>
            {step.browserLabel} is on <Name>{step.site}</Name> now, not {step.expectedSite}. Copy
            that sign-in instead?
          </>
        ),
        actions: (
          <>
            <BarAction testId="browser-chrome-sign-in-copy" onClick={() => onCopy(step.site)}>
              Copy {step.site}
            </BarAction>
            <BarAction quiet testId="browser-chrome-sign-in-check" onClick={() => onCopy()}>
              Check again
            </BarAction>
          </>
        ),
        closeLabel: "Cancel",
      };
    case "setup": {
      // Only macOS has a switch for this.
      const isMac = isMacPlatform(navigator.platform);
      const openPrivacySettings = isMac
        ? window.desktopBridge?.openComputerPrivacySettings
        : undefined;
      const page = REMOTE_DEBUGGING_PAGE[step.browserId];
      return step.problem === "debugging-off"
        ? {
            message: (
              <>
                Open <Name>{page}</Name> in {step.browserLabel}, then turn on remote debugging.
              </>
            ),
            actions: (
              <>
                <BarAction
                  testId="browser-chrome-sign-in-copy-address"
                  onClick={() => void copyWithNotice(page, "address")}
                >
                  Copy address
                </BarAction>
                {tryAgain}
              </>
            ),
            closeLabel: "Dismiss",
          }
        : {
            message: isMac
              ? `Threadlines can't read ${step.browserLabel}'s folder. Allow it under Files & Folders.`
              : `Threadlines can't read ${step.browserLabel}'s folder. Check the folder permissions.`,
            actions: (
              <>
                {openPrivacySettings === undefined ? null : (
                  <BarAction onClick={() => void openPrivacySettings("files_and_folders")}>
                    Open System Settings
                  </BarAction>
                )}
                {tryAgain}
              </>
            ),
            closeLabel: "Dismiss",
          };
    }
    case "stopped":
      return {
        message: stoppedMessage(step),
        actions: step.problem === "unsupported" ? null : tryAgain,
        closeLabel: "Dismiss",
      };
  }
}

function stoppedMessage(step: Extract<ChromeSignInStep, { readonly step: "stopped" }>): string {
  switch (step.problem) {
    case "not-running":
      return `Open ${step.browserLabel}, then try again.`;
    case "not-allowed":
      return `Threadlines didn't get permission from ${step.browserLabel}. Click Allow when it asks.`;
    case "no-browser":
      return "Signing in this way needs Chrome, Brave or Edge on this computer.";
    case "unsupported":
      return "Sign in with Chrome doesn't work on this page.";
    case "ended":
      return "The connection to your browser closed or timed out.";
    case "failed":
      return "Sign in with Chrome didn't finish.";
  }
}

function Copying({ site }: { readonly site: string }) {
  return (
    <>
      Copying <Name>{site}</Name> sign-in…
    </>
  );
}

function Name({ children }: { readonly children: ReactNode }) {
  return <span className="font-mono text-foreground">{children}</span>;
}

function BarAction({
  quiet = false,
  testId,
  onClick,
  children,
}: {
  readonly quiet?: boolean;
  readonly testId?: string;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      {...(testId === undefined ? {} : { "data-testid": testId })}
      className={cn(
        "shrink-0",
        quiet
          ? "text-muted-foreground hover:text-foreground"
          : "font-medium text-primary-readable hover:underline",
      )}
      onClick={onClick}
    >
      {children}
    </button>
  );
}
