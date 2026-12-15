import "../index.css";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { EnvironmentId } from "@threadlines/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { projectFaviconQueryOptions } from "../lib/projectReactQuery";
import { resetTestPage } from "../lib/testPage.browser-harness";
import { ProjectFavicon } from "./ProjectFavicon";
import { InlinePickerTrigger } from "./ui/inline-picker";
import { Menu } from "./ui/menu";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");

async function waitForProductionStyles(): Promise<void> {
  await vi.waitFor(
    () => {
      expect(
        getComputedStyle(document.documentElement).getPropertyValue("--background").trim(),
      ).not.toBe("");
    },
    { timeout: 4_000, interval: 16 },
  );
}

describe("ProjectFavicon", () => {
  afterEach(async () => {
    await resetTestPage();
  });

  it("keeps inline picker baseline and heading height stable when settling to a monogram or image", async () => {
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retryDelay: 60_000,
          staleTime: Infinity,
        },
      },
    });
    const cwd = "/work/alpha";
    const queryKey = projectFaviconQueryOptions({
      environmentId: ENVIRONMENT_ID,
      cwd,
    }).queryKey;

    const screen = await render(
      <QueryClientProvider client={queryClient}>
        <div className="p-4">
          <h2 className="max-w-full text-xl tracking-tight text-foreground" data-testid="heading">
            What's next in{" "}
            <Menu>
              <InlinePickerTrigger data-testid="trigger">
                <ProjectFavicon cwd={cwd} environmentId={ENVIRONMENT_ID} name="Alpha" />
                <span className="min-w-0 truncate">Alpha</span>
              </InlinePickerTrigger>
            </Menu>
            ?
          </h2>
        </div>
      </QueryClientProvider>,
    );

    try {
      await waitForProductionStyles();
      await document.fonts.ready;

      const heading = screen.getByTestId("heading").element();
      const trigger = screen.getByTestId("trigger").element();

      expect(trigger.querySelector("svg")).not.toBeNull();
      const loadingHeadingRect = heading.getBoundingClientRect();
      const loadingTriggerRect = trigger.getBoundingClientRect();

      // Settle to null so ProjectFavicon switches from FolderIcon to ProjectMonogram.
      queryClient.setQueryData(queryKey, null);
      await vi.waitFor(() => {
        expect(trigger.querySelector("svg")).toBeNull();
        expect(trigger.querySelector('[aria-hidden="true"]')?.textContent).toBe("A");
      });

      const monogramHeadingRect = heading.getBoundingClientRect();
      const monogramTriggerRect = trigger.getBoundingClientRect();
      expect(Math.abs(monogramHeadingRect.height - loadingHeadingRect.height)).toBeLessThan(0.5);
      expect(Math.abs(monogramTriggerRect.top - loadingTriggerRect.top)).toBeLessThan(0.5);
      expect(Math.abs(monogramTriggerRect.height - loadingTriggerRect.height)).toBeLessThan(0.5);

      // Also verify settling to an <img> favicon keeps the exact same geometry.
      queryClient.setQueryData(
        queryKey,
        "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14'/%3E",
      );
      await vi.waitFor(() => {
        expect(trigger.querySelector("img")).not.toBeNull();
      });

      const imageHeadingRect = heading.getBoundingClientRect();
      const imageTriggerRect = trigger.getBoundingClientRect();
      expect(Math.abs(imageHeadingRect.height - loadingHeadingRect.height)).toBeLessThan(0.5);
      expect(Math.abs(imageTriggerRect.top - loadingTriggerRect.top)).toBeLessThan(0.5);
      expect(Math.abs(imageTriggerRect.height - loadingTriggerRect.height)).toBeLessThan(0.5);
    } finally {
      await screen.unmount();
      queryClient.clear();
    }
  });
});
