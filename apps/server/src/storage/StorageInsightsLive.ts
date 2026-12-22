// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { StorageError, type StorageSnapshot, type StorageSpace } from "@threadlines/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { StorageInsights } from "./StorageInsights.ts";

const failed = (message: string) => new StorageError({ code: "failed", message });

const make = Effect.gen(function* () {
  const readSpace = Effect.gen(function* () {
    const home = NodeOs.homedir();
    const stat = yield* Effect.tryPromise({
      try: () => NodeFs.statfs(home),
      catch: () => failed("Could not read this computer's free space."),
    });
    const root = NodePath.parse(home).root;
    return {
      drives: [
        {
          id: root,
          name: root,
          totalBytes: stat.blocks * stat.bsize,
          freeBytes: stat.bavail * stat.bsize,
          main: true,
        },
      ],
      readAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
    } satisfies StorageSpace;
  });

  const state = yield* SubscriptionRef.make<Omit<StorageSnapshot, "space">>({
    report: null,
    scan: null,
    scanError: null,
    job: null,
    driveOffer: null,
  });

  return StorageInsights.of({
    readSpace,
    subscribe: () =>
      SubscriptionRef.changes(state).pipe(
        Stream.mapEffect((rest) => readSpace.pipe(Effect.map((space) => ({ space, ...rest })))),
      ),
    scan: Effect.fail(failed("Scanning is not ready yet.")),
    cancelScan: Effect.void,
    run: () => Effect.fail(failed("Clearing is not ready yet.")),
    useDrive: () => Effect.fail(failed("Changing drives is not ready yet.")),
  });
});

export const StorageInsightsLive = Layer.effect(StorageInsights, make);
