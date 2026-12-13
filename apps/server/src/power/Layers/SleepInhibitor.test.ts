import {
  EventId,
  ProviderDriverKind,
  type ProviderRuntimeEvent,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  makeDesktopBridgeSleepAssertionHolder,
  makeSleepInhibitionController,
  type SleepAssertionHolder,
} from "./SleepInhibitor.ts";
import type { SleepInhibitionInput } from "../sleepInhibitionState.ts";

const NOW = "2026-01-01T00:00:00.000Z";

const turnStarted = (threadId: string): SleepInhibitionInput => ({
  kind: "runtime-event",
  event: {
    type: "turn.started",
    eventId: EventId.make(`evt-start-${threadId}`),
    provider: ProviderDriverKind.make("codex"),
    threadId: ThreadId.make(threadId),
    createdAt: NOW,
    turnId: TurnId.make(`turn-${threadId}`),
    payload: {},
  } satisfies ProviderRuntimeEvent,
});

const turnCompleted = (threadId: string): SleepInhibitionInput => ({
  kind: "runtime-event",
  event: {
    type: "turn.completed",
    eventId: EventId.make(`evt-complete-${threadId}`),
    provider: ProviderDriverKind.make("codex"),
    threadId: ThreadId.make(threadId),
    createdAt: NOW,
    turnId: TurnId.make(`turn-${threadId}`),
    payload: { state: "completed" },
  } satisfies ProviderRuntimeEvent,
});

function makeRecordingHolder() {
  const calls: Array<"engage" | "release"> = [];
  const holder: SleepAssertionHolder = {
    engage: Effect.sync(() => {
      calls.push("engage");
    }),
    release: Effect.sync(() => {
      calls.push("release");
    }),
  };
  return { holder, calls };
}

/** Lets this many minutes pass on the test clock between inputs. */
type ControllerStep = SleepInhibitionInput | { readonly minutes: number };

const runController = (
  steps: ReadonlyArray<ControllerStep>,
  options: { readonly shutdown?: boolean } = {},
) => {
  const { holder, calls } = makeRecordingHolder();
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const controller = yield* makeSleepInhibitionController(holder, {
          releaseGrace: "5 minutes",
        });
        for (const step of steps) {
          if ("minutes" in step) {
            yield* TestClock.adjust(`${step.minutes} minutes`);
            yield* Effect.yieldNow;
          } else {
            yield* controller.handle(step);
          }
        }
        if (options.shutdown) {
          yield* controller.shutdown;
        }
        return [...calls];
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );
};

describe("makeSleepInhibitionController", () => {
  it("engages on the first active turn and releases a while after the last one", async () => {
    const turns = [
      turnStarted("thread-1"),
      turnStarted("thread-2"),
      turnCompleted("thread-1"),
      turnCompleted("thread-2"),
    ];
    expect(await runController([...turns, { minutes: 4 }])).toEqual(["engage"]);
    expect(await runController([...turns, { minutes: 5 }])).toEqual(["engage", "release"]);
  });

  // Each engage starts a helper process; a conversation's turns share one.
  it("keeps the assertion between turns that follow each other", async () => {
    const calls = await runController([
      turnStarted("thread-1"),
      turnCompleted("thread-1"),
      { minutes: 3 },
      turnStarted("thread-1"),
      turnCompleted("thread-1"),
      { minutes: 3 },
      { minutes: 3 },
    ]);
    expect(calls).toEqual(["engage", "release"]);
  });

  it("releases immediately when the setting is disabled mid-turn and re-engages on enable", async () => {
    const calls = await runController([
      turnStarted("thread-1"),
      { kind: "settings", enabled: false },
      { kind: "settings", enabled: true },
    ]);
    expect(calls).toEqual(["engage", "release", "engage"]);
  });

  it("never engages while disabled", async () => {
    const calls = await runController([
      { kind: "settings", enabled: false },
      turnStarted("thread-1"),
      turnCompleted("thread-1"),
    ]);
    expect(calls).toEqual([]);
  });

  it("releases a held assertion on shutdown exactly once", async () => {
    const held = await runController([turnStarted("thread-1")], { shutdown: true });
    expect(held).toEqual(["engage", "release"]);

    const idle = await runController([turnStarted("thread-1"), turnCompleted("thread-1")], {
      shutdown: true,
    });
    expect(idle).toEqual(["engage", "release"]);
  });
});

