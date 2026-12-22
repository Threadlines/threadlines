import type { ProjectCheckSuggestion } from "@threadlines/contracts";
import { ListChecksIcon } from "lucide-react";

import type { ChecksToStartWith } from "../ProjectChecksDialog";
import { Button } from "../ui/button";

/** Turns on the checks an agent suggests, in a thread that was asked for some. */
export interface TurnOnChecksActions {
  /** The commands that are checks already. */
  readonly saved: ReadonlyArray<string>;
  /** Where the project's checks run. */
  readonly root: string | undefined;
  readonly branch: ChecksToStartWith["branch"];
  readonly onTurnOn: (checks: ReadonlyArray<ProjectCheckSuggestion>) => void;
}

/** The commands an answer ends on, with the button that makes them checks. */
export function ChecksToTurnOnCard({
  checks,
  actions,
}: {
  readonly checks: ReadonlyArray<ProjectCheckSuggestion>;
  readonly actions: TurnOnChecksActions;
}) {
  const one = checks.length === 1;
  return (
    <section
      aria-label="Checks to turn on"
      className="mt-2 grid grid-cols-[14px_minmax(0,1fr)_auto] items-start gap-x-2 surface-group px-3 py-2.5 text-xs"
      data-checks-to-turn-on="true"
    >
      <ListChecksIcon aria-hidden="true" className="mt-0.5 size-3.5 text-muted-foreground" />
      <div className="min-w-0 space-y-1">
        <p className="text-foreground">
          {one ? "Run this after every turn with edits?" : "Run these after every turn with edits?"}
        </p>
        {checks.map(({ command }) => (
          <p key={command} className="font-mono text-[11px] break-words text-foreground">
            {command}
          </p>
        ))}
        {actions.branch === null ? null : (
          <p className="text-pretty text-muted-foreground">
            {actions.branch === "merged"
              ? `This branch is merged. If the ${one ? "check needs" : "checks need"} its changes, run git pull in the project folder first.`
              : `If the ${one ? "check needs" : "checks need"} this branch's changes, merge the branch and run git pull in the project folder first.`}
          </p>
        )}
      </div>
      <Button
        type="button"
        size="xs"
        variant="outline"
        data-scroll-anchor-ignore
        onClick={() => actions.onTurnOn(checks)}
      >
        {one ? "Turn on" : `Turn on ${checks.length} checks`}
      </Button>
    </section>
  );
}
