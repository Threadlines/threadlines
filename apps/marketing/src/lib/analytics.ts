import { track } from "@vercel/analytics";

import { readLinkSource } from "./linkSource";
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

/**
 * Standard Vercel Pro caps each custom event at 2 properties. Keep "Download installer"
 * at platform and placement (Vercel already attaches the page to every event), and send
 * a companion "Download from link" event when the tab arrived from a tagged link.
 */
export function trackInstallerDownload(
  platform: InstallerSlot,
  placement: "hero" | "primary" | "list",
  source: string | null = readLinkSource(),
): void {
  ensureAnalyticsQueue();
  track("Download installer", { platform, placement });
  if (source) {
    track("Download from link", { source, platform });
  }
}

export function trackGuidePlay(guide: string): void {
  ensureAnalyticsQueue();
  track("Play guide demo", { guide });
}

export function trackGuideDownload(
  guide: string,
  placement: "header" | "body" | "end" | "nav" | "footer",
): void {
  ensureAnalyticsQueue();
  track("Click guide download", { guide, placement });
}
