/**
 * Times synchronous Windows process launches for the freeze log. Subscribe
 * once on the server thread to cover both Effect and direct Node callers.
 */
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { win32 } from "node:path";
import { performance } from "node:perf_hooks";

import {
  type ProcessLaunchOperation,
  recordSyncOperation,
} from "@threadlines/shared/syncOperationTracker";
import * as Effect from "effect/Effect";

const LAUNCH_START = "tracing:child_process.spawn:start";
/** A launch reports one of these: `error` when the program could not be started. */
const LAUNCH_FINISHED = ["tracing:child_process.spawn:end", "tracing:child_process.spawn:error"];

/** Match only whole executable names. Keep paths and arguments out of the tracker. */
function launchOperation(file: unknown): ProcessLaunchOperation | undefined {
  if (typeof file !== "string") return undefined;
  switch (
    win32
      .basename(file)
      .toLowerCase()
      .replace(/\.exe$/, "")
  ) {
    case "taskkill":
      return "process.taskkill";
    case "git":
      return "process.git";
    case "chrome":
      return "process.chrome";
    case "chrome-headless-shell":
      return "process.chromeHeadlessShell";
    default:
      return undefined;
  }
}

/** Node sends distinct messages for the same child at launch and completion. */
function launchedChild(message: unknown) {
  const child = (message as { readonly process?: { readonly spawnfile?: unknown } } | undefined)
    ?.process;
  return typeof child === "object" && child !== null ? child : undefined;
}

/** Node 22 lacks these reports. On newer Node versions, listen until the scope closes. */
export const timeProcessLaunches = (
  record: (op: ProcessLaunchOperation, startedAtMonoMs: number) => void = recordSyncOperation,
) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      // Another subscriber can start a nested launch before the first one returns.
      const starts = new WeakMap<object, number>();
      const onStart = (message: unknown) => {
        const child = launchedChild(message);
        if (child) starts.set(child, performance.now());
      };
      const onFinished = (message: unknown) => {
        const child = launchedChild(message);
        if (!child) return;
        const startedAt = starts.get(child);
        if (startedAt === undefined) return;
        starts.delete(child);
        const op = launchOperation(child.spawnfile);
        if (op) record(op, startedAt);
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
