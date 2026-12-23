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
        ...(event.agentsStillChecking !== undefined
          ? { agentsStillChecking: event.agentsStillChecking }
          : {}),
        ...(event.anyProjectFound !== undefined ? { anyProjectFound: event.anyProjectFound } : {}),
      });
    case "finished":
      return analytics.record("setup.finished", {
        isFirstRun: event.isFirstRun,
        destination: event.destination,
        connectSkipped: event.connectSkipped,
        ...(event.firstMessage !== undefined ? { firstMessage: event.firstMessage } : {}),
        ...(event.suggestion !== undefined ? { suggestion: event.suggestion } : {}),
        ...(event.projectFrom !== undefined ? { projectFrom: event.projectFrom } : {}),
      });
    case "dismissed":
      return analytics.record("setup.dismissed", { step: event.step });
    case "first_chat_shown":
      return analytics.record("first_chat.shown", {
        destination: event.destination,
        agents: event.agents,
      });
    case "first_chat_typing_started":
      return analytics.record("first_chat.typing_started");
    case "first_chat_suggestion_clicked":
      return analytics.record("first_chat.suggestion_clicked", { suggestion: event.suggestion });
    case "first_chat_message_held":
      return analytics.record("first_chat.message_held", {
        reason: event.reason,
        otherAgentReady: event.otherAgentReady,
      });
    case "first_chat_message_failed":
      return analytics.record("first_chat.message_failed");
  }
}
