import type { EnvironmentId } from "@threadlines/contracts";

import { cn } from "../../../lib/utils";
import { formatFreeSpace } from "./storage.logic";
import { DriveMeter } from "./StorageBar";
import { useComputerFreeSpace } from "./useComputerStorage";

/**
 * A computer's free space under its name in the Computers list. The line keeps
 * its room while the first answer is on its way, so the rows below don't move.
 */
export function ComputerFreeSpace({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const drive = useComputerFreeSpace(environmentId);
  if (drive === null) return null;
  const pending = drive === "pending";
  return (
    <span
      className={cn("mt-px block", pending && "invisible")}
      data-testid={`fleet-list-free-${environmentId}`}
    >
      <span
        className={cn(
          "block truncate text-[12px] leading-4",
          !pending && drive.low ? "text-warning-foreground" : "text-muted-foreground",
        )}
      >
        {pending ? "0 GB free" : `${formatFreeSpace(drive.freeBytes)} free`}
      </span>
      {pending ? (
        <span className="mt-1 block h-[3px]" />
      ) : (
        <DriveMeter drive={drive} className="mt-1" />
      )}
    </span>
  );
}
