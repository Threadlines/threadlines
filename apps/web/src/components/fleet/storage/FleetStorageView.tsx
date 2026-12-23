import type { EnvironmentId, StorageDriveOffer, StorageReport } from "@threadlines/contracts";
import { useNavigate } from "@tanstack/react-router";
import { ChevronLeftIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { useComputerServerSettings } from "../../../hooks/useComputerServerSettings";
import { useRelativeTimeTick } from "../../../hooks/useRelativeTimeTick";
import { useSettings } from "../../../hooks/useSettings";
import { cn } from "../../../lib/utils";
import { glassPage } from "../../../theme/glassPage";
import { PageTitlebar } from "../../PageTitlebar";
import { BuildFilesLimitSelect } from "../../settings/BuildFilesLimitSelect";
import { SETTINGS_GROUP_ROW_CLASS, SettingsGroup } from "../../settings/settingsLayout";
import { Button } from "../../ui/button";
import { Switch } from "../../ui/switch";
import { useFleetData } from "../FleetLayout";
import { formatStorageSize } from "./storage.logic";
import { PictureMoveRow } from "./PictureMoveRow";
import { StorageBreakdown } from "./StorageBreakdown";
import { StorageItems } from "./StorageItems";
import { describeScannedAt, formatScanTime } from "./storageTime";
import { type StorageActions, useComputerStorage, useStorageActions } from "./useComputerStorage";

const SUBTLE_LINK_CLASS =
  "cursor-pointer rounded-sm underline decoration-dotted underline-offset-[3px] transition-colors hover:text-foreground focus-ring";

/** A plain line in place of the page's content, with the one thing to do about it. */
function StorageMessage({
  title,
  description,
  action,
}: {
  readonly title: string;
  readonly description: string;
  readonly action?: ReactNode;
}) {
  return (
    <SettingsGroup>
      <div className="flex flex-col items-start gap-3 px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 space-y-0.5">
          <p className="text-[13.5px] leading-[19px] font-medium text-foreground">{title}</p>
          <p className="text-[12.5px] leading-[18px] text-muted-foreground">{description}</p>
        </div>
        {action}
      </div>
    </SettingsGroup>
  );
}

/**
 * The offer to put new worktrees on a bigger drive. The server drops the offer
 * once it is taken, so the row remembers what was picked while the page is open.
 */
function DriveOfferRow({
  offer,
  actions,
  ready,
}: {
  readonly offer: StorageDriveOffer | null;
  readonly actions: StorageActions;
  readonly ready: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [taken, setTaken] = useState<StorageDriveOffer | null>(null);
  const shown = taken ?? offer;
  if (shown === null) return null;
  return (
    <SettingsGroup data-testid="storage-drive-offer">
      <div
        className={cn(
          SETTINGS_GROUP_ROW_CLASS,
          "flex flex-col items-start gap-2.5 px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3.5",
        )}
      >
        <div className="min-w-0 space-y-0.5">
          <p className="text-[13.5px] leading-[19px] font-medium text-foreground">
            Put new worktrees on {shown.driveName}
          </p>
          <p className="text-[12.5px] leading-[18px] wrap-anywhere text-muted-foreground">
            {shown.driveName} has {formatStorageSize(shown.freeBytes)} free. New worktrees go in{" "}
            {shown.directory}, and the ones you have stay where they are. The first install there
            downloads packages again.
          </p>
        </div>
        {taken !== null ? (
          <p
            role="status"
            className="shrink-0 text-[12.5px] leading-[18px] text-success-foreground"
          >
            New worktrees go to {taken.driveName}
          </p>
        ) : (
          <Button
            size="xs"
            variant="outline"
            disabled={busy || !ready}
            onClick={async () => {
              setBusy(true);
              if (await actions.chooseDrive(shown.driveId, shown.driveName)) setTaken(shown);
              setBusy(false);
            }}
          >
            Use {shown.driveName}
          </Button>
        )}
      </div>
    </SettingsGroup>
  );
}

function AutomaticCleanup({
  environmentId,
  label,
  held,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** What the limit counts, as of the last scan. */
  readonly held: StorageReport["worktreeBuildFiles"];
}) {
  const navigate = useNavigate();
  const descriptionId = useId();
  const limitId = useId();
  const { settings, descriptor, isConfigReady, updateSettings } =
    useComputerServerSettings(environmentId);
  if (!isConfigReady) return null;
  const nothingRuns =
    settings.worktreeStorageMode === "manual" && settings.autoCleanupUnusedWorktreesDays === 0;
  const limitGb = settings.worktreeBuildFilesLimitGb;
  const hasLimit =
    descriptor?.capabilities.worktreeBuildFilesLimit === true &&
    settings.worktreeRebuildDependencies;
  const limitRuns = hasLimit && limitGb > 0 && held?.upTo !== true;
  return (
    <SettingsGroup data-testid="storage-automatic">
      <div
        className={cn(
          SETTINGS_GROUP_ROW_CLASS,
          "flex items-center justify-between gap-4 px-3.5 py-2.5",
        )}
      >
        <div className="min-w-0 space-y-0.5">
          <p className="text-[13.5px] leading-[19px] font-medium text-foreground">
            Clear packages and build files automatically
          </p>
          <p id={descriptionId} className="text-[12.5px] leading-[18px] text-muted-foreground">
            {nothingRuns
              ? `${limitRuns ? "Only the size limit" : "Nothing"} runs automatically on ${label} while Thread worktrees is Manual and Clean up unused worktrees is Off. `
              : "In worktrees idle for 7 days with no uncommitted work. Automatic cleanup can also remove merged ones, unless they hold files like .env. "}
            <button
              type="button"
              className={SUBTLE_LINK_CLASS}
              onClick={() =>
                void navigate({
                  to: "/settings/worktrees",
                  search: { environment: environmentId },
                })
              }
            >
              Worktrees settings
            </button>
          </p>
        </div>
        <Switch
          checked={settings.worktreeRebuildDependencies}
          onCheckedChange={(checked) => updateSettings({ worktreeRebuildDependencies: checked })}
          aria-label="Clear packages and build files automatically"
          aria-describedby={descriptionId}
        />
      </div>
      {hasLimit ? (
        <div
          className={cn(
            SETTINGS_GROUP_ROW_CLASS,
            "flex items-center justify-between gap-4 px-3.5 py-2.5",
          )}
          data-testid="storage-limit"
        >
          <div className="min-w-0 space-y-0.5">
            <p className="text-[13.5px] leading-[19px] font-medium text-foreground">Size limit</p>
            <p id={limitId} className="text-[12.5px] leading-[18px] text-muted-foreground">
              {held?.upTo === true
                ? `Threadlines can't measure shared files on ${label}, so a limit does nothing there.`
                : `${held ? `Packages and build files take ${formatStorageSize(held.bytes)} now. ` : ""}Over the limit, the worktrees used longest ago lose ${held ? "theirs" : "their packages and build files"} first, except any used in the last 24 hours.`}
            </p>
          </div>
          <BuildFilesLimitSelect
            limitGb={limitGb}
            onChange={(worktreeBuildFilesLimitGb) => updateSettings({ worktreeBuildFilesLimitGb })}
            // One that is set can still be taken off.
            disabled={held?.upTo === true && limitGb === 0}
            describedBy={limitId}
            className="w-28 min-w-0 shrink-0"
          />
        </div>
      ) : null}
    </SettingsGroup>
  );
}

/**
 * What fills one computer's disk, and clearing it
 * (docs/design/storage-page.md). Opening it scans when the last scan is over a
 * day old. While the computer is away it shows the last report this app got,
 * with nothing to press.
 */
function ComputerStorageContent({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const navigate = useNavigate();
  const nowMs = useRelativeTimeTick(30_000);
  const timestampFormat = useSettings((settings) => settings.timestampFormat);
  const storage = useComputerStorage(environmentId, { scanIfStale: true });
  const actions = useStorageActions(environmentId, label, storage);
  const { status, report, drive, drives, snapshot, error } = storage;
  const ready = status === "live";
  const away = status === "offline" || status === "connecting";
  const scan = snapshot?.scan ?? null;
  const scanTime =
    report === null ? null : formatScanTime(report.scannedAt, nowMs, timestampFormat);

  let scanLine: ReactNode = null;
  if (scan !== null) {
    scanLine = (
      <>
        Scanning,{" "}
        <span className="font-mono text-[12px] tabular-nums">
          {scan.filesSeen.toLocaleString()}
        </span>{" "}
        files so far.{scanTime === null ? null : ` These sizes are from ${scanTime}.`}
      </>
    );
  } else if (report !== null) {
    const scanned = describeScannedAt(report.scannedAt, nowMs, timestampFormat);
    scanLine = away ? `${status === "offline" ? "Offline" : "Connecting"}. ${scanned}.` : scanned;
  }
  const scanButton = ready && (report !== null || scan !== null);
  const pictureMove = snapshot?.pictureMove;
  const pictureMoveRow =
    pictureMove === undefined ? null : (
      <PictureMoveRow move={pictureMove} label={label} actions={actions} />
    );

  let content: ReactNode;
  if (status === "old") {
    content = (
      <StorageMessage
        title={`Update Threadlines on ${label}`}
        description="Its version can't measure storage yet. This page works once it's updated."
      />
    );
  } else if (drive === null) {
    content = (
      <StorageMessage
        title={
          status === "offline"
            ? `${label} is offline`
            : status === "connecting"
              ? `Connecting to ${label}...`
              : error === null
                ? "Reading free space..."
                : "Couldn't read free space"
        }
        description={
          status === "offline"
            ? `Connect ${label} to see its storage.`
            : error === null
              ? "This takes a moment."
              : error
        }
      />
    );
  } else {
    content = (
      <>
        <StorageBreakdown
          drive={drive}
          categories={report?.categories ?? []}
          otherDrives={drives.filter((other) => other.id !== drive.id)}
        />
        {away ? null : (
          <DriveOfferRow offer={snapshot?.driveOffer ?? null} actions={actions} ready={ready} />
        )}
        {report !== null ? (
          <StorageItems
            label={label}
            report={report}
            job={snapshot?.job ?? null}
            actions={away ? null : actions}
            ready={ready}
            checkRow={pictureMoveRow}
          />
        ) : scan !== null ? (
          <StorageMessage
            title="Scanning for the first time..."
            description={`This finds what fills ${drive.name} and what is safe to clear. It can take a few minutes and keeps going if you leave this page.`}
          />
        ) : (
          <StorageMessage
            title="Not scanned yet"
            description={
              away
                ? `Connect ${label} to scan it.`
                : `A scan finds what fills ${drive.name} and what is safe to clear. It can take a few minutes.`
            }
            action={
              away ? null : (
                <Button size="sm" disabled={!ready} onClick={actions.scan}>
                  Scan {label}
                </Button>
              )
            }
          />
        )}
        {/* It needs no scan, and one that is under way must stay in sight. */}
        {report === null && pictureMoveRow !== null ? (
          <SettingsGroup>{pictureMoveRow}</SettingsGroup>
        ) : null}
        {away ? null : (
          <AutomaticCleanup
            environmentId={environmentId}
            label={label}
            held={report?.worktreeBuildFiles}
          />
        )}
      </>
    );
  }

  return (
    <>
      <header className="space-y-1 px-1">
        <button
          type="button"
          aria-label={`Back to ${label}`}
          className="-ms-1 flex max-w-full cursor-pointer items-center gap-0.5 rounded-sm text-[12.5px] leading-[18px] text-muted-foreground transition-colors hover:text-foreground focus-ring"
          onClick={() => void navigate({ to: "/fleet/$environmentId", params: { environmentId } })}
        >
          <ChevronLeftIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="truncate">{label}</span>
        </button>
        <div className="flex items-end justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <h1 className="hidden text-[22px] leading-7 font-semibold tracking-[-0.015em] text-foreground desktop:block">
              Storage
            </h1>
            {scanLine !== null ? (
              <p
                className="text-[12.5px] leading-[18px] text-muted-foreground"
                data-testid="storage-scan-line"
              >
                {scanLine}
              </p>
            ) : null}
          </div>
          {scanButton ? (
            <Button
              size="xs"
              variant="ghost"
              className={cn(
                "-my-[3px] -me-2 shrink-0 text-muted-foreground hover:text-foreground",
                actions.clearing && "pointer-events-none opacity-64",
              )}
              aria-disabled={actions.clearing || undefined}
              onClick={scan === null ? actions.scan : actions.stopScan}
            >
              {scan === null ? "Scan again" : "Stop"}
            </Button>
          ) : null}
        </div>
        {/* The count changes several times a second, so only the start and the end are read out. */}
        <p role="status" className="sr-only">
          {scan !== null ? `Scanning ${label}` : ""}
        </p>
        {snapshot !== null && snapshot.scanError !== null && scan === null ? (
          <p
            className="text-[12.5px] leading-[18px] text-destructive-foreground"
            data-testid="storage-scan-error"
          >
            The last scan didn't finish. {snapshot.scanError} Try scanning again.
          </p>
        ) : null}
      </header>
      {content}
    </>
  );
}

export function FleetStorageView({ entryKey }: { readonly entryKey: string }) {
  const navigate = useNavigate();
  const { directory } = useFleetData();
  const entry = directory.find((candidate) => candidate.key === entryKey) ?? null;
  const reachable = entry?.kind === "this" || entry?.kind === "saved";
  return (
    <div
      className="flex h-full min-h-0 w-full min-w-0 flex-col bg-background"
      data-testid="fleet-storage-view"
      {...glassPage.shell}
    >
      <PageTitlebar label="Storage" />
      <div className="page-gutters min-h-0 flex-1 overflow-y-auto" {...glassPage.content}>
        <div
          className="mx-auto flex w-full max-w-[720px] flex-col gap-7 px-4 pt-5 pb-12 sm:px-8 sm:pt-8"
          {...glassPage.column}
        >
          {entry !== null && reachable && entry.environmentId !== null ? (
            <ComputerStorageContent
              key={entry.environmentId}
              environmentId={entry.environmentId}
              label={entry.displayLabel}
            />
          ) : (
            <StorageMessage
              title={
                entry === null
                  ? "That computer isn't in your fleet any more"
                  : `This app doesn't connect to ${entry.displayLabel}`
              }
              description={
                entry === null
                  ? "Pick another one from the Computers list."
                  : "Connect to it from its page to see its storage."
              }
              action={
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    void (entry?.environmentId
                      ? navigate({
                          to: "/fleet/$environmentId",
                          params: { environmentId: entry.environmentId },
                        })
                      : navigate({ to: "/fleet" }))
                  }
                >
                  {entry === null ? "All computers" : `Open ${entry.displayLabel}`}
                </Button>
              }
            />
          )}
        </div>
      </div>
    </div>
  );
}
