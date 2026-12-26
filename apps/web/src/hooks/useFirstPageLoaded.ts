import { useRouterState } from "@tanstack/react-router";

/**
 * Whether the page the app opened on has loaded. Until then the app's frame is
 * on screen around a loading view (router.ts), and the address names a page the
 * user may still leave without having seen it.
 */
export function useFirstPageLoaded(): boolean {
  return useRouterState({ select: (state) => state.resolvedLocation !== undefined });
}
