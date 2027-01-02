/**
 * CheckpointStoreStub - Test double factory for CheckpointStoreShape.
 *
 * Provides benign defaults for every checkpoint operation so tests only
 * declare the behaviors they exercise and new service methods do not break
 * unrelated suites.
 *
 * @module CheckpointStoreStub
 */
import * as Effect from "effect/Effect";

import type { CheckpointStoreShape } from "../Services/CheckpointStore.ts";

export function makeCheckpointStoreStub(
  overrides: Partial<CheckpointStoreShape> = {},
): CheckpointStoreShape {
  return {
    isGitRepository: () => Effect.succeed(true),
    captureCheckpoint: () => Effect.void,
    hasCheckpointRef: () => Effect.succeed(false),
    restoreCheckpoint: () => Effect.succeed(true),
    resolveCheckpointCommit: () => Effect.succeed(null),
    checkpointCheckouts: (input) => Effect.succeed(input.checkpointRefs.map(() => "here" as const)),
    diffCheckpoints: () => Effect.succeed(""),
    listHeadMovementPaths: () => Effect.succeed([]),
    diffCheckpointAgainstHead: () => Effect.succeed(null),
    diffCheckpointEntries: () => Effect.succeed([]),
    listCheckpointRenames: () => Effect.succeed([]),
    hashWorktreePaths: () => Effect.succeed([]),
    unstageRevertedPaths: () => Effect.succeed({ unstaged: [], staged: [] }),
    restoreCheckpointPaths: () => Effect.void,
    restoreCheckpointFileEdits: () => Effect.succeed(false),
    deleteCheckpointRefs: () => Effect.void,
    readRevisionFile: () => Effect.succeed({ kind: "missing" as const }),
    ...overrides,
  };
}
