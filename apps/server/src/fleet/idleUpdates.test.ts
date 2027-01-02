import { assert, it } from "@effect/vitest";
import { AuthSessionId } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import { IdleUpdates, IdleJob } from "./idleUpdates.ts";

const owner = { sessionId: AuthSessionId.make("owner"), role: "owner" } as const;
const phone = { sessionId: AuthSessionId.make("phone"), role: "client" } as const;
const other = { ...phone, sessionId: AuthSessionId.make("tablet") };
const request = {
  action: "schedule",
  hours: 1,
  target: { kind: "app", offerId: "offer", currentVersion: "1", version: "2" },
} as const;

it("requires 30 quiet seconds even across work between checks and sleep", () => {
  let now = 0;
  const job = new IdleJob(phone, request.target, 1, () => now);
  const sample = (at: number, revision: number | null) => {
    now = at * 1000;
    return job.quiet(revision);
  };
  assert.isFalse(sample(0, 1));
  assert.isFalse(sample(20, 1));
  assert.isFalse(sample(30, 2));
  assert.isFalse(sample(50, 2));
  assert.isFalse(sample(60, null));
  assert.isFalse(sample(70, 2));
  assert.isFalse(sample(100, 2));
  assert.isFalse(sample(119, 2));
  assert.isTrue(sample(130, 2));
  assert.isTrue(job.startDownload());
  assert.isFalse(job.startDownload());
  job.downloadReady();
  assert.equal(job.phase, "waiting");
  assert.isFalse(job.startDownload());
  now = 3_600_000;
  assert.isFalse(job.claim());
  assert.equal(job.phase, "expired");
});

it.effect("lets only the requester or owner cancel and closes the race with an install", () =>
  Effect.gen(function* () {
    const slots = new IdleUpdates(() => 0);
    let started = false;
    slots.schedule(phone, request, (job) =>
      Effect.sync(() => {
        assert.isTrue(slots.cancel(owner, job.requestId));
        started = job.claim();
      }),
    );
    const id = slots.status(phone).idleUpdate!.requestId;
    assert.isFalse(slots.status(other).idleUpdate!.canCancel);
    assert.isFalse(slots.cancel(other, id));
    assert.isNotNull(slots.schedule(owner, request, () => Effect.void));
    yield* slots.tick;
    assert.isFalse(started);
    assert.isFalse(slots.active);
    slots.schedule(phone, request, (job) =>
      Effect.sync(() => {
        assert.isTrue(job.claim());
        assert.isFalse(job.claim());
        assert.isFalse(slots.cancel(owner, job.requestId));
        job.finish("updated");
      }),
    );
    assert.isFalse(slots.cancel(phone, id));
    yield* slots.tick;
    assert.equal(slots.status(phone).idleUpdate?.phase, "updated");
  }),
);

it.effect("never dispatches a revoked or expired request or replays it after a new boot", () =>
  Effect.gen(function* () {
    let now = 0;
    const slots = new IdleUpdates(() => now);
    let runs = 0;
    const poll = () =>
      Effect.sync(() => {
        runs++;
      });
    slots.schedule(phone, request, poll);
    slots.revoke(phone.sessionId);
    yield* slots.tick;
    assert.equal(slots.status(owner).idleUpdate?.phase, "revoked");
    slots.schedule(phone, request, poll);
    assert.isTrue(slots.cancel(phone, slots.status(phone).idleUpdate!.requestId));
    slots.schedule(phone, request, poll);
    assert.deepStrictEqual(slots.takeEnded(), [
      { target: "app", outcome: "revoked" },
      { target: "app", outcome: "canceled" },
    ]);
    now = 3_600_000;
    yield* slots.tick;
    assert.equal(slots.status(owner).idleUpdate?.phase, "expired");
    // Counted once each, however often it is asked.
    assert.deepStrictEqual(slots.takeEnded(), [{ target: "app", outcome: "expired" }]);
    assert.deepStrictEqual(slots.takeEnded(), []);
    slots.schedule(phone, request, poll);
    // Canceled with analytics turned off: never counted, also once it's on again.
    let counting = false;
    const quiet = new IdleUpdates(
      () => now,
      () => counting,
    );
    quiet.schedule(phone, request, poll);
    quiet.cancel(phone, quiet.status(phone).idleUpdate!.requestId);
    counting = true;
    assert.deepStrictEqual(quiet.takeEnded(), []);
    const next = new IdleUpdates(() => now);
    yield* next.tick;
    assert.isFalse(next.active);
    assert.equal(runs, 0);
  }),
);
