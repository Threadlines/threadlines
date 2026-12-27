import { useLocation } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";

import { readLastVisitedThreadRoute } from "../../lastVisitedThreadRoute";
import { SplashScreen } from "../SplashScreen";
import { SETUP_ROUTE_PATH, useFirstRunSetupGate, useSetupEnvironmentId } from "./firstRunGateState";

/** Longer than this is a problem the app's own frame can explain. */
const COVER_LIMIT_MS = 5_000;

/**
 * Keeps the splash screen up on a launch that is on its way to setup. Whether
 * it is only shows once the computer's threads have loaded, and until setup
 * itself has: without this, a new user first sees an empty app for a second.
 *
 * Someone who has had a thread open here gets the app's frame at once.
 */
export function FirstRunCover() {
  const environmentId = useSetupEnvironmentId();
  const gate = useFirstRunSetupGate(environmentId);
  const headsToSetup = useLocation({
    select: (location) => location.pathname === "/" || location.pathname === SETUP_ROUTE_PATH,
  });
  const isKnownHere = useMemo(
    () => readLastVisitedThreadRoute(environmentId) !== null,
    [environmentId],
  );
  const [isOverdue, setIsOverdue] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setIsOverdue(true), COVER_LIMIT_MS);
    return () => clearTimeout(timer);
  }, []);

  if (environmentId === null || gate === "done" || !headsToSetup || isKnownHere || isOverdue) {
    return null;
  }
  return (
    <div className="fixed inset-0 z-40 bg-surface-solid" data-testid="first-run-cover">
      <SplashScreen />
    </div>
  );
}
