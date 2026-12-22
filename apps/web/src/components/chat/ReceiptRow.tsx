import { CheckIcon, ChevronRightIcon, XIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { cn } from "~/lib/utils";
import type { ReceiptTone } from "./receiptCard.logic";

export const TONE_CLASS: Record<ReceiptTone, string> = {
  success: "text-success-foreground",
  warning: "text-warning-foreground",
  error: "text-destructive-foreground",
  muted: "text-muted-foreground",
};

/** On a narrow card the command moves under the name. */
export const ROW_CLASS =
  "grid w-full grid-cols-[14px_minmax(0,1fr)_auto_14px] items-center gap-x-2 px-3 py-2 text-left @lg:py-1.5";
export const ROW_BUTTON_CLASS =
  "cursor-pointer transition-colors select-none hover:bg-muted/40 focus-ring";

export function PassedGlyph() {
  return <CheckIcon aria-hidden="true" className="size-3.5 text-success-foreground" />;
}

export function FailedGlyph() {
  return <XIcon aria-hidden="true" className="size-3.5 text-destructive-foreground" />;
}

export function RowChevron({ open }: { readonly open: boolean }) {
  return (
    <ChevronRightIcon
      aria-hidden="true"
      className={cn(
        "size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
        open && "rotate-90",
      )}
    />
  );
}

/** One check on a card: its name, its command and how it went. Opens to its
 *  output when it has a `detail`. */
export function ReceiptRow({
  glyph,
  name,
  command,
  result,
  tone,
  time,
  faded = false,
  startsOpen = false,
  detail,
  ...data
}: {
  readonly glyph: ReactNode;
  readonly name: string;
  readonly command: string | null;
  readonly result: string;
  readonly tone: ReceiptTone;
  readonly time?: ReactNode;
  readonly faded?: boolean;
  readonly startsOpen?: boolean;
  readonly detail: ReactNode;
  readonly [attribute: `data-${string}`]: string;
}) {
  const detailId = useId();
  const [toggled, setToggled] = useState<boolean | null>(null);
  const canOpen = detail !== null;
  const open = canOpen && (toggled ?? startsOpen);
  const row = (
    <>
      {glyph}
      <span className={cn("min-w-0 @lg:flex @lg:items-baseline @lg:gap-2", faded && "opacity-70")}>
        <span className="block truncate text-foreground @lg:shrink-0">{name}</span>
        {command === null ? null : (
          <span className="block truncate font-mono text-[11px] text-muted-foreground">
            {command}
          </span>
        )}
      </span>
      <span className={cn("flex items-baseline gap-2 whitespace-nowrap", faded && "opacity-70")}>
        <span className={TONE_CLASS[tone]}>{result}</span>
        {time === undefined ? null : (
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums min-w-10 text-right">
            {time}
          </span>
        )}
      </span>
      {canOpen ? <RowChevron open={open} /> : null}
    </>
  );
  return (
    <div
      {...data}
      className="relative not-first:before:pointer-events-none not-first:before:absolute not-first:before:top-0 not-first:before:right-0 not-first:before:left-8.5 not-first:before:h-px not-first:before:bg-group-divider"
    >
      {canOpen ? (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={detailId}
          data-scroll-anchor-ignore
          onClick={() => setToggled(!open)}
          className={cn(ROW_CLASS, ROW_BUTTON_CLASS)}
        >
          {row}
        </button>
      ) : (
        <div className={ROW_CLASS}>{row}</div>
      )}
      {open ? (
        <div id={detailId} className="px-3 pt-0.5 pb-3 @lg:pl-8.5">
          {detail}
        </div>
      ) : null}
    </div>
  );
}

/** What a check printed, and a line about it. */
export function RowOutput({
  output,
  text,
}: {
  readonly output: string;
  readonly text: string | null;
}) {
  const line = output.length > 0 ? text : `No output. ${text ?? ""}`.trim();
  return (
    <>
      {output.length > 0 ? (
        <pre
          data-verification-output="true"
          className="mb-1.5 max-h-56 overflow-auto rounded-md bg-muted/50 px-2.5 py-2 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap text-foreground"
        >
          {output}
        </pre>
      ) : null}
      {line ? <p className="text-xs text-pretty text-muted-foreground">{line}</p> : null}
    </>
  );
}
