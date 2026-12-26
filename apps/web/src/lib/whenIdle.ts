/**
 * Runs `callback` once the window has a quiet moment, two seconds from now at
 * the latest: for code startup shouldn't wait on. Safari has no idle callback,
 * so it gets a short delay. Returns a cancel function for effect cleanup.
 */
export function whenIdle(callback: () => void): () => void {
  if (typeof window.requestIdleCallback === "function") {
    const idle = window.requestIdleCallback(() => callback(), { timeout: 2_000 });
    return () => window.cancelIdleCallback(idle);
  }
  const timer = window.setTimeout(callback, 350);
  return () => window.clearTimeout(timer);
}
