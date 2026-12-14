import type { ReactNode } from "react";
import { cn } from "../../lib/utils";

function observePinPoint(marker: HTMLDivElement | null) {
  if (!marker) return;
  const observer = new IntersectionObserver(
    ([entry]) => {
      if (entry) marker.toggleAttribute("data-sticky-group-clipped", entry.intersectionRatio < 1);
    },
    { threshold: 1 },
  );
  observer.observe(marker);
  return () => observer.disconnect();
}

export function StickyGroupHeader({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  // Without scroll-state queries, watch the pixel at the header's natural
  // position minus its sticky inset. It scrolls out just as the header pins.
  const needsMarker =
    typeof IntersectionObserver !== "undefined" &&
    !globalThis.CSS?.supports?.("container-type: scroll-state");
  return (
    <>
      {needsMarker && (
        <div
          aria-hidden
          ref={observePinPoint}
          className="pointer-events-none relative -top-2 -mb-px h-px"
        />
      )}
      <div
        data-sticky-group-header={needsMarker ? "observer" : "scroll-state"}
        className={cn("sticky top-2 z-10", className)}
      >
        <div
          aria-hidden
          data-sticky-group-fill=""
          className="pointer-events-none absolute inset-x-0 -top-2 bottom-0 -z-10 surface-group-solid"
        />
        {children}
      </div>
    </>
  );
}
