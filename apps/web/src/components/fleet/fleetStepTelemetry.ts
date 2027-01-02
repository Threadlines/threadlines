/**
 * Anonymous counts of the steps into Fleet: the page with no other computer
 * yet, and the link question after one connects (docs/telemetry.md).
 */
import type { SetupTelemetryEvent } from "@threadlines/contracts";

import { readPrimaryEnvironmentDescriptor } from "../../environments/primary";
import { readLocalApi } from "../../localApi";

type FleetStepEvent = Extract<SetupTelemetryEvent, { readonly kind: `fleet_${string}` }>;

/** The empty page counts once while the app is open. */
let emptyShown = false;

export function resetFleetStepsForTests(): void {
  emptyShown = false;
}

export function recordFleetStep(event: FleetStepEvent): void {
  if (readPrimaryEnvironmentDescriptor()?.capabilities.fleetStepsTelemetry !== true) return;
  if (event.kind === "fleet_empty_shown") {
    if (emptyShown) return;
    emptyShown = true;
  }
  void readLocalApi()
    ?.server.recordSetupEvent(event)
    .catch(() => {});
}
