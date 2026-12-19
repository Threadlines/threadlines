/** Receive notification taps even while the initial route is still loading. */
export function installPushNavigation(
  worker: ServiceWorkerContainer,
  navigate: (href: string) => Promise<void>,
) {
  let cancelPending: (() => void) | undefined;
  let generation = 0;
  const onMessage = (event: MessageEvent) => {
    const data = event.data;
    if (data?.type !== "threadlines:navigate" || typeof data.url !== "string") return;
    const reply = (accepted: boolean) => event.ports[0]?.postMessage(accepted);
    let url: URL;
    try {
      url = new URL(data.url, window.location.origin);
    } catch {
      reply(false);
      return;
    }
    if (url.origin !== window.location.origin || url.pathname.startsWith("//")) {
      reply(false);
      return;
    }
    const expiresAt = typeof data.expiresAt === "number" ? data.expiresAt : Date.now() + 1500;
    // Don't dispatch a stale tap after the worker has moved on to another window.
    if (Date.now() >= expiresAt) return;
    cancelPending?.();
    const tap = ++generation;
    const accept = () => {
      if (data.requireVisible && document.visibilityState !== "visible") return;
      cancelPending?.();
      if (Date.now() >= expiresAt) return;
      const before = window.location.href;
      try {
        const navigation = navigate(`${url.pathname}${url.search}${url.hash}`);
        // A route loader may take seconds. Own any later rejection here so
        // the worker can release the gesture immediately on acceptance.
        void navigation.catch(() => {
          if (generation === tap && window.location.href === before && before !== url.href) {
            window.location.assign(url.href);
          }
        });
        reply(true);
      } catch {
        reply(false);
      }
    };
    if (data.requireVisible && document.visibilityState !== "visible") {
      const timer = setTimeout(() => cancelPending?.(), expiresAt - Date.now());
      cancelPending = () => {
        clearTimeout(timer);
        document.removeEventListener("visibilitychange", accept);
        cancelPending = undefined;
      };
      document.addEventListener("visibilitychange", accept);
    } else {
      accept();
    }
  };
  worker.addEventListener("message", onMessage);
  worker.startMessages?.();
  return () => {
    generation++;
    cancelPending?.();
    worker.removeEventListener("message", onMessage);
  };
}
