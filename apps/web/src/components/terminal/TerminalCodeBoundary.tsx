import { ChevronDown, RefreshCwIcon } from "lucide-react";
import { Component, type ReactNode, Suspense, useEffect, useState } from "react";

import { cn } from "../../lib/utils";
import { isStaleBuildError } from "../../staleBuild";
import { Button } from "../ui/button";
import { clampDrawerHeight, MAX_DRAWER_HEIGHT_RATIO, MIN_DRAWER_HEIGHT } from "./drawerHeight";
import { TerminalHeaderIconButton } from "./TerminalHeaderIconButton";

/** A download quicker than this shows only the empty frame, not a line that flashes by. */
const LOADING_LINE_DELAY_MS = 300;

interface TerminalFrameProps {
  readonly layout: "drawer" | "page";
  readonly height: number;
  readonly hideLabel: string;
  /** Absent on the Terminals page, which has nothing to hide into. */
  readonly onHide: (() => void) | undefined;
}

/**
 * Holds a terminal while its code downloads, which happens the first time one
 * is shown. Its space opens at once, and a download that fails is said there:
 * without this it reached the root error screen, which took the whole app
 * down, and again after every reload, since the terminal was still open.
 *
 * Any other error is passed on.
 */
export function TerminalCodeBoundary({
  children,
  ...frame
}: TerminalFrameProps & { readonly children: ReactNode }) {
  return (
    <FailedDownloadBoundary fallback={<TerminalNotLoaded {...frame} />}>
      <Suspense fallback={<TerminalLoading {...frame} />}>{children}</Suspense>
    </FailedDownloadBoundary>
  );
}

class FailedDownloadBoundary extends Component<
  { readonly children: ReactNode; readonly fallback: ReactNode },
  { readonly caught: { readonly error: unknown } | null }
> {
  override state: { readonly caught: { readonly error: unknown } | null } = { caught: null };

  static getDerivedStateFromError(error: unknown) {
    return { caught: { error } };
  }

  override render() {
    const { caught } = this.state;
    if (caught === null) return this.props.children;
    if (!isStaleBuildError(caught.error)) throw caught.error;
    return this.props.fallback;
  }
}

function TerminalLoading(frame: TerminalFrameProps) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), LOADING_LINE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <TerminalFrame {...frame}>
      <p role="status">{slow ? "Loading the terminal…" : null}</p>
    </TerminalFrame>
  );
}

function TerminalNotLoaded(frame: TerminalFrameProps) {
  return (
    <TerminalFrame {...frame}>
      <p role="alert">The terminal didn't load. Reloading usually fixes this.</p>
      {/* Browsers remember a module that failed until the page is loaded again.
          The page never reloads by itself here, as the root error screen does:
          the rest of the app still works, and may hold unsaved work. */}
      <Button size="xs" variant="outline" onClick={() => window.location.reload()}>
        <RefreshCwIcon />
        Reload
      </Button>
    </TerminalFrame>
  );
}

/** The drawer's own frame and header strip, around a line of text. */
function TerminalFrame({
  layout,
  height,
  hideLabel,
  onHide,
  children,
}: TerminalFrameProps & { readonly children: ReactNode }) {
  const isPage = layout === "page";
  return (
    <aside
      className={cn(
        "thread-terminal-drawer relative flex min-w-0 flex-col overflow-hidden bg-background",
        isPage ? "min-h-0 flex-1" : "shrink-0 border-t border-border",
      )}
      data-terminal-layout={layout}
      style={
        isPage
          ? undefined
          : {
              height: `${clampDrawerHeight(height)}px`,
              minHeight: `${MIN_DRAWER_HEIGHT}px`,
              // The real drawer fits itself again when the window changes (a phone turned).
              maxHeight: `${MAX_DRAWER_HEIGHT_RATIO * 100}dvh`,
            }
      }
    >
      <div className="flex h-8 shrink-0 items-center justify-end window-gutters bg-rail pt-1 pb-1 [--side-gutter:--spacing(1.5)]">
        {onHide && !isPage ? (
          <TerminalHeaderIconButton label={hideLabel} onClick={onHide}>
            <ChevronDown className="size-3.5" aria-hidden="true" />
          </TerminalHeaderIconButton>
        ) : null}
      </div>
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-4 text-center text-xs text-muted-foreground">
        {children}
      </div>
    </aside>
  );
}
