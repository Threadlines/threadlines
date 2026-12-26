/**
 * What can be done with a picture in the chat, behind the "…" button on it, a
 * right-click, and a press and hold on a touch screen.
 */
import type { ContextMenuItem } from "@threadlines/contracts";
import { EllipsisIcon } from "lucide-react";
import { useCallback } from "react";

import { useTouchHoldMenu } from "../../hooks/useTouchHoldMenu";
import { loadPictureFile, type Picture } from "../../lib/pictureDrag";
import { readLocalApi } from "../../localApi";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { failureNotice, toastManager } from "../ui/toast";
import { openPictureDialog, type PictureRemoval } from "./PictureDialogs";

const COPIED_NOTICE_VISIBLE_MS = 2_000;
const SAVED_COPY_LIFETIME_MS = 60_000;

/** Whether this browser can put a picture on the clipboard. */
const canCopyPictures = () =>
  typeof ClipboardItem !== "undefined" && typeof navigator.clipboard?.write === "function";

/** The clipboard takes PNG only. Drawn through an image, so an SVG works too. */
async function asPng(file: Blob): Promise<Blob> {
  if (file.type === "image/png") return file;
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth || 1024;
    canvas.height = image.naturalHeight || 1024;
    canvas.getContext("2d")?.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (blob) =>
          blob ? resolve(blob) : reject(new Error("Couldn't convert the picture to PNG.")),
        "image/png",
      ),
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function copyPicture(picture: Picture): Promise<void> {
  // The promise goes in as it is: Safari only allows a copy that starts in the tap itself.
  await navigator.clipboard.write([
    new ClipboardItem({ "image/png": loadPictureFile(picture).then(asPng) }),
  ]);
  toastManager.add({
    type: "success",
    title: "Copied picture",
    data: { dismissAfterVisibleMs: COPIED_NOTICE_VISIBLE_MS },
  });
}

async function savePicture(picture: Picture): Promise<void> {
  const file = await loadPictureFile(picture);
  // A phone's own share sheet has "Save Image"; a download would land in Files.
  if (window.matchMedia("(pointer: coarse)").matches && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
    }
  }
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), SAVED_COPY_LIFETIME_MS);
}

/**
 * On a touch screen a press and hold is the picture's own menu, so the
 * system's image menu and image drag stay out of its way. For the `<img>`.
 */
export const PICTURE_TOUCH_CLASS_NAME =
  "pointer-coarse:[-webkit-touch-callout:none] pointer-coarse:[-webkit-user-drag:none]";

/** Taking the picture out of its message, or why that has to wait. */
export type PictureMenuRemoval = PictureRemoval | { readonly waits: string };

async function openPictureMenu(
  input: {
    readonly fromThreadKey: string | null;
    readonly readRemoval?: (() => PictureMenuRemoval | undefined) | undefined;
  },
  picture: Picture,
  position: { readonly x: number; readonly y: number },
): Promise<void> {
  const { fromThreadKey } = input;
  const removal = input.readRemoval?.();
  const items: ContextMenuItem<"share" | "copy" | "save" | "remove">[] = [
    { id: "share", label: "Add to another thread…" },
    ...(canCopyPictures() ? [{ id: "copy" as const, label: "Copy picture" }] : []),
    { id: "save", label: "Save picture…" },
  ];
  if (removal !== undefined) {
    items.push({
      id: "remove",
      label: "Remove from chat…",
      destructive: true,
      separatorBefore: true,
      ...("waits" in removal ? { disabled: true, sublabel: removal.waits } : {}),
    });
  }
  const choice = await readLocalApi()?.contextMenu.show(items, position);
  if (choice === "share") openPictureDialog({ kind: "share", picture, fromThreadKey });
  if (choice === "remove" && removal !== undefined && !("waits" in removal)) {
    openPictureDialog({ kind: "remove", removal });
  }
  if (choice === "copy") {
    await copyPicture(picture).catch((error: unknown) => {
      toastManager.add(failureNotice({ title: "Couldn't copy the picture", error }));
    });
  }
  if (choice === "save") {
    await savePicture(picture).catch((error: unknown) => {
      toastManager.add(failureNotice({ title: "Couldn't save the picture", error }));
    });
  }
}

/**
 * The picture's menu, for the element that frames it: spread `frameProps` on
 * that element and draw `button` inside it. Both do nothing until the picture
 * has loaded.
 */
export function usePictureMenu<E extends Element>(input: {
  readonly picture: Picture | null;
  readonly fromThreadKey: string | null;
  /** Asked as the menu opens, so it goes by what the agents are doing then. */
  readonly readRemoval?: (() => PictureMenuRemoval | undefined) | undefined;
  /** A right-click opens the browser's own menu, not this one. */
  readonly keepsBrowserMenu?: boolean | undefined;
}) {
  const { picture, fromThreadKey, readRemoval, keepsBrowserMenu } = input;
  const open = useCallback(
    (position: { readonly x: number; readonly y: number }) => {
      if (picture !== null) void openPictureMenu({ fromThreadKey, readRemoval }, picture, position);
    },
    [fromThreadKey, picture, readRemoval],
  );
  const touchHold = useTouchHoldMenu<E>({
    open,
    onContextMenu: (event) => {
      if (picture === null || keepsBrowserMenu === true) return;
      event.preventDefault();
      event.stopPropagation();
      open({ x: event.clientX, y: event.clientY });
    },
  });
  return {
    frameProps: touchHold,
    button:
      picture === null ? null : (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className={cn(
            "absolute top-1 right-1 bg-background/80 hover:bg-background/90",
            "opacity-0 transition-opacity group-hover/picture:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100",
          )}
          aria-label={`Options for ${picture.name}`}
          aria-haspopup="menu"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            const box = event.currentTarget.getBoundingClientRect();
            open({ x: box.left, y: box.bottom + 4 });
          }}
        >
          <EllipsisIcon />
        </Button>
      ),
  };
}
