import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { onTestFinished, vi } from "vite-plus/test";

import { serverStartupSteps } from "../startupSteps.ts";
import { timeStartupLayer } from "./startupStepTimers.ts";

class Database extends Context.Service<Database, { readonly id: number }>()(
  "threadlines/test/startupStepTimers/Database",
) {}

it.effect("times a layer once when several layers depend on it", () =>
  Effect.gen(function* () {
    const recordStep = vi.spyOn(serverStartupSteps, "recordStep");
    onTestFinished(() => recordStep.mockRestore());
    let opened = 0;
    const database = Layer.effect(
      Database,
      Effect.sync(() => Database.of({ id: (opened += 1) })),
    ).pipe(timeStartupLayer("databaseMs"));
    const consumer = () => Layer.effectDiscard(Database).pipe(Layer.provide(database));

    yield* Layer.build(Layer.mergeAll(consumer(), consumer(), consumer())).pipe(Effect.scoped);

    assert.equal(opened, 1);
    assert.equal(recordStep.mock.calls.length, 1);
    assert.equal(recordStep.mock.calls[0]?.[0], "databaseMs");
  }),
);
