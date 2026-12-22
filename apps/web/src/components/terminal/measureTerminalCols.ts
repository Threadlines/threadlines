import { createXtermSurface, TERMINAL_VIEWPORT_PADDING_CLASS } from "./xtermSurface";

/**
 * How many columns a terminal filling `host`'s width gets on this device,
 * from a real terminal made and thrown away out of sight: the font, the
 * renderer and the pixel ratio all change a cell's width. Null when `host`
 * has no width to fill.
 */
export function measureTerminalCols(
  host: HTMLElement,
  options: { readonly fontSize: number; readonly screenReaderMode: boolean },
): number | null {
  if (host.clientWidth === 0) return null;
  const box = document.createElement("div");
  box.className = TERMINAL_VIEWPORT_PADDING_CLASS;
  box.inert = true;
  Object.assign(box.style, {
    position: "fixed",
    top: "0",
    left: "0",
    width: `${host.clientWidth}px`,
    height: "120px",
    visibility: "hidden",
  });
  const mount = document.createElement("div");
  mount.className = "h-full w-full";
  box.append(mount);
  host.append(box);
  try {
    const { terminal } = createXtermSurface({ mount, ...options });
    const cols = terminal.cols;
    terminal.dispose();
    return cols;
  } finally {
    box.remove();
  }
}
