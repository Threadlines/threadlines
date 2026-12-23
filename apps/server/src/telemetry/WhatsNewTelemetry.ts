import type { WhatsNewTelemetryEvent } from "@threadlines/contracts";
import { formatShowMeTarget, parseShowMeTarget } from "@threadlines/shared/showMe";
import * as Effect from "effect/Effect";
import type { AnalyticsServiceShape } from "./Services/AnalyticsService.ts";

export function recordWhatsNewEvent(
  analytics: AnalyticsServiceShape,
  event: WhatsNewTelemetryEvent,
) {
  if (analytics.consent?.isEnabledSync() === false) return Effect.void;
  switch (event.kind) {
    case "notice_shown":
      return analytics.record("whats_new.notice_shown", {});
    case "opened":
      return analytics.record("whats_new.opened", { from: event.from });
    case "show_me_clicked": {
      // Only a target the app has: a client can't put its own words in analytics.
      const target = parseShowMeTarget(event.target);
      return target === null
        ? Effect.void
        : analytics.record("whats_new.show_me_clicked", {
            version: event.version,
            target: formatShowMeTarget(target),
          });
    }
  }
}
