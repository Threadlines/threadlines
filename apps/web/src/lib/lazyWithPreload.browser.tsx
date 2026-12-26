import { Suspense, type ComponentType } from "react";
import { expect, it } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { lazyWithPreload } from "./lazyWithPreload";

interface BodyProps {
  readonly name: string;
}

function Body({ name }: BodyProps) {
  return <p>Body for {name}</p>;
}

function bodyArrivingLater() {
  let arrive = () => {};
  const code = new Promise<ComponentType<BodyProps>>((resolve) => {
    arrive = () => resolve(Body);
  });
  return { arrive, lazy: lazyWithPreload(() => code) };
}

it("holds its place until the code arrives, then never shows the fallback again", async () => {
  const { arrive, lazy } = bodyArrivingLater();
  const fallbacks: string[] = [];
  function Fallback({ name }: BodyProps) {
    fallbacks.push(name);
    return <p>Loading {name}</p>;
  }
  const view = (name: string) => (
    <Suspense key={name} fallback={<Fallback name={name} />}>
      <lazy.Component name={name} />
    </Suspense>
  );

  const screen = await render(view("first"));
  await expect.element(screen.getByText("Loading first")).toBeVisible();
  arrive();
  await expect.element(screen.getByText("Body for first")).toBeVisible();

  await screen.rerender(view("second"));
  await expect.element(screen.getByText("Body for second")).toBeVisible();
  expect(fallbacks).not.toContain("second");
  await screen.unmount();
});

it("shows a piece only its opener can ask for once something else fetched the code", async () => {
  const { arrive, lazy } = bodyArrivingLater();
  const screen = await render(<lazy.WhenLoaded name="panel" />);
  expect(screen.container.textContent).toBe("");

  arrive();
  await lazy.preload();
  await expect.element(screen.getByText("Body for panel")).toBeVisible();
  await screen.unmount();
});
