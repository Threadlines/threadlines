import { track } from "@vercel/analytics";

import type { InstallerSlot } from "./releases";

/** Ensures the Vercel Analytics queue exists when an event fires before its script loads. */
function ensureAnalyticsQueue(): void {
  window.va ??= (event, properties) => {
    (window.vaq ??= []).push([event, properties]);
  };
}

export function trackLinkArrival(source: string, page: string): void {
  ensureAnalyticsQueue();
  track("Arrived from link", { source, page });
}

export function trackInstallerDownload(
  platform: InstallerSlot,
  page: string,
  placement: "hero" | "primary" | "list",
): void {
  ensureAnalyticsQueue();
  track("Download installer", { platform, page, placement });
}
