import "../../index.css";

import { page } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { resetTestPage } from "../../lib/testPage.browser-harness";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "./select";

async function waitForProductionStyles() {
  await vi.waitFor(() => {
    expect(
      getComputedStyle(document.documentElement).getPropertyValue("--background").trim(),
    ).not.toBe("");
  });
}

const MANY_OPTIONS = Array.from({ length: 24 }, (_, index) => ({
  id: `theme-${index + 1}`,
  name:
    index === 0
      ? "A Very Long Custom Theme Name That Must Truncate Inside The Popover"
      : `Custom Theme ${index + 1}`,
}));

describe("SelectPopup", () => {
  afterEach(async () => {
    await resetTestPage();
  });

  it("clips and scrolls the list inside popupClassName max-h bounds", async () => {
    const screen = await render(
      <div className="p-8">
        <Select defaultValue="theme-1">
          <SelectTrigger aria-label="Dark theme for System" size="sm" className="w-48">
            <SelectValue />
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false} popupClassName="max-h-80 max-w-72">
            <SelectGroup>
              <SelectGroupLabel>Your themes</SelectGroupLabel>
              {MANY_OPTIONS.map((option) => (
                <SelectItem key={option.id} value={option.id}>
                  <span className="flex w-full min-w-0 items-center gap-2">
                    <span className="min-w-0 truncate">{option.name}</span>
                  </span>
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectPopup>
        </Select>
      </div>,
    );

    try {
      await waitForProductionStyles();
      await page.getByRole("combobox", { name: "Dark theme for System" }).click();

      const list = await vi.waitFor(() => {
        const element = document.querySelector<HTMLElement>('[data-slot="select-list"]');
        expect(element).not.toBeNull();
        return element!;
      });
      const surface = list.parentElement;
      expect(surface).not.toBeNull();

      await vi.waitFor(() => {
        const listRect = list.getBoundingClientRect();
        const surfaceRect = surface!.getBoundingClientRect();
        const downArrow = document.querySelector<HTMLElement>(
          '[data-slot="select-scroll-down-arrow"]',
        );

        expect(surfaceRect.height).toBeLessThanOrEqual(321);
        expect(surfaceRect.width).toBeLessThanOrEqual(289);
        expect(listRect.bottom).toBeLessThanOrEqual(surfaceRect.bottom + 0.5);
        expect(listRect.right).toBeLessThanOrEqual(surfaceRect.right + 0.5);
        expect(listRect.height).toBeLessThanOrEqual(surfaceRect.height);
        expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
        expect(downArrow).not.toBeNull();
        expect(downArrow!.getBoundingClientRect().bottom).toBeLessThanOrEqual(
          surfaceRect.bottom + 0.5,
        );
      });

      list.scrollTop = list.scrollHeight;
      list.dispatchEvent(new Event("scroll"));

      await vi.waitFor(() => {
        expect(list.scrollTop).toBeGreaterThan(0);
        expect(document.querySelector('[data-slot="select-scroll-up-arrow"]')).not.toBeNull();
      });
    } finally {
      await screen.unmount();
    }
  });

  it("hugs content height when options are shorter than popupClassName max-h", async () => {
    const screen = await render(
      <div className="p-8">
        <Select defaultValue="theme-1">
          <SelectTrigger aria-label="Light theme for System" size="sm" className="w-48">
            <SelectValue />
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false} popupClassName="max-h-80 max-w-72">
            <SelectItem value="theme-1">Light</SelectItem>
            <SelectItem value="theme-2">Honu Lagoon</SelectItem>
          </SelectPopup>
        </Select>
      </div>,
    );

    try {
      await waitForProductionStyles();
      await page.getByRole("combobox", { name: "Light theme for System" }).click();

      const list = await vi.waitFor(() => {
        const element = document.querySelector<HTMLElement>('[data-slot="select-list"]');
        expect(element).not.toBeNull();
        return element!;
      });
      const surface = list.parentElement!;

      await vi.waitFor(() => {
        const listRect = list.getBoundingClientRect();
        const surfaceRect = surface.getBoundingClientRect();

        expect(listRect.height).toBeGreaterThan(40);
        expect(surfaceRect.height).toBeLessThan(120);
        expect(listRect.bottom).toBeLessThanOrEqual(surfaceRect.bottom + 0.5);
        expect(list.scrollHeight).toBeLessThanOrEqual(list.clientHeight + 1);
      });
    } finally {
      await screen.unmount();
    }
  });

  it("keeps alignItemWithTrigger lists bounded inside the popup surface", async () => {
    const screen = await render(
      <div className="p-8">
        <Select defaultValue="theme-12">
          <SelectTrigger aria-label="Aligned select" size="sm" className="w-48">
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {MANY_OPTIONS.map((option) => (
              <SelectItem key={option.id} value={option.id}>
                {option.name}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>,
    );

    try {
      await waitForProductionStyles();
      await page.getByRole("combobox", { name: "Aligned select" }).click();

      const list = await vi.waitFor(() => {
        const element = document.querySelector<HTMLElement>('[data-slot="select-list"]');
        expect(element).not.toBeNull();
        return element!;
      });
      const surface = list.parentElement!;

      await vi.waitFor(() => {
        const listRect = list.getBoundingClientRect();
        const surfaceRect = surface.getBoundingClientRect();

        expect(listRect.bottom).toBeLessThanOrEqual(surfaceRect.bottom + 0.5);
        expect(listRect.height).toBeLessThanOrEqual(surfaceRect.height);
      });
    } finally {
      await screen.unmount();
    }
  });
});
