/**
 * Times each `taskkill` launch, for the log line of a freeze (`StallMonitor.ts`).
 * Windows creates a process on the calling thread, so a slow launch holds the
 * event loop even though `execFile` is asynchronous. Effect launches most of
 * them, to end a command that ran past its time limit, so this listens to
 * Node's own report of every launch instead of wrapping the callers.
 */
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { performance } from "node:perf_hooks";

import { recordSyncOperation } from "@threadlines/shared/syncOperationTracker";
import * as Effect from "effect/Effect";

const LAUNCH_START = "tracing:child_process.spawn:start";
/** A launch reports one of these: `error` when the program could not be started. */
const LAUNCH_FINISHED = ["tracing:child_process.spawn:end", "tracing:child_process.spawn:error"];

const TASKKILL = /(?:^|[\\/])taskkill(?:\.exe)?$/i;

function launchedFile(message: unknown): string {
  const child = (message as { readonly process?: { readonly spawnfile?: unknown } } | undefined)
    ?.process;
  return typeof child?.spawnfile === "string" ? child.spawnfile : "";
}

/**
 * Records the launches until the scope closes. The desktop app's Node reports
 * them; Node 22, which a server installed on its own may run on, does not, and
 * records none.
 */
export const timeTaskkillLaunches = (
  record: (startedAtMonoMs: number) => void = (startedAt) =>
    recordSyncOperation("process.taskkill", startedAt),
) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      // A launch is synchronous, so its two reports always come as a pair.
      let startedAt = 0;
      const onStart = () => {
        startedAt = performance.now();
      };
      const onFinished = (message: unknown) => {
        if (TASKKILL.test(launchedFile(message))) record(startedAt);
      };
      subscribe(LAUNCH_START, onStart);
      for (const name of LAUNCH_FINISHED) subscribe(name, onFinished);
      return { onStart, onFinished };
    }),
    ({ onStart, onFinished }) =>
      Effect.sync(() => {
        unsubscribe(LAUNCH_START, onStart);
        for (const name of LAUNCH_FINISHED) unsubscribe(name, onFinished);
      }),
  );
