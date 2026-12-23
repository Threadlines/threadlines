/** The glyphs, clocks and notes the CI page's list, run and jobs share. */
import type { CiStatus, EnvironmentId } from "@threadlines/contracts";
import { CircleDashedIcon, type LucideIcon } from "lucide-react";

import { useSharedAgeTick } from "../../hooks/useSharedTimeTick";
import { ciServerTime } from "../../lib/ciReactQuery";
import { cn } from "../../lib/utils";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { CHECK_TONES } from "../pull-requests/pullRequestPresentation";
import { TickingText } from "../ui/TickingText";
import { CI_STATUS_WORDS, ciClock } from "./ci.logic";

const NOT_STARTED = { Icon: CircleDashedIcon, className: "text-muted-foreground" } as const;

const STATUS_TONES: Readonly<
  Record<CiStatus, { readonly Icon: LucideIcon; readonly className: string }>
> = {
  queued: NOT_STARTED,
  waiting: NOT_STARTED,
  running: CHECK_TONES.pending,
  success: CHECK_TONES.success,
  failure: CHECK_TONES.failure,
  "timed-out": CHECK_TONES.failure,
  cancelled: CHECK_TONES.skipped,
  skipped: CHECK_TONES.skipped,
  neutral: CHECK_TONES.skipped,
};

export function CiStatusGlyph({
  status,
  className,
}: {
  readonly status: CiStatus;
  /** Its size; a row's title size by default. */
  readonly className?: string;
}) {
  const tone = STATUS_TONES[status];
  return (
    <span className={cn("flex h-5 shrink-0 items-center", tone.className)}>
      <tone.Icon aria-hidden className={className ?? "size-4"} />
      <span className="sr-only">{CI_STATUS_WORDS[status]}</span>
    </span>
  );
}

/** A clock that runs from `since`, by the time of the computer that read it. */
export function CiElapsed({
  environmentId,
  since,
}: {
  readonly environmentId: EnvironmentId;
  readonly since: string;
}) {
  return (
    <TickingText
      active
      compute={() => ciClock(ciServerTime(environmentId, Date.now()) - Date.parse(since))}
    />
  );
}

/** "5m ago", by the time of the computer that read it. */
export function CiAge({
  environmentId,
  at,
}: {
  readonly environmentId: EnvironmentId;
  readonly at: string;
}) {
  const nowMs = useSharedAgeTick(60_000);
  return <>{formatRelativeTimeLabel(at, ciServerTime(environmentId, nowMs))}</>;
}

export const CI_TIME_CLASS =
  "shrink-0 font-mono text-xs leading-5 tabular-nums whitespace-nowrap text-muted-foreground";

/** The line that folds rows away; its chevron takes the glyph's place. */
export const CI_FOLD_CLASS =
  "-mx-2 flex w-[calc(100%+1rem)] cursor-pointer items-center gap-2.5 rounded-md px-2 py-2.5 text-left text-sm text-muted-foreground transition-colors select-none hover:bg-muted hover:text-foreground focus-ring";

export const CI_CHEVRON_CLASS =
  "size-4 shrink-0 p-px transition-transform motion-reduce:transition-none";
