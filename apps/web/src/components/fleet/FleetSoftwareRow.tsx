import { type SettingsPlaceId } from "@threadlines/shared/appPlaces";
import { type ComponentPropsWithoutRef, Fragment, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { SETTINGS_GROUP_ROW_CLASS } from "../settings/settingsLayout";

/**
 * One installed program on one line: its name and version on the left, then
 * how it stands and what can be done about it on the right. Only a program
 * with something to explain (`note`) takes a second line.
 */
export function FleetSoftwareRow({
  place,
  name,
  version,
  status,
  details,
  note,
  control,
  children,
  ...rowProps
}: ComponentPropsWithoutRef<"div"> & {
  place?: SettingsPlaceId;
  name: string;
  version: string | null;
  /** How it stands now, in a few words. Read out when it changes. */
  status?: string | null;
  /** Quieter facts after the status, such as when it was checked. */
  details?: readonly (string | null)[];
  note?: ReactNode;
  control?: ReactNode;
}) {
  const shownDetails = details?.filter((detail) => detail !== null) ?? [];
  // Buttons sit beside the note that explains them, or on the line itself.
  const controls = control ? <div className="flex items-center gap-2">{control}</div> : null;
  return (
    <div {...rowProps} data-place={place} className={cn(SETTINGS_GROUP_ROW_CLASS, "px-3.5 py-1.5")}>
      <div className="flex min-h-6 flex-wrap items-center justify-end gap-x-3 gap-y-1">
        <h3 className="me-auto min-w-0 text-[13.5px] leading-[19px] font-medium wrap-anywhere text-foreground">
          {name}
          {version ? (
            <>
              {" "}
              <span className="font-normal text-muted-foreground">{version}</span>
            </>
          ) : null}
        </h3>
        <p className="text-[12.5px] leading-[18px] text-muted-foreground">
          <span aria-live="polite">{status}</span>
          {shownDetails.map((detail, index) => (
            <Fragment key={detail}>
              {status || index > 0 ? " · " : null}
              {detail}
            </Fragment>
          ))}
        </p>
        {note ? null : controls}
      </div>
      {note ? (
        <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1.5 pb-1">
          <p
            aria-live="polite"
            className="min-w-0 grow basis-48 text-[12.5px] leading-[18px] wrap-anywhere text-muted-foreground"
          >
            {note}
          </p>
          {controls}
        </div>
      ) : null}
      {children}
    </div>
  );
}
