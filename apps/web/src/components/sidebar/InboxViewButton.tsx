import type { EnvironmentId } from "@threadlines/contracts";
import { SlidersHorizontalIcon } from "lucide-react";
import type { ComponentProps, ReactElement } from "react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/** One computer the inbox can be narrowed to. */
export interface EnvironmentScopeOption {
  environmentId: EnvironmentId;
  label: string;
  isPrimary: boolean;
}

/** The computer the list is narrowed to, or null. One computer is not a choice. */
export function findScopedEnvironment(
  environmentOptions: readonly EnvironmentScopeOption[],
  scopedEnvironmentId: string | null,
): EnvironmentScopeOption | null {
  return environmentOptions.length > 1 && scopedEnvironmentId !== null
    ? (environmentOptions.find((option) => option.environmentId === scopedEnvironmentId) ?? null)
    : null;
}

/**
 * What the button says while it hides part of the list, or null while it shows
 * everything. Grouping is not a filter: it hides nothing, and the list's own
 * headers already show it.
 */
function describeInboxViewFilters(input: {
  readonly scopedEnvironment: EnvironmentScopeOption | null;
  readonly roomsOnly: boolean;
}): string | null {
  const parts = [
    ...(input.scopedEnvironment ? [input.scopedEnvironment.label] : []),
    ...(input.roomsOnly ? ["rooms only"] : []),
  ];
  return parts.length === 0 ? null : `Showing ${parts.join(", ")}`;
}

/**
 * The View button, drawn at startup without its menu (InboxViewMenu.tsx).
 *
 * While a setting hides part of the list the button carries a small dot, so a
 * narrowed list never looks like a short one. The dot is the foreground color,
 * not blue: blue dots on the rows below mean an agent is working.
 */
export function InboxViewButton({
  scopedEnvironment,
  roomsOnly,
  renderTrigger,
  ...buttonProps
}: ComponentProps<"button"> & {
  readonly scopedEnvironment: EnvironmentScopeOption | null;
  readonly roomsOnly: boolean;
  /** Wraps the button in the menu's trigger, once there is one. */
  readonly renderTrigger?: ((button: ReactElement) => ReactElement) | undefined;
}) {
  const activeFilters = describeInboxViewFilters({ scopedEnvironment, roomsOnly });
  const button = (
    <button
      type="button"
      aria-label={activeFilters ? `View options: ${activeFilters}` : "View options"}
      aria-haspopup="menu"
      data-testid="inbox-view-trigger"
      data-filtered={activeFilters ? "true" : undefined}
      className="relative inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground/60 transition-colors hover:bg-sidebar-accent/60 hover:text-foreground focus-ring phone:size-8"
      {...buttonProps}
    />
  );
  return (
    <Tooltip>
      <TooltipTrigger delay={0} render={renderTrigger ? renderTrigger(button) : button}>
        <SlidersHorizontalIcon className="size-3.5 phone:size-4" />
        {activeFilters ? (
          <span
            aria-hidden
            data-testid="inbox-view-filter-dot"
            className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-foreground phone:top-1.5 phone:right-1.5"
          />
        ) : null}
      </TooltipTrigger>
      <TooltipPopup side="bottom">{activeFilters ?? "View options"}</TooltipPopup>
    </Tooltip>
  );
}
