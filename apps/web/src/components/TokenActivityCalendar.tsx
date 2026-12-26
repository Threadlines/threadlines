import { cn } from "../lib/utils";
import {
  ACTIVITY_MODE_LABELS,
  type TokenActivityCell,
  type TokenActivityMode,
  type TokenActivityWeek,
} from "./tokenActivity.logic";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

const TOKEN_ACTIVITY_LEGEND_LEVELS = [0, 20, 40, 65, 90] as const;

function tokenActivityColorClass(intensityPercent: number, reported = true): string {
  if (!reported) return "bg-muted/25";
  if (intensityPercent <= 0) return "bg-muted/70";
  if (intensityPercent < 15) return "bg-primary-graph/30";
  if (intensityPercent < 30) return "bg-primary-graph/45";
  if (intensityPercent < 45) return "bg-primary-graph/60";
  if (intensityPercent < 65) return "bg-primary-graph/75";
  if (intensityPercent < 85) return "bg-primary-graph/90";
  return "bg-primary-graph";
}

function TokenActivitySquare(props: { readonly cell: TokenActivityCell }) {
  return (
    <Tooltip>
      <TooltipTrigger
        delay={0}
        closeDelay={0}
        render={
          <span
            role="img"
            aria-label={props.cell.tooltip}
            className={cn(
              "block aspect-square w-full min-w-0 cursor-default rounded-[var(--app-radius-tiny)] transition-[filter] duration-150 ease-out",
              "hover:brightness-125",
              tokenActivityColorClass(props.cell.intensityPercent, props.cell.value !== null),
            )}
          />
        }
      />
      <TooltipPopup
        side="top"
        className="pointer-events-none"
        positionerClassName="pointer-events-none"
      >
        {props.cell.tooltip}
      </TooltipPopup>
    </Tooltip>
  );
}

function TokenActivityWeekColumn(props: {
  readonly week: TokenActivityWeek;
  readonly mode: TokenActivityMode;
}) {
  if (props.mode === "daily") {
    return (
      <div className="grid min-w-0 grid-rows-7 gap-0.5">
        {props.week.cells.map((cell) => (
          <TokenActivitySquare key={cell.dateKey} cell={cell} />
        ))}
      </div>
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger
        delay={0}
        closeDelay={0}
        render={
          <div
            role="img"
            aria-label={props.week.tooltip}
            className="group grid min-w-0 cursor-default grid-rows-7 gap-0.5"
          >
            {props.week.cells.map((cell) => (
              <span
                key={cell.dateKey}
                aria-hidden="true"
                className={cn(
                  "block aspect-square w-full min-w-0 rounded-[var(--app-radius-tiny)] transition-[filter] duration-150 ease-out",
                  "group-hover:brightness-125",
                  tokenActivityColorClass(cell.intensityPercent, cell.value !== null),
                )}
              />
            ))}
          </div>
        }
      />
      <TooltipPopup
        side="top"
        className="pointer-events-none"
        positionerClassName="pointer-events-none"
      >
        {props.week.tooltip}
      </TooltipPopup>
    </Tooltip>
  );
}

/** A year or less of token use as a calendar: a column per week, a square per day. */
export function TokenActivityCalendar(props: {
  readonly weeks: ReadonlyArray<TokenActivityWeek>;
  readonly mode: TokenActivityMode;
  readonly usageLabel: string;
  readonly className?: string | undefined;
}) {
  return (
    <div className={cn("min-w-0 pb-1", props.className)}>
      <div
        className="grid min-w-0 gap-0.5 overflow-visible"
        style={{
          gridTemplateColumns: `repeat(${props.weeks.length}, minmax(0, 1fr))`,
        }}
        aria-label={`${props.usageLabel} ${ACTIVITY_MODE_LABELS[props.mode].toLowerCase()} token activity`}
      >
        {props.weeks.map((week) => (
          <TokenActivityWeekColumn key={week.weekKey} week={week} mode={props.mode} />
        ))}
      </div>
      <div
        className="mt-2 grid min-w-0 gap-0.5"
        style={{
          gridTemplateColumns: `repeat(${props.weeks.length}, minmax(0, 1fr))`,
        }}
        aria-hidden
      >
        {props.weeks.map((week) => (
          <span
            key={week.weekKey}
            className="h-3 overflow-visible text-[10px] leading-none text-muted-foreground"
          >
            {week.monthLabel}
          </span>
        ))}
      </div>
      <div
        className="mt-1.5 flex items-center justify-end gap-1 text-[10px] leading-none text-muted-foreground"
        aria-label="Token activity intensity from less to more"
      >
        <span>Less</span>
        <span className="flex items-center gap-0.5" aria-hidden>
          {TOKEN_ACTIVITY_LEGEND_LEVELS.map((level) => (
            <span
              key={level}
              className={cn(
                "size-2.5 rounded-[var(--app-radius-tiny)]",
                tokenActivityColorClass(level),
              )}
            />
          ))}
        </span>
        <span>More</span>
      </div>
    </div>
  );
}
