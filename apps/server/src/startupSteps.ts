/**
 * How long each part of the server's start took.
 *
 * The desktop app reports one number for a start: from launching this process
 * to its first healthy answer. These steps say where that time went. They ride
 * on that answer (see `http.ts`), because the `server.startup` span only opens
 * after the slow parts are over.
 *
 * One record per process, not a service: the first step is over before any
 * layer exists, and the launcher fills in part of it. The launcher loads this
 * before the compile cache is on, so it must not import Effect;
 * `observability/startupStepTimers.ts` holds the parts that do.
 *
 * @module startupSteps
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import type { DesktopStartupSteps } from "@threadlines/contracts";

export type TimedStep = "databaseMs" | "chatsMs";

export interface StartupSteps {
  /** The server's own code is running: loading it is over. */
  readonly markLoaded: () => void;
  readonly recordStep: (step: TimedStep, durationMs: number) => void;
  readonly setFirstRunOfBuild: (value: boolean) => void;
  readonly setFirstRunSinceReboot: (value: boolean | undefined) => void;
  /** The steps up to the first call, which is the first healthy answer. */
  readonly finish: () => DesktopStartupSteps;
}

/** `now` counts milliseconds from the process starting. */
export function makeStartupSteps(now: () => number): StartupSteps {
  let loadedAt: number | undefined;
  let firstRunOfBuild: boolean | undefined;
  let firstRunSinceReboot: boolean | undefined;
  let finished: DesktopStartupSteps | undefined;
  const steps: Record<TimedStep, number> = { databaseMs: 0, chatsMs: 0 };

  return {
    markLoaded: () => {
      loadedAt ??= now();
    },
    recordStep: (step, durationMs) => {
      steps[step] = Math.max(0, durationMs);
    },
    setFirstRunOfBuild: (value) => {
      firstRunOfBuild = value;
    },
    setFirstRunSinceReboot: (value) => {
      firstRunSinceReboot = value;
    },
    finish: () => {
      if (finished === undefined) {
        const answeredAt = now();
        const loadMs = loadedAt ?? 0;
        finished = {
          loadMs: Math.round(loadMs),
          databaseMs: Math.round(steps.databaseMs),
          chatsMs: Math.round(steps.chatsMs),
          servicesMs: Math.max(
            0,
            Math.round(answeredAt - loadMs - steps.databaseMs - steps.chatsMs),
          ),
          ...(firstRunOfBuild === undefined ? {} : { firstRunOfBuild }),
          ...(firstRunSinceReboot === undefined ? {} : { firstRunSinceReboot }),
        };
      }
      return finished;
    },
  };
}

/** This process's start. */
export const serverStartupSteps = makeStartupSteps(() => performance.now());

/**
 * Whether the database was last written before the computer started. Call it
 * before opening the database. `undefined` when there is no database yet.
 */
export function databaseUntouchedSinceReboot(
  dbPath: string,
  clock: { readonly nowMs: number; readonly uptimeMs: number } = {
    nowMs: Date.now(),
    uptimeMs: NodeOS.uptime() * 1000,
  },
): boolean | undefined {
  let lastWriteMs: number | undefined;
  for (const file of [dbPath, `${dbPath}-wal`]) {
    try {
      lastWriteMs = Math.max(lastWriteMs ?? 0, NodeFS.statSync(file).mtimeMs);
    } catch {
      // Not there.
    }
  }
  return lastWriteMs === undefined ? undefined : lastWriteMs < clock.nowMs - clock.uptimeMs;
}
