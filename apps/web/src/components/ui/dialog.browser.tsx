import "../../index.css";

import { page } from "vite-plus/test/browser";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { showOnScreenKeyboard } from "../../hooks/useOnScreenKeyboardInset.browser-harness";
import { resetTestPage } from "../../lib/testPage.browser-harness";
import { Dialog, DialogFooter, DialogPanel, DialogPopup, DialogTitle } from "./dialog";

afterEach(async () => {
  vi.restoreAllMocks();
  await resetTestPage();
});

async function renderForm() {
  await render(
    <Dialog open>
      <DialogPopup>
        <DialogTitle>Report a problem</DialogTitle>
        <DialogPanel>
          {["First", "Second", "Third", "Fourth", "Fifth"].map((name) => (
            <textarea key={name} aria-label={name} className="mb-10 block h-28" />
          ))}
        </DialogPanel>
        <DialogFooter>
          <button type="button">Send</button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>,
  );
  const scrollArea = document.querySelector<HTMLElement>("[data-slot=scroll-area-viewport]");
  if (!scrollArea) throw new Error("The form has no scroll area.");
  return {
    button: page.getByRole("button", { name: "Send" }).element(),
    field: page.getByLabelText("Fourth"),
    scrollArea,
  };
}

it.each([
  { room: "room to spare", keyboardHeight: 400 },
  { room: "barely room for the field", keyboardHeight: 590 },
])(
  "keeps a form's button and the tapped field above the keyboard when iOS 27 scrolls the page part of the way, with $room",
  async ({ keyboardHeight }) => {
    await page.viewport(390, 844);
    const { button, field, scrollArea } = await renderForm();
    await field.click();

    const pageScrolledUpBy = 200;
    const keyboardTop = window.innerHeight - keyboardHeight + pageScrolledUpBy;
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(window.innerHeight - pageScrolledUpBy);
    showOnScreenKeyboard({ height: keyboardHeight, pageScrolledUpBy });

    await vi.waitFor(() => {
      expect(button.getBoundingClientRect().bottom).toBeLessThanOrEqual(keyboardTop);
      const area = scrollArea.getBoundingClientRect();
      const fieldRect = field.element().getBoundingClientRect();
      expect(fieldRect.top).toBeGreaterThanOrEqual(area.top);
      expect(fieldRect.bottom).toBeLessThanOrEqual(area.bottom);
    });
  },
);

it("leaves a form where you scrolled it when the window gets shorter", async () => {
  await page.viewport(390, 600);
  const { field, scrollArea } = await renderForm();
  await field.click();
  scrollArea.scrollTop = 0;

  const heightBefore = scrollArea.clientHeight;
  await page.viewport(390, 500);
  await vi.waitFor(() => expect(scrollArea.clientHeight).toBeLessThan(heightBefore));
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  expect(scrollArea.scrollTop).toBe(0);
});
