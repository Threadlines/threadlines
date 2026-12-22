import type { EnvironmentId } from "@threadlines/contracts";
import { useNavigate } from "@tanstack/react-router";

import { useRelativeTimeTick } from "../../../hooks/useRelativeTimeTick";
import { useSettings } from "../../../hooks/useSettings";
import { SettingsRow, SettingsSection } from "../../settings/settingsLayout";
import { Button } from "../../ui/button";
import { describeSafeToClear } from "./storage.logic";
import { describeScannedAt } from "./storageTime";
import { DriveHeadline, StorageBar } from "./StorageBar";
import { useComputerStorage } from "./useComputerStorage";

/**
 * Storage on a computer's Fleet page: free space, what fills it, and the way
 * to the Storage page. It shows what is known and never starts a scan.
 */
export function FleetStorageGroup({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const navigate = useNavigate();
  const nowMs = useRelativeTimeTick(30_000);
  const timestampFormat = useSettings((settings) => settings.timestampFormat);
  const { status, report, drive, snapshot, error } = useComputerStorage(environmentId, {
    scanIfStale: false,
  });
  const away = status === "offline" || status === "connecting";

  if (status === "old" || drive === null) {
    return (
      <SettingsSection place="fleet.storage" data-testid="fleet-storage-group">
        {status === "old" ? (
          <SettingsRow
            title="Update needed"
            description={`Update Threadlines on ${label} to see what fills its disk.`}
          />
        ) : status === "offline" ? (
          <SettingsRow
            title="Not connected"
            description={`Connect ${label} to see what fills its disk.`}
          />
        ) : error !== null ? (
          <SettingsRow title="Couldn't read the disk" description={`${label} said: ${error}`} />
        ) : (
          <SettingsRow
            title={status === "connecting" ? "Connecting..." : "Reading free space..."}
            description={`Waiting for ${label}.`}
          />
        )}
      </SettingsSection>
    );
  }

  const summary =
    away && report !== null
      ? `${status === "connecting" ? "Connecting" : "Offline"}. ${describeScannedAt(report.scannedAt, nowMs, timestampFormat)}.`
      : report !== null
        ? describeSafeToClear(report)
        : snapshot !== null && snapshot.scan !== null
          ? "Scanning for the first time..."
          : "Not scanned yet";
  return (
    <SettingsSection place="fleet.storage" data-testid="fleet-storage-group">
      <div className="space-y-3 p-3.5">
        <div className="space-y-2">
          <DriveHeadline drive={drive} />
          <StorageBar drive={drive} categories={report?.categories ?? []} />
        </div>
        <div className="flex items-center justify-between gap-3">
          <p className="min-w-0 text-[13px] leading-[18px] text-foreground">{summary}</p>
          <Button
            size="xs"
            variant="outline"
            aria-label={`Review storage on ${label}`}
            onClick={() =>
              void navigate({ to: "/fleet/$environmentId/storage", params: { environmentId } })
            }
          >
            Review
          </Button>
        </div>
      </div>
    </SettingsSection>
  );
}
