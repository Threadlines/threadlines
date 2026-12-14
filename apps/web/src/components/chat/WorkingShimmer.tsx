import type { ComponentPropsWithoutRef } from "react";

import { cn } from "~/lib/utils";

export interface WorkingShimmerProps extends Omit<ComponentPropsWithoutRef<"span">, "children"> {
  readonly text: string;
}

/**
 * Compositor-accelerated status word shimmer.
 *
 * The base span paints the word once in `--shimmer-base`, while the inner
 * feathered mask and counter-translated glint run strictly on `transform` so
 * Blink never ticks main-thread `UpdateLayoutTree` / `Paint` per VSync.
 * Rendering the glint copy via `::before { content: attr(data-shimmer) }` keeps
 * `textContent` and copy/screen-reader output identical to a single text node
 * while keeping both animated nodes real elements so `steppedLoops` locks them
 * onto the same frame grid.
 */
export function WorkingShimmer({ text, className, ...props }: WorkingShimmerProps) {
  return (
    <span className={cn("working-shimmer", className)} {...props}>
      {text}
      <span className="working-shimmer-mask" aria-hidden="true">
        <span className="working-shimmer-glint" data-shimmer={text} />
      </span>
    </span>
  );
}
