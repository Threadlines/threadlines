import type { ThreadId } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Scope from "effect/Scope";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { CheckpointReactor } from "../Services/CheckpointReactor.ts";
import { ChildThreadReactor } from "../Services/ChildThreadReactor.ts";
import { GoalWaitReactor } from "../Services/GoalWaitReactor.ts";
import { ProviderCommandReactor } from "../Services/ProviderCommandReactor.ts";
import { ProviderRuntimeIngestionService } from "../Services/ProviderRuntimeIngestion.ts";
import { ThreadDeletionReactor } from "../Services/ThreadDeletionReactor.ts";
import { ThreadDiffStatBaselineReactor } from "../Services/ThreadDiffStatBaselineReactor.ts";
import { VerificationReactor } from "../Services/VerificationReactor.ts";
import { OrchestrationReactor } from "../Services/OrchestrationReactor.ts";
import { makeOrchestrationReactor } from "./OrchestrationReactor.ts";

describe("OrchestrationReactor", () => {
  let runtime: ManagedRuntime.ManagedRuntime<OrchestrationReactor, never> | null = null;

  afterEach(async () => {
    if (runtime) {
      await runtime.dispose();
    }
    runtime = null;
  });

  it("starts provider ingestion, provider command, child thread, goal wait, checkpoint, thread deletion, and diff-stat baseline reactors", async () => {
    const started: string[] = [];

    runtime = ManagedRuntime.make(
      Layer.effect(OrchestrationReactor, makeOrchestrationReactor).pipe(
        Layer.provideMerge(
          Layer.succeed(ProviderRuntimeIngestionService, {
            start: () => {
              started.push("provider-runtime-ingestion");
              return Effect.void;
            },
            drain: Effect.void,
          }),
        ),
        Layer.provideMerge(
          Layer.succeed(ProviderCommandReactor, {
            start: () => {
              started.push("provider-command-reactor");
              return Effect.void;
            },
            drain: Effect.void,
            warmUp: () => Effect.void,
            warmUpStandby: () => Effect.void,
            prepareWorktree: () => Effect.void,
            threadsCutByRestart: Effect.succeed(new Set<ThreadId>()),
            continueTurnsCutByRestart: () => Effect.void,
          }),
        ),
        Layer.provideMerge(
          Layer.succeed(ChildThreadReactor, {
            start: () => {
              started.push("child-thread-reactor");
              return Effect.void;
            },
            cutTurnDealtWith: () => Effect.void,
            drain: Effect.void,
          }),
        ),
        Layer.provideMerge(
          Layer.succeed(GoalWaitReactor, {
            start: () => {
              started.push("goal-wait-reactor");
              return Effect.void;
            },
            drain: Effect.void,
          }),
        ),
        Layer.provideMerge(
          Layer.succeed(CheckpointReactor, {
            start: () => {
              started.push("checkpoint-reactor");
              return Effect.void;
            },
            drain: Effect.void,
          }),
        ),
        Layer.provideMerge(
          Layer.succeed(ThreadDeletionReactor, {
            start: () => {
              started.push("thread-deletion-reactor");
              return Effect.void;
            },
            drain: Effect.void,
          }),
        ),
        Layer.provideMerge(
          Layer.succeed(ThreadDiffStatBaselineReactor, {
            start: () => {
              started.push("thread-diffstat-baseline-reactor");
              return Effect.void;
            },
            drain: Effect.void,
          }),
        ),
        Layer.provideMerge(
          Layer.succeed(VerificationReactor, {
            start: () => {
              started.push("verification-reactor");
              return Effect.void;
            },
            ensureTurnVerified: () => Effect.void,
            drain: Effect.void,
          }),
        ),
      ),
    );

    const reactor = await runtime!.runPromise(Effect.service(OrchestrationReactor));
    const scope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(reactor.start().pipe(Scope.provide(scope)));

    expect(started).toEqual([
      "provider-runtime-ingestion",
      "provider-command-reactor",
      "verification-reactor",
      "child-thread-reactor",
      "goal-wait-reactor",
      "checkpoint-reactor",
      "thread-deletion-reactor",
      "thread-diffstat-baseline-reactor",
    ]);

    await Effect.runPromise(Scope.close(scope, Exit.void));
  });
});
