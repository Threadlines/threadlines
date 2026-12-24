import { DEFAULT_UNIFIED_SETTINGS } from "@threadlines/contracts/settings";
import {
  SIDEBAR_LAYOUT_LABELS,
  type SidebarLayout,
  sidebarLayoutOf,
  sidebarLayoutPatch,
} from "@threadlines/shared/appPlaces";
import type { ReactNode } from "react";

import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { TURN_ICONS } from "../sidebar/YourTurnRows";
import type { InboxTurn } from "../sidebar/yourTurn.logic";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingResetButton, SettingsRow } from "./settingsLayout";

const DEFAULT_LAYOUT = sidebarLayoutOf(DEFAULT_UNIFIED_SETTINGS);

const LAYOUTS: ReadonlyArray<{ readonly value: SidebarLayout; readonly description: string }> = [
  { value: "list", description: "All your threads, sorted or grouped your way." },
  { value: "yourTurn", description: "Three sections: Your turn, Working and Idle." },
];

/** Which thread list this device shows. Settings covers the list, so each choice draws its own. */
export function SidebarLayoutRow() {
  const layout = useSettings(sidebarLayoutOf);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="threads.yourTurnSidebar"
      resetAction={
        layout !== DEFAULT_LAYOUT ? (
          <SettingResetButton
            label="sidebar layout"
            onClick={() => updateSettings(sidebarLayoutPatch(DEFAULT_LAYOUT))}
          />
        ) : null
      }
      control={
        <Select
          value={layout}
          onValueChange={(value) => {
            if (value !== null) updateSettings(sidebarLayoutPatch(value));
          }}
        >
          <SelectTrigger className="w-full sm:w-44" aria-label="Sidebar layout">
            <SelectValue>{SIDEBAR_LAYOUT_LABELS[layout]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false} matchTriggerWidth={false}>
            {LAYOUTS.map(({ value, description }) => (
              <SelectItem key={value} value={value} className="w-76 max-w-full py-2 ps-2">
                <span className="flex items-center gap-3">
                  <LayoutDrawing layout={value} />
                  <span className="grid min-w-0 gap-0.5">
                    <span className="font-medium">{SIDEBAR_LAYOUT_LABELS[value]}</span>
                    <span className="text-muted-foreground text-xs leading-4">{description}</span>
                  </span>
                </span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

/** A small drawing of the thread list in one layout. */
function LayoutDrawing({ layout }: { readonly layout: SidebarLayout }) {
  return (
    <span
      aria-hidden="true"
      className="flex h-22 w-20 shrink-0 flex-col justify-between overflow-hidden rounded-md border border-border bg-sidebar p-1.5"
    >
      {layout === "list" ? (
        <>
          <DrawnThread width="w-10" detail="w-6" />
          <DrawnThread width="w-8" detail="w-9" />
          <DrawnThread width="w-11" detail="w-5" />
          <DrawnThread width="w-7" detail="w-8" />
          <DrawnThread width="w-9" detail="w-6" />
        </>
      ) : (
        <>
          <DrawnSection turn="yours">
            <DrawnThread width="w-10" detail="w-6" />
          </DrawnSection>
          <DrawnSection turn="working">
            <DrawnThread width="w-8" detail="w-9" />
          </DrawnSection>
          <DrawnSection turn="idle">
            <DrawnThread width="w-11" />
          </DrawnSection>
        </>
      )}
    </span>
  );
}

/** A section's icon and name over its threads. */
function DrawnSection({
  turn,
  children,
}: {
  readonly turn: InboxTurn;
  readonly children: ReactNode;
}) {
  const { Icon, className } = TURN_ICONS[turn];
  return (
    <span className={cn("flex flex-col gap-1", turn !== "yours" && "border-t border-border pt-1")}>
      <span className="flex items-center gap-1">
        <Icon className={cn("size-2 shrink-0", className)} strokeWidth={2.5} />
        <span className="h-[3px] w-5 rounded-full bg-foreground/55" />
      </span>
      {children}
    </span>
  );
}

/** One thread: its project's mark, its title, and a second line where the row has one. */
function DrawnThread({ width, detail }: { readonly width: string; readonly detail?: string }) {
  return (
    <span className="flex items-start gap-1">
      <span className="size-[5px] shrink-0 rounded-[1px] bg-foreground/25" />
      <span className="flex flex-col gap-[3px] pt-px">
        <span className={cn("h-[3px] rounded-full bg-foreground/40", width)} />
        {detail === undefined ? null : (
          <span className={cn("h-0.5 rounded-full bg-foreground/20", detail)} />
        )}
      </span>
    </span>
  );
}
