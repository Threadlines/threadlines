import { trackGuideDownload } from "../lib/analytics";

/** Counts a guide's clicks through to /download, by where the link sits on the page. */
export function trackGuideDownloads(guide: string): void {
  for (const link of document.querySelectorAll('a[href="/download"]')) {
    const placement = link.hasAttribute("data-k-end")
      ? "end"
      : link.closest(".k-head")
        ? "header"
        : link.closest("footer")
          ? "footer"
          : link.closest(".k-frame")
            ? "body"
            : "nav";
    link.addEventListener("click", () => trackGuideDownload(guide, placement));
  }
}
