import "../index.css";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";

import { resetTestPage } from "../lib/testPage.browser-harness";
import {
  publishFloatingPanelInset,
  publishMainAreaEndInset,
  publishMainAreaStart,
} from "../mainAreaLayout";

// Notices read the open thread from the route; there is none here.
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useParams: () => undefined,
}));

import { RightPanelSheet } from "./RightPanelSheet";
import { Dialog, DialogPopup, DialogTitle } from "./ui/dialog";
import { failureNotice, ToastProvider, toastManager } from "./ui/toast";

const zIndexOf = (element: Element) => Number.parseInt(getComputedStyle(element).zIndex, 10);

describe("RightPanelSheet", () => {
  afterEach(async () => {
    toastManager.close();
    await resetTestPage();
  });

  it("leaves an older notice behind a dialog, and shows a new one over it", async () => {
    await page.viewport(1200, 700);
    // The thread list, and a docked panel, which the dialog's backdrop covers.
    publishMainAreaStart(290);
    publishMainAreaEndInset(400);
    const app = (open: boolean) => (
      <ToastProvider>
        <Dialog open={open}>
          <DialogPopup>
            <DialogTitle>Add a second agent</DialogTitle>
          </DialogPopup>
        </Dialog>
      </ToastProvider>
    );
    const mounted = await render(app(false));

    try {
      toastManager.add({ type: "error", title: "Couldn't push", timeout: 0 });
      await expect.element(page.getByText("Couldn't push")).toBeVisible();
      await mounted.rerender(app(true));
      const layers = await vi.waitFor(() => {
        const dialog = document.querySelector("[data-slot='dialog-viewport']");
        expect(dialog).toBeTruthy();
        const notices = document.querySelector("[data-slot='toast-viewport']")!;
        return { dialog: zIndexOf(dialog!), notices: () => zIndexOf(notices) };
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(layers.notices()).toBeLessThan(layers.dialog);
      const notices = document.querySelector("[data-slot='toast-viewport']")!;
      expect(notices.getBoundingClientRect().right).toBeLessThanOrEqual(800);

      toastManager.add({ type: "error", title: "Couldn't install Codex", timeout: 0 });
      await vi.waitFor(() => expect(layers.notices()).toBeGreaterThan(layers.dialog));
      // Up there the old one would cover the dialog's buttons after all.
      await expect.element(page.getByText("Couldn't push")).not.toBeInTheDocument();
      // Clear of the dialog, wherever the page's center is.
      const isClear = () => {
        const notice = Array.from(document.querySelectorAll("[data-slot='toast-title']"))
          .find((title) => title.textContent === "Couldn't install Codex")!
          .closest("[data-type]")!
          .getBoundingClientRect();
        const dialog = document
          .querySelector("[data-slot='dialog-popup']")!
          .getBoundingClientRect();
        return notice.left >= dialog.right || notice.top >= dialog.bottom;
      };
      await vi.waitFor(() => expect(isClear()).toBe(true));
      publishMainAreaEndInset(0);
      await vi.waitFor(() => expect(isClear()).toBe(true));

      await mounted.rerender(app(false));
      await expect.element(page.getByText("Couldn't push")).toBeVisible();
    } finally {
      publishMainAreaStart(0);
      publishMainAreaEndInset(0);
      await mounted.unmount();
    }
  });

  it("shows newer news in front of a notice that stays, and puts failures away", async () => {
    await page.viewport(1200, 700);
    const app = (open: boolean) => (
      <ToastProvider>
        <Dialog open={open}>
          <DialogPopup>
            <DialogTitle>Add a project</DialogTitle>
          </DialogPopup>
        </Dialog>
      </ToastProvider>
    );
    const mounted = await render(app(false));
    /** Notices that aren't leaving, the readable one first. */
    const titles = () =>
      Array.from(document.querySelectorAll("[data-slot='toast-title']"))
        .filter((title) => title.closest("[data-ending-style]") === null)
        .map((title) => title.textContent);

    try {
      const committing = toastManager.add({ type: "loading", title: "Pushing" });
      toastManager.add({ type: "warning", title: "Grok Build is available", timeout: 0 });
      toastManager.add({ type: "success", title: "Committed" });
      await vi.waitFor(() =>
        expect(titles()).toEqual(["Committed", "Grok Build is available", "Pushing"]),
      );
      toastManager.update(committing, { type: "error", title: "Couldn't push", timeout: 0 });
      await vi.waitFor(() =>
        expect(titles()).toEqual(["Couldn't push", "Committed", "Grok Build is available"]),
      );

      // The same action failing again, then working.
      const pushFailed = (reason: string) => failureNotice({ title: "Couldn't push", reason });
      toastManager.add(pushFailed("No connection."));
      toastManager.add(pushFailed("The branch is protected."));
      await vi.waitFor(() =>
        expect(titles().filter((title) => title === "Couldn't push")).toHaveLength(1),
      );
      expect(document.body.textContent).toContain("The branch is protected.");
      toastManager.closeFailure("Couldn't push");
      await vi.waitFor(() => expect(titles()).toEqual(["Committed", "Grok Build is available"]));

      // A dialog's own failure goes with it.
      await mounted.rerender(app(true));
      toastManager.add(
        failureNotice({
          title: "Couldn't clone the project",
          reason: "The folder is not empty. ".repeat(6),
          data: { closesWithDialog: true },
        }),
      );
      await vi.waitFor(() => expect(titles()).toContain("Couldn't clone the project"));
      await mounted.rerender(app(false));
      await vi.waitFor(() => expect(titles()).not.toContain("Couldn't clone the project"));
      expect(titles()).toContain("Grok Build is available");
    } finally {
      await mounted.unmount();
    }
  });

  it("keeps notices in view beside the floating panel, or over it where there is no room", async () => {
    await page.viewport(900, 700);
    const app = (open: { app: boolean; source: boolean }) => (
      <ToastProvider>
        <RightPanelSheet open={open.app} onClose={() => {}} size="rail">
          <p>An app beside the chat</p>
        </RightPanelSheet>
        <RightPanelSheet open={open.source} onClose={() => {}} size="rail">
          <p>Source control</p>
        </RightPanelSheet>
      </ToastProvider>
    );
    const mounted = await render(app({ app: true, source: true }));

    try {
      toastManager.add({ type: "error", title: "Couldn't push", timeout: 0 });
      const notices = await vi.waitFor(() => {
        const found = document.querySelector("[data-slot='toast-viewport']");
        expect(found?.firstElementChild).toBeTruthy();
        return found!;
      });
      const panel = document.querySelector("[data-slot='drawer-popup']")!;
      const panelLeft = window.innerWidth - panel.getBoundingClientRect().width;
      await vi.waitFor(() => {
        expect(notices.getBoundingClientRect().right).toBeLessThanOrEqual(panelLeft);
      });

      // Closing one of two leaves the other open under the same corner.
      await mounted.rerender(app({ app: true, source: false }));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(notices.getBoundingClientRect().right).toBeLessThanOrEqual(panelLeft);

      // What a wide diff takes of a small desktop window.
      const wideDiff = {};
      publishFloatingPanelInset(wideDiff, 700);
      const panelLayer = zIndexOf(panel.closest("[data-slot='drawer-viewport']")!);
      await vi.waitFor(() => expect(zIndexOf(notices)).toBeGreaterThan(panelLayer));

      publishFloatingPanelInset(wideDiff, 0);
      await mounted.rerender(app({ app: false, source: false }));
      await vi.waitFor(() => {
        expect(notices.getBoundingClientRect().right).toBeGreaterThan(panelLeft);
        expect(zIndexOf(notices)).toBeLessThan(panelLayer);
      });
    } finally {
      await mounted.unmount();
    }
  });
});
