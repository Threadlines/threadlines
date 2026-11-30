import type { ReactNode } from "react";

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
  ...props
}: { readonly facts: ReadonlyArray<Fact> } & Record<`data-${string}`, string>) {
  if (facts.length === 0) {
    return null;
  }
  return (
    <dl className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1.5 surface-group px-2.5 py-2" {...props}>
      {facts.map((fact) => (
        <div key={fact.label} className="min-w-0">
          <dt className="text-[11.5px] leading-[15px] text-muted-foreground">{fact.label}</dt>
          <dd className="font-mono text-[12px] leading-[18px] text-foreground tabular-nums">
            {fact.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}
