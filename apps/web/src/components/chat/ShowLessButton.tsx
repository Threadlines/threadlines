import { ChevronsDownUpIcon } from "lucide-react";
import { type RefObject, useEffect, useState } from "react";

import { cn } from "~/lib/utils";
import { NO_OPEN_SECTIONS, type OpenPart, openPartInView, type OpenSection } from "./openFolds";

/**
 * "Show less", floating over a transcript while the reader is inside something
 * they opened that is taller than the view and whose own toggle is out of
 * sight. It closes that and brings back the line that opens it, so a long
 * review never has to be scrolled back through just to put it away.
 */
export function ShowLessButton({
  containerRef,
  getScroller,
  sections = NO_OPEN_SECTIONS,
  onScrollToFold,
  onCloseSection,
  className,
}: {
  /** Holds the scroller for as long as this is shown; the scroller itself can be replaced. */
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly getScroller: () => HTMLElement | null;
  /** What opened into rows of its own (openTimelineSections). */
  readonly sections?: ReadonlyMap<string, OpenSection> | undefined;
  /** Puts a fold's start in view, before it closes. */
  readonly onScrollToFold: (fold: HTMLElement) => void;
  readonly onCloseSection?: ((section: OpenSection) => void) | undefined;
  readonly className?: string | undefined;
}) {
  const [offered, setOffered] = useState(false);

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    let frame: number | null = null;
    let content: Element | null = null;
    const look = () => {
      frame = null;
      const scroller = getScroller();
      // Text that is read first, or streams in, grows what is open by itself.
      const drawn = scroller?.firstElementChild ?? null;
      if (drawn !== content) {
        if (content !== null) observer.unobserve(content);
        if (drawn !== null) observer.observe(drawn);
        content = drawn;
      }
      setOffered(scroller !== null && openPartInView(scroller, sections) !== null);
    };
    const lookSoon = () => {
      frame ??= window.requestAnimationFrame(look);
    };
    const observer = new ResizeObserver(lookSoon);
    observer.observe(container);
    lookSoon();
    // Scrolls do not bubble. A click may have opened or closed something.
    container.addEventListener("scroll", lookSoon, { capture: true, passive: true });
    container.addEventListener("click", lookSoon);
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      container.removeEventListener("scroll", lookSoon, { capture: true });
      container.removeEventListener("click", lookSoon);
      observer.disconnect();
    };
  }, [containerRef, getScroller, sections]);

  if (!offered) return null;

  const close = (part: OpenPart) => {
    if (part.kind === "section") {
      onCloseSection?.(part.section);
      return;
    }
    onScrollToFold(part.fold);
    // This button is about to go: the keyboard goes on from the fold's own.
    part.toggle.focus({ preventScroll: true });
    part.toggle.click();
  };
  return (
    <button
      type="button"
      data-show-less=""
      onClick={() => {
        // Looked up now: the button only knows there was something to close.
        const scroller = getScroller();
        const part = scroller === null ? null : openPartInView(scroller, sections);
        if (part !== null) close(part);
        setOffered(false);
      }}
      className={cn(
        "pointer-events-auto flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-border/60 bg-card pr-3 pl-2.5 text-[13px] text-muted-foreground shadow-sm outline-none transition-colors select-none hover:border-border hover:text-foreground focus-ring",
        className,
      )}
    >
      <ChevronsDownUpIcon aria-hidden className="size-3.5 shrink-0" />
      Show less
    </button>
  );
}
