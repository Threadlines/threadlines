/** The glyphs, clocks and notes the CI page's list, run and jobs share. */
import type { CiRun, CiStatus, EnvironmentId } from "@threadlines/contracts";
import {
  CheckIcon,
  CircleCheckIcon,
  CircleMinusIcon,
  CircleSlashIcon,
  CircleXIcon,
  type LucideIcon,
  MinusIcon,
  XIcon,
} from "lucide-react";

import { useSharedAgeTick } from "../../hooks/useSharedTimeTick";
import { ciServerTime } from "../../lib/ciReactQuery";
import { cn } from "../../lib/utils";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { TickingText } from "../ui/TickingText";
import { CI_STATUS_WORDS, ciClock, isCiFailed } from "./ci.logic";

type Tone = { readonly Icon: LucideIcon; readonly className: string };

/** A run or a job, and the plainer marks for the many steps inside one. */
const FINISHED_TONES: Readonly<
  Record<
    Exclude<CiStatus, "running" | "queued" | "waiting">,
    { readonly run: Tone; readonly step: Tone }
  >
> = {
  success: {
    run: { Icon: CircleCheckIcon, className: "text-success" },
    step: { Icon: CheckIcon, className: "text-success" },
  },
  failure: {
    run: { Icon: CircleXIcon, className: "text-destructive" },
    step: { Icon: XIcon, className: "text-destructive" },
  },
  "timed-out": {
    run: { Icon: CircleXIcon, className: "text-destructive" },
    step: { Icon: XIcon, className: "text-destructive" },
  },
  cancelled: {
    run: { Icon: CircleSlashIcon, className: "text-muted-foreground" },
    step: { Icon: MinusIcon, className: "text-muted-foreground" },
  },
  skipped: {
    run: { Icon: CircleMinusIcon, className: "text-muted-foreground" },
    step: { Icon: MinusIcon, className: "text-muted-foreground" },
  },
  neutral: {
    run: { Icon: CircleCheckIcon, className: "text-muted-foreground" },
    step: { Icon: MinusIcon, className: "text-muted-foreground" },
  },
};

/** A lit dot while something runs; the same dot unlit, as a ring, until it starts. */
function CiLiveDot({ status }: { readonly status: "running" | "queued" | "waiting" }) {
  if (status !== "running") {
    return (
      <span
        aria-hidden
        className={cn(
          "size-2 rounded-full border-[1.5px]",
          status === "waiting" ? "border-warning" : "border-muted-foreground/60",
        )}
      />
    );
  }
  return (
    <>
      <span
        aria-hidden
        className="absolute size-5 animate-status-glow rounded-full bg-[radial-gradient(circle,color-mix(in_srgb,var(--warning)_70%,transparent)_20%,transparent_70%)] motion-reduce:animate-none"
      />
      <span aria-hidden className="relative size-2 rounded-full bg-warning" />
    </>
  );
}

export function CiStatusGlyph({
  status,
  size = "run",
}: {
  readonly status: CiStatus;
  readonly size?: "run" | "step";
}) {
  const box = size === "run" ? "size-4" : "size-3.5";
  if (status === "running" || status === "queued" || status === "waiting") {
    return (
      <span className="flex h-5 shrink-0 items-center">
        <span className={cn("relative flex items-center justify-center", box)}>
          <CiLiveDot status={status} />
        </span>
        <span className="sr-only">{CI_STATUS_WORDS[status]}</span>
      </span>
    );
  }
  const { Icon, className } = FINISHED_TONES[status][size];
  return (
    <span className={cn("flex h-5 shrink-0 items-center", className)}>
      <Icon aria-hidden className={box} />
      <span className="sr-only">{CI_STATUS_WORDS[status]}</span>
    </span>
  );
}

const FILL_CLASS: Readonly<Record<CiStatus, string>> = {
  running: "bg-warning",
  queued: "bg-muted-foreground/25",
  waiting: "bg-muted-foreground/25",
  success: "bg-success",
  failure: "bg-destructive",
  "timed-out": "bg-destructive",
  cancelled: "bg-muted-foreground/45",
  skipped: "bg-muted-foreground/25",
  neutral: "bg-muted-foreground/45",
};

/** Still, also while running: the glowing dot beside them is what moves. */
export const ciFillClass = (status: CiStatus) => FILL_CLASS[status];

/** Above this many jobs a gap between each two would eat the bar. */
const SEGMENTS_MAX = 40;

/** One piece per job, in the order things finish: passed, failed, running, still to come. */
export function CiJobBar({ statuses }: { readonly statuses: readonly CiStatus[] }) {
  const place = (status: CiStatus) => {
    if (status === "running") return 2;
    if (status === "queued" || status === "waiting") return 3;
    return isCiFailed(status) ? 1 : 0;
  };
  const sorted = statuses.toSorted((left, right) => place(left) - place(right));
  return (
    <span
      aria-hidden
      className={cn(
        "flex h-1.5 w-full overflow-hidden rounded-full",
        sorted.length > SEGMENTS_MAX ? "" : "gap-0.5",
      )}
      data-testid="ci-job-bar"
    >
      {(sorted.length === 0 ? (["queued"] as const) : sorted).map((status, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- a piece is only its place
        <span key={index} className={cn("min-w-0 flex-1", ciFillClass(status))} />
      ))}
    </span>
  );
}

/** What the list knows about a live run's jobs, as the bar takes them. */
export function ciJobStatuses({
  progress,
  failure,
}: Pick<CiRun, "progress" | "failure">): readonly CiStatus[] {
  if (!progress) return [];
  const { done, total } = progress;
  // An older server counts neither. It names a failed job, though, and
  // something runs, or the run would be over.
  const failed = Math.min(progress.failed ?? (failure ? 1 : 0), done);
  const running = Math.min(progress.running ?? 1, Math.max(0, total - done));
  return [
    ...Array<CiStatus>(done - failed).fill("success"),
    ...Array<CiStatus>(failed).fill("failure"),
    ...Array<CiStatus>(running).fill("running"),
    ...Array<CiStatus>(Math.max(0, total - done - running)).fill("queued"),
  ];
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
