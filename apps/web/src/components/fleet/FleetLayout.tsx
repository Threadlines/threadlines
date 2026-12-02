import type { EnvironmentId } from "@threadlines/contracts";
import { Outlet } from "@tanstack/react-router";
import { createContext, useContext, useEffect, useRef } from "react";

import { readComputerLinksClient } from "../../environments/links/computerLinks";
import {
  usePrimaryEnvironmentDescriptor,
  usePrimaryEnvironmentId,
} from "../../environments/primary";
import { subscribeEnvironmentConnections } from "../../environments/runtime";
import { useWsConnectionStatus } from "../../rpc/wsConnectionState";
import { useFleetPageStore } from "./fleetPageStore";
import { type FleetData, useFleetModel } from "./useFleetModel";

const FleetDataContext = createContext<FleetData | null>(null);

/** The Fleet data a Fleet page renders from; only inside FleetLayout. */
export function useFleetData(): FleetData {
  const data = useContext(FleetDataContext);
  if (data === null) throw new Error("useFleetData must be used inside FleetLayout.");
  return data;
}

/**
 * Every Fleet page (All computers, one computer): builds the fleet once, for
 * the page below it and for the list of computers beside the rail.
 */
export function FleetLayout() {
  const data = useFleetModel();
  const publish = useFleetPageStore((state) => state.publish);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryDescriptor = usePrimaryEnvironmentDescriptor();
  const wsPhase = useWsConnectionStatus().phase;
  const reportedVisitRef = useRef<EnvironmentId | null>(null);
  useEffect(() => {
    publish(data);
  }, [data, publish]);
  useEffect(() => () => publish(null), [publish]);
  useEffect(() => {
    if (
      primaryEnvironmentId === null ||
      primaryDescriptor?.capabilities.fleetViewTelemetry !== true ||
      wsPhase !== "connected"
    ) {
      return;
    }
    const report = (): boolean => {
      if (reportedVisitRef.current === primaryEnvironmentId) return true;
      const linksClient = readComputerLinksClient(primaryEnvironmentId);
      if (linksClient === null) return false;
      reportedVisitRef.current = primaryEnvironmentId;
      void linksClient.noteFleetViewed().catch(() => undefined);
      return true;
    };
    if (report()) return;
    return subscribeEnvironmentConnections(() => {
      report();
    });
  }, [primaryEnvironmentId, primaryDescriptor?.capabilities.fleetViewTelemetry, wsPhase]);
  return (
    <FleetDataContext value={data}>
      <Outlet />
    </FleetDataContext>
  );
}
