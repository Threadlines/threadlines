import type { CSSProperties } from "react";
import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

function clampPacePercent(elapsedPercent: number): number {
  return Math.max(0, Math.min(100, elapsedPercent));
}

/**
 * Cuts a 3.5px transparent slot in the bar's track and fill centered on the
 * pace mark (1.5px hairline + 1px gap on each side). Because the slot is real
 * transparency rather than a painted background box, it matches hovered rows,
 * Settings groups, and glass themes automatically.
 */
export function usagePaceCutoutStyle(
  elapsedPercent: number | undefined,
): CSSProperties | undefined {
  if (elapsedPercent === undefined) return undefined;
  const left = clampPacePercent(elapsedPercent);
  const mask = `linear-gradient(to right, #000 0%, #000 calc(${left}% - 1.75px), transparent calc(${left}% - 1.75px), transparent calc(${left}% + 1.75px), #000 calc(${left}% + 1.75px), #000 100%)`;
  return { maskImage: mask, WebkitMaskImage: mask };
}

/**
 * The pace mark on a usage bar: a tight 1.5px hairline extending 1px past the
 * bar's top and bottom edges. Pair with `usagePaceCutoutStyle` on the bar's
 * track/fill wrapper so the 1px side cutout keeps the mark legible over any
 * fill (including neutral bars like Codex). Put this inside the outer bar
 * container, which needs `relative` and must not clip it.
 *
 * Hovering the mark says how much of the window has passed (`detail`, from the
 * shared usage presentation). The hover area is wider and taller than the tick
 * so it can be found; keyboard and screen reader users get the same words from
 * the bar's accessible name (`usagePaceLabel`).
 */
export function UsagePaceMark(props: {
  elapsedPercent: number;
  usedPercent: number;
  detail: string;
  className?: string;
}) {
  const left = clampPacePercent(props.elapsedPercent);
  const overFill = props.usedPercent >= left - 1.5;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            data-usage-pace-mark=""
            className="group/pace-mark -translate-x-1/2 absolute inset-y-0 w-3 before:absolute before:-inset-y-1.5 before:inset-x-0 before:content-['']"
            style={{ left: `${left}%` }}
          />
        }
      >
        <span
          aria-hidden="true"
          className={cn(
            "-inset-y-px -translate-x-1/2 absolute left-1/2 block w-[1.5px] rounded-[1px] transition-colors",
            overFill ? "bg-foreground" : "bg-foreground/55 group-hover/pace-mark:bg-foreground",
            props.className,
          )}
        />
      </TooltipTrigger>
      <TooltipPopup
        side="top"
        sideOffset={10}
        className="pointer-events-none"
        positionerClassName="pointer-events-none"
      >
        <p className="font-medium">{props.detail}</p>
        <p className="text-muted-foreground">Usage left of this line lasts until the reset</p>
      </TooltipPopup>
    </Tooltip>
  );
}

/** ", 44% of the week has passed", for a usage bar's accessible name. */
export function usagePaceLabel(detail: string | undefined): string {
  return detail === undefined ? "" : `, ${detail}`;
}
