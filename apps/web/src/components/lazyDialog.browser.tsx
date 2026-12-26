import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { type ComponentType, useState } from "react";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";

import { lazyDialog } from "./lazyDialog";

interface DialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

function Dialog({ open }: DialogProps) {
  return open ? <p>The dialog</p> : <p>The closed dialog</p>;
}

/** A page with a dialog whose code arrives, or fails, when the test says. */
async function pageWithSlowDialog() {
  let arrive = () => {};
  let fail = () => {};
  const code = new Promise<ComponentType<DialogProps>>((resolve, reject) => {
    arrive = () => resolve(Dialog);
    fail = () => reject(new Error("offline"));
  });
  const LazyDialog = lazyDialog(() => code).Component;
  function Page() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          {open ? "Opening" : "Open"}
        </button>
        <LazyDialog open={open} onOpenChange={setOpen} />
      </>
    );
  }
  const router = createRouter({
    routeTree: createRootRoute({ component: Page }),
    history: createMemoryHistory({ initialEntries: ["/one-project"] }),
  });
  const screen = await render(<RouterProvider router={router} />);
  await screen.getByRole("button", { name: "Open" }).click();
  await expect.element(screen.getByRole("button", { name: "Opening" })).toBeVisible();
  return { screen, router, arrive, fail };
}

it("drops a dialog when you go somewhere else before its code arrives", async () => {
  const { screen, router, arrive } = await pageWithSlowDialog();
  router.history.push("/another-project");
  await expect.element(screen.getByRole("button", { name: "Open", exact: true })).toBeVisible();

  arrive();
  // Asked for again, it opens here.
  await screen.getByRole("button", { name: "Open", exact: true }).click();
  await expect.element(screen.getByText("The dialog")).toBeVisible();
  await screen.unmount();
});

it("keeps the page when a dialog you cancelled fails to download", async () => {
  const { screen, fail } = await pageWithSlowDialog();
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByRole("button", { name: "Open", exact: true })).toBeVisible();

  fail();
  // React can hold a failed download back for a moment before it shows.
  await new Promise((resolve) => setTimeout(resolve, 600));
  await expect.element(screen.getByRole("button", { name: "Open", exact: true })).toBeVisible();
  await screen.unmount();
});
