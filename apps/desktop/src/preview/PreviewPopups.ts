/**
 * Tracks live sign-in pop-up windows opened by in-app browser pages.
 *
 * Kept independently of `parent.getChildWindows()` so per-project pop-up caps
 * remain accurate even while a pop-up's native parent relationship is briefly
 * suspended to bring a main-window credential dialog in front of it.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Electron from "electron";

export interface PreviewPopupEntry {
  readonly popup: Electron.BrowserWindow;
  readonly parent: Electron.BrowserWindow;
  readonly project: string;
  readonly openerWebContentsId: number;
}

export interface PreviewPopupsShape {
  /** Registers a newly created sign-in pop-up until it closes. */
  readonly register: (entry: PreviewPopupEntry) => void;
  /** How many live sign-in pop-ups are currently open for `project`. */
  readonly countForProject: (project: string) => number;
  /** The tracked pop-up entry for `contents`, or undefined for panel tabs and app windows. */
  readonly entryForContents: (contents: Electron.WebContents) => PreviewPopupEntry | undefined;
  /**
   * Whether a main-window modal is currently holding itself above pop-ups
   * owned by `parent`, so newly created pop-ups should construct hidden
   * (`show: false`, no native parent) until the modal settles.
   */
  readonly isHoldingAbovePopups: (parent: Electron.BrowserWindow) => boolean;
  /**
   * Temporarily detaches native child-window parentage for pop-ups owned by
   * `parent` so `parent` can rise above them (e.g. while an HTTP auth modal is
   * shown in the main window). Refcounted; the returned release callback
   * restores parentage once the last hold finishes, shows any pop-ups deferred
   * during the hold, and re-focuses `requesterPopup` if it is still open.
   */
  readonly holdAbovePopups: (
    parent: Electron.BrowserWindow,
    requesterPopup?: Electron.BrowserWindow | null,
  ) => () => void;
}

export class PreviewPopups extends Context.Service<PreviewPopups, PreviewPopupsShape>()(
  "@threadlines/desktop/preview/PreviewPopups",
) {}

/** Pure registry factory so desktop tests can exercise it without Electron. */
export function makePreviewPopupRegistry(): PreviewPopupsShape {
  const byWindow = new Map<Electron.BrowserWindow, PreviewPopupEntry & { deferredShow: boolean }>();
  const byContentsId = new Map<number, PreviewPopupEntry>();
  const holdCountByParent = new Map<Electron.BrowserWindow, number>();

  const pruneDestroyed = () => {
    for (const [win, entry] of byWindow) {
      if (win.isDestroyed()) {
        byWindow.delete(win);
        for (const [id, mapped] of byContentsId) {
          if (mapped === entry) byContentsId.delete(id);
        }
      }
    }
  };

  const setParentSafely = (
    popup: Electron.BrowserWindow,
    nextParent: Electron.BrowserWindow | null,
  ) => {
    if (popup.isDestroyed()) return;
    if (nextParent !== null && nextParent.isDestroyed()) return;
    try {
      popup.setParentWindow(nextParent);
    } catch {
      // Platform or window state may reject reparenting; safe to ignore.
    }
  };

  return {
    register: (entry) => {
      pruneDestroyed();
      const contentsId = entry.popup.webContents.id;
      const holding = (holdCountByParent.get(entry.parent) ?? 0) > 0;
      const record = { ...entry, deferredShow: holding };
      byWindow.set(entry.popup, record);
      byContentsId.set(contentsId, record);
      // If a main-window modal is already holding itself above pop-ups, keep
      // this pop-up detached and hidden until the modal closes so it cannot
      // steal keyboard focus from the credential dialog.
      if (holding) {
        setParentSafely(entry.popup, null);
      }
      entry.popup.once("closed", () => {
        byWindow.delete(entry.popup);
        if (byContentsId.get(contentsId) === record) {
          byContentsId.delete(contentsId);
        }
      });
    },
    countForProject: (project) => {
      pruneDestroyed();
      let count = 0;
      for (const entry of byWindow.values()) {
        if (entry.project === project && !entry.popup.isDestroyed()) {
          count += 1;
        }
      }
      return count;
    },
    entryForContents: (contents) => {
      pruneDestroyed();
      const entry = byContentsId.get(contents.id);
      return entry !== undefined && !entry.popup.isDestroyed() ? entry : undefined;
    },
    isHoldingAbovePopups: (parent) => (holdCountByParent.get(parent) ?? 0) > 0,
    holdAbovePopups: (parent, requesterPopup = null) => {
      pruneDestroyed();
      const previous = holdCountByParent.get(parent) ?? 0;
      holdCountByParent.set(parent, previous + 1);
      if (previous === 0) {
        for (const entry of byWindow.values()) {
          if (entry.parent === parent && !entry.popup.isDestroyed()) {
            setParentSafely(entry.popup, null);
          }
        }
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const current = holdCountByParent.get(parent) ?? 0;
        const next = Math.max(0, current - 1);
        if (next === 0) {
          holdCountByParent.delete(parent);
          if (!parent.isDestroyed()) {
            for (const entry of byWindow.values()) {
              if (entry.parent === parent && !entry.popup.isDestroyed()) {
                setParentSafely(entry.popup, parent);
                if (entry.deferredShow) {
                  entry.deferredShow = false;
                  entry.popup.show();
                }
              }
            }
          }
          if (requesterPopup !== null && !requesterPopup.isDestroyed()) {
            requesterPopup.focus();
          }
        } else {
          holdCountByParent.set(parent, next);
        }
      };
    },
  };
}

export const make = Effect.sync(makePreviewPopupRegistry);

export const layer = Layer.effect(PreviewPopups, make);
