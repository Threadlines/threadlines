import { createElement, lazy, useState, useSyncExternalStore, type ComponentType } from "react";

/**
 * A component whose code is a chunk of its own, so startup never downloads
 * it: React fetches it the first time it renders (under a Suspense boundary),
 * or `preload` fetches it earlier, so the first open can still be instant.
 * A failed preload is forgotten, so the first render fetches again. A failed
 * render is not: React.lazy keeps that error, and the error screen's "Reload
 * app" is the way back. (Swapping in a fresh lazy component on failure would
 * have React's own retry of the render fetch again, and offline that never
 * stops.) Preloading after first paint keeps that window small.
 *
 * Code that is already here renders at once. React.lazy alone would show the
 * Suspense fallback for a moment first, a jump in a menu or a chat row.
 *
 *   const Body = lazyWithPreload(() => import("./DialogBody").then((m) => m.DialogBody));
 *   <Suspense fallback={null}><Body.Component /></Suspense>
 */
export function lazyWithPreload<Props extends object>(load: () => Promise<ComponentType<Props>>) {
  let loading: Promise<ComponentType<Props>> | null = null;
  let loaded: ComponentType<Props> | null = null;
  const listeners = new Set<() => void>();
  const fetchComponent = () =>
    (loading ??= load().then(
      (component) => {
        loaded = component;
        for (const listener of listeners) listener();
        return component;
      },
      (error: unknown) => {
        loading = null;
        throw error;
      },
    ));
  const Fetched = lazy(() => fetchComponent().then((component) => ({ default: component })));
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const readLoaded = () => loaded;

  function Component(props: Props) {
    // Picked once per mount, so the code arriving never remounts what shows.
    const [Body] = useState<ComponentType<Props>>(() => loaded ?? Fetched);
    return createElement(Body, props);
  }

  /** Nothing until something else fetched the code: for a piece only that code can ask for. */
  function WhenLoaded(props: Props) {
    const Body = useSyncExternalStore(subscribe, readLoaded, readLoaded);
    return Body ? createElement(Body, props) : null;
  }

  return {
    Component,
    WhenLoaded,
    /** Fetches the code ahead of the first render; never rejects. */
    preload: (): Promise<void> =>
      fetchComponent().then(
        () => undefined,
        () => undefined,
      ),
  };
}
