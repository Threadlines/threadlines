"use client";

import { ScrollArea as ScrollAreaPrimitive } from "@base-ui/react/scroll-area";
import { useEffect, useRef } from "react";

import { cn } from "~/lib/utils";

/** How far each edge of a scrolling area fades (the `--fade-size` below), in px. */
const FADE_SIZE_PX = 24;

function ScrollArea({
  className,
  children,
  scrollFade = false,
  scrollbarGutter = false,
  hideScrollbars = false,
  chainVerticalScroll = false,
  observeContentResize = false,
  contentClassName,
  viewportTabIndex,
  horizontalWheelScroll = false,
  keepFocusInView = false,
  ...props
}: ScrollAreaPrimitive.Root.Props & {
  /**
   * Fade the content out at whichever edges it overflows. `"x-end"` fades only
   * the right edge, for a row whose left edge is a hard boundary (the panel's
   * own side) while its right edge runs under something fixed — the fade there
   * reads as content passing beneath, which a matching left fade would muddle.
   */
  scrollFade?: boolean | "x-end";
  scrollbarGutter?: boolean;
  hideScrollbars?: boolean;
  chainVerticalScroll?: boolean;
  /**
   * Re-measure overflow when the content itself grows or shrinks (Base UI only
   * watches the viewport by default, so e.g. a tab strip gaining a tab would
   * not update the scrollbar or edge fades until the panel resizes). Wraps
   * children in the primitive's Content div; size it via `contentClassName`
   * (`h-full` for horizontal strips) so the observer tracks the real content
   * box.
   */
  observeContentResize?: boolean;
  contentClassName?: string;
  /** Leave unset for Base UI's automatic tab stop on overflowing viewports. */
  viewportTabIndex?: number;
  /** Translate vertical wheel motion into horizontal scrolling on rows that
   * only overflow sideways. Use "unmodified" to keep browser gestures such
   * as Shift+wheel and pinch-to-zoom native. */
  horizontalWheelScroll?: boolean | "unmodified";
  /**
   * Keep the focused field in view when the area gets shorter: a keyboard
   * opening for the field just tapped can cut the area off above it. A field
   * you had already scrolled away from stays out of view.
   */
  keepFocusInView?: boolean;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!horizontalWheelScroll || viewport === null) {
      return;
    }
    const onWheel = (event: WheelEvent) => {
      // Trackpads and shift+wheel already produce horizontal deltas; only
      // repurpose pure vertical motion, and only when there is somewhere to go.
      if (event.deltaY === 0 || event.deltaX !== 0) {
        return;
      }
      if (
        horizontalWheelScroll === "unmodified" &&
        (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
      ) {
        return;
      }
      if (viewport.scrollWidth <= viewport.clientWidth) {
        return;
      }
      viewport.scrollLeft += event.deltaY;
      event.preventDefault();
    };
    // Native listener: React registers wheel as passive, which would make
    // preventDefault a no-op.
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      viewport.removeEventListener("wheel", onWheel);
    };
  }, [horizontalWheelScroll]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!keepFocusInView || viewport === null) {
      return;
    }
    let height = viewport.clientHeight;
    const observer = new ResizeObserver(() => {
      const heightBefore = height;
      height = viewport.clientHeight;
      const focused = document.activeElement;
      if (height >= heightBefore || focused === null || !viewport.contains(focused)) {
        return;
      }
      const area = viewport.getBoundingClientRect();
      const field = focused.getBoundingClientRect();
      const wasInView = field.top < area.top + heightBefore && field.bottom > area.top;
      if (!wasInView) {
        return;
      }
      // Clear of the faded edges, or centered when there is no room for both.
      const margin = Math.max(0, Math.min(FADE_SIZE_PX, (height - field.height) / 2));
      const hiddenBelow = field.bottom + margin - area.bottom;
      const roomAbove = field.top - margin - area.top;
      // Not scrollIntoView, which would also scroll the page Safari has just
      // scrolled for the keyboard.
      viewport.scrollTop += Math.max(0, Math.min(hiddenBelow, roomAbove));
    });
    observer.observe(viewport);
    return () => {
      observer.disconnect();
    };
  }, [keepFocusInView]);

  return (
    <ScrollAreaPrimitive.Root
      className={cn("relative size-full min-h-0 overflow-hidden rounded-[inherit]", className)}
      {...props}
    >
      <ScrollAreaPrimitive.Viewport
        ref={viewportRef}
        {...(viewportTabIndex === undefined ? {} : { tabIndex: viewportTabIndex })}
        className={cn(
          "h-full max-h-[inherit] overflow-auto overscroll-contain rounded-[inherit] outline-none transition-shadows focus-ring data-has-overflow-x:overscroll-x-contain",
          chainVerticalScroll && "overscroll-y-auto",
          scrollFade === true &&
            "mask-t-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-y-start)))] mask-b-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-y-end)))] mask-l-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-x-start)))] mask-r-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-x-end)))] [--fade-size:1.5rem]",
          scrollFade === "x-end" &&
            "mask-r-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-x-end)))] [--fade-size:1.5rem]",
          scrollbarGutter && "[scrollbar-gutter:stable]",
          hideScrollbars &&
            "[-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        )}
        data-slot="scroll-area-viewport"
      >
        {observeContentResize ? (
          <ScrollAreaPrimitive.Content className={contentClassName}>
            {children}
          </ScrollAreaPrimitive.Content>
        ) : (
          children
        )}
      </ScrollAreaPrimitive.Viewport>
      {!hideScrollbars && (
        <>
          <ScrollBar orientation="vertical" />
          <ScrollBar orientation="horizontal" />
          <ScrollAreaPrimitive.Corner data-slot="scroll-area-corner" />
        </>
      )}
    </ScrollAreaPrimitive.Root>
  );
}

function ScrollBar({
  className,
  orientation = "vertical",
  ...props
}: ScrollAreaPrimitive.Scrollbar.Props) {
  return (
    <ScrollAreaPrimitive.Scrollbar
      className={cn(
        "m-1 flex opacity-0 transition-opacity delay-300 data-[orientation=horizontal]:h-1.5 data-[orientation=vertical]:w-1.5 data-[orientation=horizontal]:flex-col data-hovering:opacity-100 data-scrolling:opacity-100 data-hovering:delay-0 data-scrolling:delay-0 data-hovering:duration-100 data-scrolling:duration-100",
        className,
      )}
      data-slot="scroll-area-scrollbar"
      orientation={orientation}
      {...props}
    >
      <ScrollAreaPrimitive.Thumb
        className="relative flex-1 rounded-full bg-foreground/20"
        data-slot="scroll-area-thumb"
      />
    </ScrollAreaPrimitive.Scrollbar>
  );
}

/**
 * A horizontal strip's scrollbar: a hairline overlay, shown whenever the strip
 * overflows rather than only while it is hovered or scrolled. Overlaid, so it
 * costs the row no height -- a native bar would eat into it and then force a
 * vertical one too. Used by every scrolling tab strip, so the four
 * measurements live here instead of being retyped per strip.
 */
const MINI_HORIZONTAL_SCROLLBAR_CLASS =
  "[&_[data-slot=scroll-area-scrollbar][data-orientation=horizontal]]:mx-1 [&_[data-slot=scroll-area-scrollbar][data-orientation=horizontal]]:my-0.5 [&_[data-slot=scroll-area-scrollbar][data-orientation=horizontal]]:h-1 [&_[data-slot=scroll-area-scrollbar][data-orientation=horizontal]]:opacity-100 " +
  // Opaque, unlike the default translucent thumb: this bar lies across the tabs
  // themselves, and letting a label show through it made the two read as one
  // layer. Mixed to the same value the translucent thumb resolved to over the
  // rail, so it looks unchanged while nothing scrolls behind it.
  "[&_[data-slot=scroll-area-thumb]]:bg-[color-mix(in_oklab,var(--foreground)_20%,var(--rail))]";

export { MINI_HORIZONTAL_SCROLLBAR_CLASS, ScrollArea, ScrollBar };