describe("makeDesktopBridgeSleepAssertionHolder", () => {
  type BridgeRequest = {
    readonly url: string;
    readonly authorization: string | null;
    readonly body: Record<string, unknown>;
  };

  function makeMockBridgeFetch(
    handler: (
      request: BridgeRequest,
    ) => Promise<{ readonly status?: number; readonly json: Record<string, unknown> }>,
  ) {
    const requests: BridgeRequest[] = [];
    const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      const body =
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      const request: BridgeRequest = {
        url: String(input),
        authorization: headers.get("authorization"),
        body,
      };
      requests.push(request);
      const reply = await handler(request);
      return new Response(JSON.stringify(reply.json), {
        status: reply.status ?? 200,
        headers: { "content-type": "application/json" },
      });
    };
    return { fetchImpl, requests };
  }

  it("engages, renews on schedule, and releases through the desktop bridge without using fallback", async () => {
    const fallback = makeRecordingHolder();
    const { fetchImpl, requests } = makeMockBridgeFetch(async (req) => ({
      json: { ok: true, result: { supported: true, active: req.body.active } },
    }));

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const holder = yield* makeDesktopBridgeSleepAssertionHolder({
            url: "http://127.0.0.1:43123",
            token: "secret-token",
            desktopLaunchId: "launch-42",
            fallback: fallback.holder,
            leaseMs: 90_000,
            renewIntervalMs: 30_000,
            fetchImpl,
          });

          yield* holder.engage;
          expect(requests).toHaveLength(1);
          expect(requests[0]).toEqual({
            url: "http://127.0.0.1:43123/v1/power/sleep-inhibition",
            authorization: "Bearer secret-token",
            body: { active: true, ttlMs: 90_000, desktopLaunchId: "launch-42" },
          });

          // Advance across two renewal intervals (each sleep schedules the next).
          yield* TestClock.adjust("31 seconds");
          yield* Effect.yieldNow;
          yield* TestClock.adjust("31 seconds");
          yield* Effect.yieldNow;
          expect(requests).toHaveLength(3);
          expect(requests[1]!.body).toEqual({
            active: true,
            ttlMs: 90_000,
            desktopLaunchId: "launch-42",
          });
          expect(requests[2]!.body).toEqual({
            active: true,
            ttlMs: 90_000,
            desktopLaunchId: "launch-42",
          });

          // Release stops renewals and notifies desktop once.
          yield* holder.release;
          expect(requests).toHaveLength(4);
          expect(requests[3]!.body).toEqual({
            active: false,
            desktopLaunchId: "launch-42",
          });

          yield* TestClock.adjust("120 seconds");
          yield* Effect.yieldNow;
          expect(requests).toHaveLength(4);
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );

    expect(fallback.calls).toEqual([]);
  });

  it("falls back to the platform holder when desktop engage fails and sends a best-effort release", async () => {
    const fallback = makeRecordingHolder();
    const { fetchImpl, requests } = makeMockBridgeFetch(async (req) => {
      if (req.body.active === true) {
        throw new Error("socket closed before response");
      }
      return { json: { ok: true, result: { supported: true, active: false } } };
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const holder = yield* makeDesktopBridgeSleepAssertionHolder({
            url: "http://127.0.0.1:43123",
            token: "secret-token",
            desktopLaunchId: "launch-fallback",
            fallback: fallback.holder,
            fetchImpl,
          });

          yield* holder.engage;
          expect(fallback.calls).toEqual(["engage"]);
          expect(requests.map((r) => r.body.active)).toEqual([true, false]);

          yield* holder.release;
          expect(fallback.calls).toEqual(["engage", "release"]);
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );
  });

  it("fails over to the platform holder if a periodic lease renewal fails mid-turn", async () => {
    const fallback = makeRecordingHolder();
    let engageCalls = 0;
    const { fetchImpl, requests } = makeMockBridgeFetch(async (req) => {
      if (req.body.active === true) {
        engageCalls += 1;
        if (engageCalls === 1) {
          return { json: { ok: true, result: { supported: true, active: true } } };
        }
        return { json: { ok: true, result: { supported: false, active: false } } };
      }
      return { json: { ok: true, result: { supported: true, active: false } } };
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const holder = yield* makeDesktopBridgeSleepAssertionHolder({
            url: "http://127.0.0.1:43123",
            token: "secret-token",
            desktopLaunchId: "launch-renew-fail",
            fallback: fallback.holder,
            leaseMs: 90_000,
            renewIntervalMs: 30_000,
            fetchImpl,
          });

          yield* holder.engage;
          expect(fallback.calls).toEqual([]);

          yield* TestClock.adjust("31 seconds");
          yield* Effect.yieldNow;
          expect(fallback.calls).toEqual(["engage"]);
          // Engage -> failed renewal -> best-effort release.
          expect(requests.map((r) => r.body.active)).toEqual([true, true, false]);

          yield* holder.release;
          expect(fallback.calls).toEqual(["engage", "release"]);
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );
  });
});
