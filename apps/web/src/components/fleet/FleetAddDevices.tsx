import { LaptopIcon, SmartphoneIcon } from "lucide-react";
import { Suspense, useEffect, useState } from "react";

import { lazyWithPreload } from "~/lib/lazyWithPreload";
import { DownloadAddress } from "../settings/connections/DownloadAddress";
import { openConnectComputerDialog } from "../settings/connections/JoinComputerDialog";
import { useRelayAccess } from "../settings/connections/useRelayAccess";
import { SettingsGroup, SettingsRow } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { recordFleetStep } from "./fleetStepTelemetry";

const ConnectDeviceDialog = lazyWithPreload(() =>
  import("../settings/connections/ConnectDeviceDialog").then(
    (module) => module.ConnectDeviceDialog,
  ),
);

/** Saved and linked computers can take a moment to arrive; a shorter look isn't an empty Fleet. */
const EMPTY_SHOWN_AFTER_MS = 1_500;

/**
 * What to add to a Fleet with no other computer in it: a phone, until there
 * is one, and another computer, with where to get Threadlines for it. Goes
 * once a computer is added; the phone's dialog stays to show how it ended.
 */
export function FleetAddDevices({
  hasComputer,
  hasPhone,
  canConnectPhone,
  hostLabel,
}: {
  readonly hasComputer: boolean;
  readonly hasPhone: boolean;
  /** This window may let a phone in, and the devices already in are known. */
  readonly canConnectPhone: boolean;
  /** This computer, as the phone's dialog names it. */
  readonly hostLabel: string;
}) {
  const [phoneDialog, setPhoneDialog] = useState<"unopened" | "open" | "closed">("unopened");
  const relayAccess = useRelayAccess(phoneDialog === "open");
  const phoneOffered = canConnectPhone && !hasPhone;

  useEffect(() => {
    if (hasComputer) return;
    const timer = setTimeout(
      () => recordFleetStep({ kind: "fleet_empty_shown", hasPhone, phoneOffered }),
      EMPTY_SHOWN_AFTER_MS,
    );
    return () => clearTimeout(timer);
  }, [hasComputer, hasPhone, phoneOffered]);

  return (
    <>
      {hasComputer ? null : (
        <section className="mt-7 flex flex-col gap-2" data-testid="fleet-add-devices">
          <h2 className="px-1 text-[15px] leading-5 font-semibold text-foreground">
            Add to your Fleet
          </h2>
          <SettingsGroup>
            {phoneOffered ? (
              <SettingsRow
                title="Your phone"
                description="Read replies, answer questions and start threads when you're away from this computer."
                control={
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      recordFleetStep({ kind: "fleet_empty_clicked", action: "connect_phone" });
                      setPhoneDialog("open");
                    }}
                  >
                    <SmartphoneIcon aria-hidden className="size-3.5" />
                    Connect your phone
                  </Button>
                }
              />
            ) : null}
            <SettingsRow
              title="Another computer"
              description={
                <>
                  Use its projects from here and move threads to it. Get Threadlines at{" "}
                  <DownloadAddress
                    onCopy={() =>
                      recordFleetStep({ kind: "fleet_empty_clicked", action: "copy_download" })
                    }
                  />
                </>
              }
              control={
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    recordFleetStep({ kind: "fleet_empty_clicked", action: "connect_computer" });
                    openConnectComputerDialog();
                  }}
                >
                  <LaptopIcon aria-hidden className="size-3.5" />
                  Connect to a computer
                </Button>
              }
            />
          </SettingsGroup>
        </section>
      )}
      {phoneDialog === "unopened" ? null : (
        <Suspense fallback={null}>
          <ConnectDeviceDialog.Component
            open={phoneDialog === "open"}
            onOpenChange={(open) => setPhoneDialog(open ? "open" : "closed")}
            hostLabel={hostLabel}
            relayAccess={relayAccess}
          />
        </Suspense>
      )}
    </>
  );
}
