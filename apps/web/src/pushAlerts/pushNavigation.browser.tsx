import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { expect, it } from "vite-plus/test";
import { installPushNavigation } from "./pushNavigation";

it("accepts a notification tap in the same router while its thread loader is pending", async () => {
  const root = createRootRoute();
  let finish!: () => void;
  const loading = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const thread = createRoute({
    getParentRoute: () => root,
    path: "/$environmentId/$threadId",
    loader: ({ params }) => (params.threadId === "thread-b" ? loading : undefined),
  });
  const history = createMemoryHistory({ initialEntries: ["/env-1/thread-a"] });
  const router = createRouter({ routeTree: root.addChildren([thread]), history });
  await router.load();
  const messages = new EventTarget() as ServiceWorkerContainer;
  const dispose = installPushNavigation(messages, (href) => router.navigate({ href }));
  const channel = new MessageChannel();
  try {
    const accepted = new Promise<boolean>((resolve) => {
      channel.port1.addEventListener("message", (event) => resolve(event.data), { once: true });
      channel.port1.start();
    });
    messages.dispatchEvent(
      new MessageEvent("message", {
        data: {
          type: "threadlines:navigate",
          url: new URL("/env-1/thread-b", location.origin).href,
        },
        ports: [channel.port2],
      }),
    );
    expect(await accepted).toBe(true);
    expect(history.location.pathname).toBe("/env-1/thread-b");
    finish();
    await expect.poll(() => router.state.resolvedLocation?.pathname).toBe("/env-1/thread-b");
  } finally {
    finish();
    dispose();
    channel.port1.close();
    channel.port2.close();
    history.destroy();
  }
});
