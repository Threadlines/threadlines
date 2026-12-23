import type { WhatsNewTelemetryEvent } from "@threadlines/contracts";

import {
  readBackendEnvironmentConnection,
  readEnvironmentDescriptor,
} from "../environments/runtime";
import { readLocalApi } from "../localApi";

/**
 * Counts a use of "What's new" anonymously, on the server that answers for
 * this app (a hosted phone's paired computer included). Skips servers from
 * before it, and never throws: the window works the same without its counts.
 */
export function recordWhatsNewEvent(event: WhatsNewTelemetryEvent): void {
  try {
    const environmentId = readBackendEnvironmentConnection()?.environmentId;
    if (!environmentId) return;
    if (readEnvironmentDescriptor(environmentId)?.capabilities.whatsNewTelemetry !== true) return;
    void readLocalApi()
      ?.server.recordWhatsNewEvent(event)
      .catch(() => {});
  } catch {
    // A missing count is the whole loss.
  }
}
