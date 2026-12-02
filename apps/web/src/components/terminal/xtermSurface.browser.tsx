import "@xterm/xterm/css/xterm.css";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { createXtermSurface } from "./xtermSurface";

describe("createXtermSurface WebGL glyph font strings", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it("writes canvas font strings without leading whitespace across normal, bold, and italic text", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(CanvasRenderingContext2D.prototype, "font");
    expect(descriptor?.set).toBeTypeOf("function");
    if (!descriptor?.set) return;

    const assignedFonts: string[] = [];
    const originalSet = descriptor.set;
    Object.defineProperty(CanvasRenderingContext2D.prototype, "font", {
      ...descriptor,
      configurable: true,
      set(this: CanvasRenderingContext2D, value: string) {
        assignedFonts.push(value);
        originalSet.call(this, value);
      },
    });
    cleanups.push(() => {
      Object.defineProperty(CanvasRenderingContext2D.prototype, "font", descriptor);
    });

    const mount = document.createElement("div");
    mount.style.width = "640px";
    mount.style.height = "200px";
    document.body.appendChild(mount);
    cleanups.push(() => {
      mount.remove();
    });

    const { terminal } = createXtermSurface({ mount, fontSize: 12 });
    cleanups.push(() => {
      terminal.dispose();
    });

    await new Promise<void>((resolve) => {
      terminal.write(
        "normal text\r\n\u001b[1mbold text\u001b[0m\r\n\u001b[3mitalic text\u001b[0m\r\n\u001b[1;3mbold italic\u001b[0m",
        () => resolve(),
      );
    });
    await new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()));
    });

    const atlasFonts = assignedFonts.filter((font) => /\b(normal|bold)\b/.test(font));
    expect(atlasFonts.length).toBeGreaterThan(0);
    expect(atlasFonts.some((font) => font.startsWith("italic "))).toBe(true);
    expect(atlasFonts.some((font) => font.startsWith("normal ") || font.startsWith("bold "))).toBe(
      true,
    );
    expect(assignedFonts.filter((font) => /^\s/.test(font))).toEqual([]);
  });
});
