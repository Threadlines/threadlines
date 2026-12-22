import { ExternalLinkIcon } from "lucide-react";

import { openExternalUrl } from "../../lib/externalLinks";
import { cn } from "../../lib/utils";
import { CopyIconButton } from "../CopyButton";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { Spinner } from "../ui/spinner";

/**
 * A browser sign-in waiting on its one-time code, shown large enough to read
 * at a glance. The sign-in opens the page by itself once the code is here, so
 * copying leads; the open button is for a page that was closed or blocked.
 * The panel keeps one height while the code is on its way.
 */
export function DeviceCodePanel({
  site,
  code,
  verificationUrl,
  onCancel,
  className,
}: {
  /** Who the code is for, as the open button names it: "GitHub". */
  readonly site: string;
  readonly code: string | null;
  /** The page that takes the code; null when it isn't one we trust to open. */
  readonly verificationUrl: string | null;
  readonly onCancel: () => void;
  readonly className?: string | undefined;
}) {
  return (
    <div
      className={cn(
        "@container w-full min-w-0 rounded-lg bg-muted/50 px-3.5 py-3 text-left",
        className,
      )}
      data-testid="device-code-panel"
    >
      <div role="status">
        <p className="text-[12.5px] text-muted-foreground">
          {code === null ? (
            `Getting a code from ${site}…`
          ) : verificationUrl === null ? (
            `Enter this code on the ${site} sign-in page`
          ) : (
            <>
              Enter this code at{" "}
              <span className="break-words text-foreground">
                {verificationUrl.replace(/^https:\/\//u, "")}
              </span>
            </>
          )}
        </p>
        <div className="mt-1 flex h-10 items-center">
          {code === null ? (
            <Skeleton className="h-7 w-44" />
          ) : (
            <code className="select-all whitespace-nowrap font-mono text-[28px] font-medium leading-10 tracking-[0.06em] text-foreground">
              {code}
            </code>
          )}
        </div>
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <CopyIconButton
          type="button"
          size="sm"
          value={code ?? ""}
          what="code"
          iconClassName="size-3.5 text-current"
          disabled={code === null}
        >
          Copy code
        </CopyIconButton>
        {code === null || verificationUrl !== null ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={code === null}
            onClick={() => {
              if (verificationUrl !== null) openExternalUrl(verificationUrl);
            }}
          >
            <ExternalLinkIcon aria-hidden />
            Open {site}
          </Button>
        ) : null}
        {/* Wraps as one line under the buttons where the panel is narrow. */}
        <div className="flex min-w-0 grow items-center gap-2 @md:justify-end">
          {code === null ? null : (
            <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
              <Spinner
                className="size-3 shrink-0"
                role={undefined}
                aria-label={undefined}
                aria-hidden
              />
              <span className="truncate">Waiting for sign-in…</span>
            </span>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="ms-auto @md:ms-0"
            onClick={onCancel}
          >
            Cancel
          </Button>
        </div>
      </div>
    </div>
  );
}
