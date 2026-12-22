import "../../index.css";

import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import {
  type PictureDrawing,
  type PictureDrawingTarget,
  registerPictureDrawingTarget,
} from "../markup/pictureDrawingTarget";
import { ExpandedImageDialog } from "./ExpandedImageDialog";

// A picture far bigger than the window, so the viewer shows it fitted.
const BIG_PICTURE = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="3200" height="2400"><rect width="3200" height="2400" fill="teal"/></svg>',
)}`;

const drawnWidth = (element: Element) => element.getBoundingClientRect().width;

describe("ExpandedImageDialog", () => {
  it("shows a picture at its own pixels on a click, and fitted again on the next", async () => {
    await render(
      <ExpandedImageDialog
        preview={{ images: [{ src: BIG_PICTURE, name: "Screen" }], index: 0 }}
        onClose={() => {}}
      />,
    );
    const picture = page.getByAltText("Screen");
    const element = picture.element() as HTMLImageElement;
    await vi.waitFor(() => expect(element.naturalWidth).toBe(3200));
    const fitted = drawnWidth(element);
    expect(fitted).toBeLessThan(window.innerWidth);

    await picture.click();
    await vi.waitFor(() => expect(drawnWidth(element)).toBeCloseTo(3200, 0));

    await picture.click();
    await vi.waitFor(() => expect(drawnWidth(element)).toBeCloseTo(fitted, 0));
  });

  it("closes on Escape before a dialog under it hears the key", async () => {
    const onClose = vi.fn();
    const underneath = vi.fn();
    // Where a dialog under the viewer (a page opened full size) listens.
    document.addEventListener("keydown", underneath, true);
    try {
      await render(
        <ExpandedImageDialog
          preview={{ images: [{ src: BIG_PICTURE, name: "Screen" }], index: 0 }}
          onClose={onClose}
        />,
      );
      await userEvent.keyboard("{Escape}");
      expect(onClose).toHaveBeenCalledOnce();
      expect(underneath).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", underneath, true);
    }
  });

  describe("drawing on the picture", () => {
    const withTarget = async (target: PictureDrawingTarget, run: () => Promise<void>) => {
      const withdraw = registerPictureDrawingTarget(target);
      try {
        await run();
      } finally {
        withdraw();
      }
    };
    const pen = () => page.getByRole("button", { name: "Draw on this picture" });
    const drawLine = (canvas: Element) => {
      const box = canvas.getBoundingClientRect();
      const send = (type: string, x: number, y: number, pointerId = 1) =>
        canvas.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerId,
            button: 0,
            clientX: box.left + box.width * x,
            clientY: box.top + box.height * y,
          }),
        );
      // Pointer capture needs a real pointer; a replayed one has none to capture.
      (canvas as SVGElement).setPointerCapture = () => {};
      send("pointerdown", 0.25, 0.5);
      // A second finger resting on the picture does not take the line over.
      send("pointerdown", 0.1, 0.1, 2);
      send("pointermove", 0.5, 0.5);
      send("pointercancel", 0.1, 0.1, 2);
      send("pointermove", 0.75, 0.5);
      send("pointerup", 0.75, 0.5);
    };
    const pixelAt = async (dataUrl: string, x: number, y: number) => {
      const image = new Image();
      image.src = dataUrl;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      return Array.from(
        context.getImageData(canvas.width * x, canvas.height * y, 1, 1).data.slice(0, 3),
      );
    };

    it("offers no pen where there is no chat to send it to", async () => {
      await render(
        <ExpandedImageDialog
          preview={{ images: [{ src: BIG_PICTURE, name: "Screen" }], index: 0 }}
          onClose={() => {}}
        />,
      );
      await expect.element(page.getByAltText("Screen")).toBeVisible();
      await expect.element(pen()).not.toBeInTheDocument();
    });

    it("hands over the picture with the ink on it, the note and the file it shows", async () => {
      const attached: PictureDrawing[] = [];
      const onClose = vi.fn();
      const pending = { kind: "attachment" as const, id: "attachment-1" };
      await withTarget(
        {
          canAttach: () => true,
          attach: (drawing) => {
            attached.push(drawing);
            return true;
          },
        },
        async () => {
          await render(
            <ExpandedImageDialog
              preview={{
                images: [
                  { src: BIG_PICTURE, name: "home.png", path: "/work/home.png", pending },
                  { src: BIG_PICTURE, name: "other.png" },
                ],
                index: 0,
              }}
              onClose={onClose}
            />,
          );
          await pen().click();
          const canvas = page.getByTestId("picture-markup-canvas");
          await expect.element(canvas).toBeVisible();
          drawLine(canvas.element());
          // Keys the viewer takes for zoom and for its arrows belong to the note.
          await page.getByLabelText("Note for the agent").click();
          await userEvent.keyboard("10+ px-{ArrowLeft}wide");
          await page.getByRole("button", { name: "Attach to chat" }).click();
          await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
        },
      );
      expect(attached).toHaveLength(1);
      expect(attached[0]).toMatchObject({
        note: "10+ pxwide-",
        url: "picture:/work/home.png",
        replaces: pending,
      });
      expect(await pixelAt(attached[0]!.imageDataUrl, 0.5, 0.5)).toEqual([0x4c, 0x8d, 0xff]);
      expect(await pixelAt(attached[0]!.imageDataUrl, 0.5, 0.25)).toEqual([0, 128, 128]);
    });

    it("leaves behind a drawing whose picture was stepped past or that was cancelled", async () => {
      const attached: PictureDrawing[] = [];
      const onClose = vi.fn();
      const target: PictureDrawingTarget = {
        canAttach: () => true,
        attach: (drawing) => {
          attached.push(drawing);
          return true;
        },
      };
      await withTarget(target, async () => {
        await render(
          <ExpandedImageDialog
            preview={{
              images: [
                { src: BIG_PICTURE, name: "first.png" },
                { src: BIG_PICTURE.replace("teal", "red"), name: "second.png" },
              ],
              index: 0,
            }}
            onClose={onClose}
          />,
        );
        await expect.element(pen()).toBeEnabled();
        // On to the next picture while the first is still being opened to draw on.
        (pen().element() as HTMLElement).click();
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
        await expect.element(page.getByAltText("second.png")).toBeVisible();
        await pen().click();

        // Cancelled while the drawing is still being made.
        const attach = page.getByRole("button", { name: "Attach to chat" });
        await expect.element(attach).toBeEnabled();
        (attach.element() as HTMLElement).click();
        (page.getByRole("button", { name: "Cancel" }).element() as HTMLElement).click();

        await pen().click();
        await attach.click();
        await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
      });
      expect(attached.map((drawing) => drawing.url)).toEqual(["picture:second.png"]);
      expect(await pixelAt(attached[0]!.imageDataUrl, 0.5, 0.5)).toEqual([255, 0, 0]);
    });

    it("keeps a refused drawing open, and Escape goes back to the picture first", async () => {
      const onClose = vi.fn();
      await withTarget({ canAttach: () => true, attach: () => false }, async () => {
        await render(
          <ExpandedImageDialog
            preview={{ images: [{ src: BIG_PICTURE, name: "Screen" }], index: 0 }}
            onClose={onClose}
          />,
        );
        await pen().click();
        const markup = page.getByTestId("picture-markup");
        await page.getByRole("button", { name: "Attach to chat" }).click();
        await expect.element(markup).toBeVisible();
        expect(onClose).not.toHaveBeenCalled();

        await userEvent.keyboard("{Escape}");
        await expect.element(markup).not.toBeInTheDocument();
        expect(onClose).not.toHaveBeenCalled();
        await userEvent.keyboard("{Escape}");
        expect(onClose).toHaveBeenCalledOnce();
      });
    });
  });
});
