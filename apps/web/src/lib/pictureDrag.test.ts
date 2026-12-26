import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { createMemoryStorage } from "./storage";

const TYPE = "application/x-threadlines-picture";

/** What a drag carries from the window it starts in to the one it lands in. */
function transfer(data: Record<string, string> = {}): DataTransfer {
  return {
    files: [],
    getData: (type: string) => data[type] ?? "",
    setData: (type: string, value: string) => {
      data[type] = value;
    },
  } as unknown as DataTransfer;
}

/** The module as a window of its own has it: nothing in memory is shared. */
async function openWindow() {
  vi.resetModules();
  return import("./pictureDrag");
}

beforeEach(() => {
  vi.stubGlobal("localStorage", createMemoryStorage());
  vi.stubGlobal("window", { addEventListener: () => {} });
});
afterEach(() => vi.unstubAllGlobals());

it("finds the picture another window is dragging, and takes no address from the drag itself", async () => {
  const carried = transfer();
  const picture = { src: "https://computer.test/shot.png", name: "shot.png" };
  (await openWindow()).pictureDragProps(picture).onDragStart({
    dataTransfer: carried,
  } as React.DragEvent<HTMLImageElement>);

  const { readDroppedFiles } = await openWindow();
  expect(readDroppedFiles(carried).picture).toMatchObject(picture);
  // Any web page can start a drag of this type.
  const madeUp = { id: "made-up", src: "/chosen-by-a-page", name: "page.png" };
  expect(readDroppedFiles(transfer({ [TYPE]: JSON.stringify(madeUp) })).picture).toBeNull();
});
