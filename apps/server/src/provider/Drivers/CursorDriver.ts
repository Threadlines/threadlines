/**
 * CursorDriver — `ProviderDriver` for the Cursor Agent (`cursor-agent acp`) runtime.
 *
 * Most Cursor specifics live in `acp/CursorAcpSupport.ts`; this wires the
 * generic ACP driver to a per-instance descriptor and the Cursor team switch
 * auth flow.
 *
 * @module provider/Drivers/CursorDriver
 */
import type { CursorSettings } from "@threadlines/contracts";

import {
  CURSOR_ACP_DESCRIPTOR,
  invalidateCursorTeamMemory,
  makeCursorAcpDescriptor,
  type CursorTeamMemory,
} from "../acp/CursorAcpSupport.ts";
import { makeAcpProviderDriver, type AcpProviderDriverEnv } from "../acp/AcpProviderDriver.ts";
import type { ProviderDriver } from "../ProviderDriver.ts";
import { makeCursorTeamSwitchFlows } from "./CursorTeamSwitch.ts";

export type CursorDriverEnv = AcpProviderDriverEnv;

const baseCursorDriver = makeAcpProviderDriver(CURSOR_ACP_DESCRIPTOR);

export const CursorDriver: ProviderDriver<CursorSettings, CursorDriverEnv> = {
  driverKind: baseCursorDriver.driverKind,
  metadata: baseCursorDriver.metadata,
  configSchema: baseCursorDriver.configSchema,
  defaultConfig: baseCursorDriver.defaultConfig,
  create: (input) => {
    const teamMemory: CursorTeamMemory = {};
    return makeAcpProviderDriver(makeCursorAcpDescriptor({ teamMemory }), {
      authFlows: ({ settings, environment, spawner, gate, stopSessions }) =>
        makeCursorTeamSwitchFlows({
          settings,
          environment,
          spawner,
          gate,
          stopSessions,
          clearTeamMemory: () => invalidateCursorTeamMemory(teamMemory),
        }),
    }).create(input);
  },
};
