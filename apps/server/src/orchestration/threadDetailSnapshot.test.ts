/**
 * Which sequence a thread's detail is labeled with: the service's own where it
 * reads both as of one commit, the one from just before the thread otherwise.
 */
import { assert, describe, it } from "@effect/vitest";
import { type OrchestrationThread, ThreadId } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ProjectionSnapshotQueryShape } from "./Services/ProjectionSnapshotQuery.ts";
import { readThreadDetailSnapshot } from "./threadDetailSnapshot.ts";

const THREAD = ThreadId.make("thread-1");
// The reads pass a thread through untouched, so its id alone stands for it.
const DETAIL = { id: THREAD } as OrchestrationThread;

/** A service with the two separate reads, where an event is committed while `thread` is read. */
const twoReads = (thread: Option.Option<OrchestrationThread>) => {
  let sequence = 4;
  return {
    getSnapshotSequence: () => Effect.sync(() => ({ snapshotSequence: sequence })),
    getThreadDetailById: () =>
      Effect.sync(() => {
        sequence += 1;
        return thread;
      }),
  } satisfies Pick<ProjectionSnapshotQueryShape, "getSnapshotSequence" | "getThreadDetailById">;
};

// Each case: a service, and what a read of THREAD through it must give (null: no snapshot).
const cases: ReadonlyArray<{
  readonly name: string;
  readonly snapshots: Parameters<typeof readThreadDetailSnapshot>[0];
  readonly expected: { readonly snapshotSequence: number; readonly thread: unknown } | null;
}> = [
  {
    name: "labels a thread read in two reads with the sequence from before it",
    snapshots: twoReads(Option.some(DETAIL)),
    expected: { snapshotSequence: 4, thread: DETAIL },
  },
  {
    name: "has no snapshot of a thread that is not there",
    snapshots: twoReads(Option.none()),
    expected: null,
  },
  {
    name: "answers with the service's own read where it has one",
    snapshots: {
      ...twoReads(Option.some(DETAIL)),
      getThreadDetailSnapshot: () =>
        Effect.succeed(Option.some({ snapshotSequence: 9, thread: DETAIL })),
    },
    expected: { snapshotSequence: 9, thread: DETAIL },
  },
];

describe("a thread's detail snapshot", () => {
  it.effect.each(cases)("$name", ({ snapshots, expected }) =>
    Effect.gen(function* () {
      const snapshot = yield* readThreadDetailSnapshot(snapshots, THREAD);

      assert.deepEqual(Option.getOrNull(snapshot), expected);
    }),
  );
});
