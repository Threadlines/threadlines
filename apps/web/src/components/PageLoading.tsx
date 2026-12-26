import { useMatches, useParams, useRouterState } from "@tanstack/react-router";
import type { ReactElement, ReactNode } from "react";

import { resolveThreadRouteTarget } from "../threadRoutes";
import { ChatIndexLoading, ChatLoading } from "./ChatLoading";
import { PageTitlebar } from "./PageTitlebar";
import { SplashScreen } from "./SplashScreen";
import { SidebarInset, useHasSidebar } from "./ui/sidebar";

/**
 * What the router shows in a page's place while the page's own code downloads,
 * as the app opens (router.ts). The thread list beside it already works.
 * Outside the app's frame (setup, pairing) the splash screen stays up instead.
 */
export function PageLoading() {
  const hasSidebar = useHasSidebar();
  const pageRouteId = useMatches({ select: (matches) => matches.at(-1)?.routeId });
  const threadTarget = useParams({
    strict: false,
    select: (params) => resolveThreadRouteTarget(params),
  });

  if (!hasSidebar) {
    return <SplashScreen />;
  }
  if (pageRouteId === "/_chat/") {
    return <ChatIndexLoading />;
  }
  if (threadTarget !== null) {
    return (
      <ChatLoading threadRef={threadTarget.kind === "server" ? threadTarget.threadRef : null} />
    );
  }
  return (
    <SidebarInset className="h-full min-h-0 overflow-hidden overscroll-y-none bg-background text-foreground desktop:h-auto">
      <PageTitlebar />
      <div role="status" aria-label="Loading page" />
    </SidebarInset>
  );
}

/** Keeps index.html's logo up until the router has something to draw: signing in comes first. */
export function SplashUntilFrame({ children }: { readonly children: ReactNode }): ReactElement {
  const isEmpty = useRouterState({ select: (state) => state.matches.length === 0 });
  return (
    <>
      {children}
      {isEmpty ? <SplashScreen /> : null}
    </>
  );
}
