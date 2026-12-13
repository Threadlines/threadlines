import type { SetupTelemetryEvent } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import type { AnalyticsServiceShape } from "./Services/AnalyticsService.ts";

export function recordSetupEvent(analytics: AnalyticsServiceShape, event: SetupTelemetryEvent) {
  if (analytics.consent?.isEnabledSync() === false) return Effect.void;
  switch (event.kind) {
    case "step_shown":
      return analytics.record("setup.step_shown", {
        step: event.step,
        isFirstRun: event.isFirstRun,
        anyAgentFound: event.anyAgentFound,
        anyAgentReady: event.anyAgentReady,
      });
    case "finished":
      return analytics.record("setup.finished", {
        isFirstRun: event.isFirstRun,
        destination: event.destination,
        connectSkipped: event.connectSkipped,
      });
    case "dismissed":
      return analytics.record("setup.dismissed", { step: event.step });
  }
}
