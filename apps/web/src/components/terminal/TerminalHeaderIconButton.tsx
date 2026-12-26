import type { ReactNode } from "react";

import { TooltipWrapper } from "../ui/tooltip";

/** A plain icon button in the drawer's header, named by its tooltip. */
export function TerminalHeaderIconButton({
  label,
  disabled = false,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <TooltipWrapper delay={0} side="bottom" tooltip={label}>
      <button
        type="button"
        aria-label={label}
        disabled={disabled}
        className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-ring disabled:pointer-events-none disabled:opacity-40 pointer-coarse:size-8"
        onClick={onClick}
      >
        {children}
      </button>
    </TooltipWrapper>
  );
}
