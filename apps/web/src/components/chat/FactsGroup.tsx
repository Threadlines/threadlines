import type { ReactNode } from "react";

import { cn } from "~/lib/utils";

export interface Fact {
  readonly label: string;
  readonly value: ReactNode;
}

/**
 * A label over a value, side by side in one quiet group: the stats under an
 * agent's or a workflow run's name in the Agents tab. Renders nothing when
 * there is nothing to report.
 */
export function FactsGroup({
  facts,
  footer,
  className,
  ...props
}: {
  readonly facts: ReadonlyArray<Fact>;
  readonly footer?: ReactNode;
  readonly className?: string;
} & Record<`data-${string}`, string>) {
  if (facts.length === 0 && !footer) {
    return null;
  }
  return (
    <div className={cn("mt-2.5 overflow-hidden surface-group", className)} {...props}>
      {facts.length > 0 ? (
        <dl className="grid grid-cols-[repeat(auto-fit,minmax(56px,1fr))] gap-x-3 gap-y-1.5 px-2.5 py-2">
          {facts.map((fact) => (
            <div key={fact.label} className="min-w-0">
              <dt className="text-[11px] leading-[14px] text-muted-foreground">{fact.label}</dt>
              <dd className="truncate font-mono text-[12px] leading-[17px] font-medium text-foreground tabular-nums">
                {fact.value}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {footer ? (
        <div className={cn("px-2.5 py-2", facts.length > 0 && "border-t border-(--group-divider)")}>
          {footer}
        </div>
      ) : null}
    </div>
  );
}
