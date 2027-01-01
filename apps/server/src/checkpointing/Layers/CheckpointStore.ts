/**
 * CheckpointStoreLive - Filesystem checkpoint store adapter layer.
 *
 * Resolves the active VCS driver once per checkpoint operation and delegates
 * checkpoint-specific behavior to the driver's optional checkpoint capability.
 *
 * @module CheckpointStoreLive
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { CheckpointStore, type CheckpointStoreShape } from "../Services/CheckpointStore.ts";
import { VcsUnsupportedOperationError } from "@threadlines/contracts";
import { VcsDriverRegistry } from "../../vcs/VcsDriverRegistry.ts";
import type { VcsCheckpointOps } from "../../vcs/VcsDriver.ts";

const makeCheckpointStore = Effect.gen(function* () {
  const vcsRegistry = yield* VcsDriverRegistry;

  const resolveCheckpoints = Effect.fn("CheckpointStore.resolveCheckpoints")(function* (
    operation: string,
    cwd: string,
  ) {
    const handle = yield* vcsRegistry.resolve({ cwd });
    if (!handle.driver.checkpoints) {
      return yield* new VcsUnsupportedOperationError({
        operation,
        kind: handle.kind,
        detail: `${handle.kind} driver does not implement checkpoint operations.`,
      });
    }
    return handle.driver.checkpoints satisfies VcsCheckpointOps;
  });

  const isGitRepository: CheckpointStoreShape["isGitRepository"] = (cwd) =>
    vcsRegistry.resolve({ cwd }).pipe(
      Effect.map((handle) => handle.driver.checkpoints !== undefined),
      Effect.catch(() => Effect.succeed(false)),
    );

  const captureCheckpoint: CheckpointStoreShape["captureCheckpoint"] = Effect.fn(
    "captureCheckpoint",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints("CheckpointStore.captureCheckpoint", input.cwd);
    return yield* checkpoints.captureCheckpoint(input);
  });

  const stageCheckpoint: NonNullable<CheckpointStoreShape["stageCheckpoint"]> = Effect.fn(
    "stageCheckpoint",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints("CheckpointStore.stageCheckpoint", input.cwd);
    if (!checkpoints.stageCheckpoint) {
      return yield* new VcsUnsupportedOperationError({
        operation: "CheckpointStore.stageCheckpoint",
        kind: "unknown",
        detail: "Driver does not support staged checkpoint capture.",
      });
    }
    return yield* checkpoints.stageCheckpoint(input);
  });

  const resolveHeadCommit: NonNullable<CheckpointStoreShape["resolveHeadCommit"]> = Effect.fn(
    "resolveHeadCommit",
  )(function* (cwd) {
    const checkpoints = yield* resolveCheckpoints("CheckpointStore.resolveHeadCommit", cwd);
    if (!checkpoints.resolveHeadCommit) {
      return yield* new VcsUnsupportedOperationError({
        operation: "CheckpointStore.resolveHeadCommit",
        kind: "unknown",
        detail: "Driver does not support resolving HEAD commit.",
      });
    }
    return yield* checkpoints.resolveHeadCommit(cwd);
  });

  const publishCheckpointRefs: NonNullable<CheckpointStoreShape["publishCheckpointRefs"]> =
    Effect.fn("publishCheckpointRefs")(function* (input) {
      const checkpoints = yield* resolveCheckpoints(
        "CheckpointStore.publishCheckpointRefs",
        input.cwd,
      );
      if (!checkpoints.publishCheckpointRefs) {
        return yield* new VcsUnsupportedOperationError({
          operation: "CheckpointStore.publishCheckpointRefs",
          kind: "unknown",
          detail: "Driver does not support publishing staged checkpoint refs.",
        });
      }
      return yield* checkpoints.publishCheckpointRefs(input);
    });

  const warmScratchIndex: NonNullable<CheckpointStoreShape["warmScratchIndex"]> = Effect.fn(
    "warmScratchIndex",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints("CheckpointStore.warmScratchIndex", input.cwd);
    if (!checkpoints.warmScratchIndex) {
      return;
    }
    return yield* checkpoints.warmScratchIndex(input);
  });

  const hasCheckpointRef: CheckpointStoreShape["hasCheckpointRef"] = Effect.fn("hasCheckpointRef")(
    function* (input) {
      const checkpoints = yield* resolveCheckpoints("CheckpointStore.hasCheckpointRef", input.cwd);
      return yield* checkpoints.hasCheckpointRef(input);
    },
  );

  const hasCheckpointRefs: NonNullable<CheckpointStoreShape["hasCheckpointRefs"]> = Effect.fn(
    "hasCheckpointRefs",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints("CheckpointStore.hasCheckpointRefs", input.cwd);
    if (checkpoints.hasCheckpointRefs) {
      return yield* checkpoints.hasCheckpointRefs(input);
    }
    const entries = yield* Effect.forEach(
      input.checkpointRefs,
      (checkpointRef) =>
        checkpoints
          .hasCheckpointRef({ cwd: input.cwd, checkpointRef })
          .pipe(Effect.map((exists) => [checkpointRef, exists] as const)),
      { concurrency: "unbounded" },
    );
    return new Map(entries);
  });

  const restoreCheckpoint: CheckpointStoreShape["restoreCheckpoint"] = Effect.fn(
    "restoreCheckpoint",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints("CheckpointStore.restoreCheckpoint", input.cwd);
    return yield* checkpoints.restoreCheckpoint(input);
  });

  const resolveCheckpointCommit: CheckpointStoreShape["resolveCheckpointCommit"] = Effect.fn(
    "resolveCheckpointCommit",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(
      "CheckpointStore.resolveCheckpointCommit",
      input.cwd,
    );
    return yield* checkpoints.resolveCheckpointCommit(input);
  });

  const checkpointCheckouts: CheckpointStoreShape["checkpointCheckouts"] = Effect.fn(
    "checkpointCheckouts",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints("CheckpointStore.checkpointCheckouts", input.cwd);
    return yield* checkpoints.checkpointCheckouts(input);
  });

  const diffCheckpoints: CheckpointStoreShape["diffCheckpoints"] = Effect.fn("diffCheckpoints")(
    function* (input) {
      const checkpoints = yield* resolveCheckpoints("CheckpointStore.diffCheckpoints", input.cwd);
      return yield* checkpoints.diffCheckpoints(input);
    },
  );

  const listHeadMovementPaths: CheckpointStoreShape["listHeadMovementPaths"] = Effect.fn(
    "listHeadMovementPaths",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(
      "CheckpointStore.listHeadMovementPaths",
      input.cwd,
    );
    return yield* checkpoints.listHeadMovementPaths(input);
  });

  const diffCheckpointAgainstHead: CheckpointStoreShape["diffCheckpointAgainstHead"] = Effect.fn(
    "diffCheckpointAgainstHead",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(
      "CheckpointStore.diffCheckpointAgainstHead",
      input.cwd,
    );
    return yield* checkpoints.diffCheckpointAgainstHead(input);
  });

  const diffCheckpointEntries: CheckpointStoreShape["diffCheckpointEntries"] = Effect.fn(
    "diffCheckpointEntries",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(
      "CheckpointStore.diffCheckpointEntries",
      input.cwd,
    );
    return yield* checkpoints.diffCheckpointEntries(input);
  });

  const listCheckpointRenames: CheckpointStoreShape["listCheckpointRenames"] = Effect.fn(
    "listCheckpointRenames",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(
      "CheckpointStore.listCheckpointRenames",
      input.cwd,
    );
    return yield* checkpoints.listCheckpointRenames(input);
  });

  const hashWorktreePaths: CheckpointStoreShape["hashWorktreePaths"] = Effect.fn(
    "hashWorktreePaths",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints("CheckpointStore.hashWorktreePaths", input.cwd);
    return yield* checkpoints.hashWorktreePaths(input);
  });

  const unstageRevertedPaths: CheckpointStoreShape["unstageRevertedPaths"] = Effect.fn(
    "unstageRevertedPaths",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(
      "CheckpointStore.unstageRevertedPaths",
      input.cwd,
    );
    return checkpoints.unstageRevertedPaths
      ? yield* checkpoints.unstageRevertedPaths(input)
      : { unstaged: [], staged: [] };
  });

  const restoreCheckpointPaths: CheckpointStoreShape["restoreCheckpointPaths"] = Effect.fn(
    "restoreCheckpointPaths",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(
      "CheckpointStore.restoreCheckpointPaths",
      input.cwd,
    );
    return yield* checkpoints.restoreCheckpointPaths(input);
  });

  const restoreCheckpointFileEdits: CheckpointStoreShape["restoreCheckpointFileEdits"] = Effect.fn(
    "restoreCheckpointFileEdits",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(
      "CheckpointStore.restoreCheckpointFileEdits",
      input.cwd,
    );
    return yield* checkpoints.restoreCheckpointFileEdits(input);
  });

  const deleteCheckpointRefs: CheckpointStoreShape["deleteCheckpointRefs"] = Effect.fn(
    "deleteCheckpointRefs",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(
      "CheckpointStore.deleteCheckpointRefs",
      input.cwd,
    );
    return yield* checkpoints.deleteCheckpointRefs(input);
  });

  const readRevisionFile: CheckpointStoreShape["readRevisionFile"] = Effect.fn("readRevisionFile")(
    function* (input) {
      const checkpoints = yield* resolveCheckpoints("CheckpointStore.readRevisionFile", input.cwd);
      return yield* checkpoints.readRevisionFile(input);
    },
  );

  return {
    isGitRepository,
    captureCheckpoint,
    stageCheckpoint,
    resolveHeadCommit,
    publishCheckpointRefs,
    warmScratchIndex,
    hasCheckpointRef,
    hasCheckpointRefs,
    restoreCheckpoint,
    resolveCheckpointCommit,
    checkpointCheckouts,
    diffCheckpoints,
    listHeadMovementPaths,
    diffCheckpointAgainstHead,
    diffCheckpointEntries,
    listCheckpointRenames,
    hashWorktreePaths,
    unstageRevertedPaths,
    restoreCheckpointPaths,
    restoreCheckpointFileEdits,
    deleteCheckpointRefs,
    readRevisionFile,
  } satisfies CheckpointStoreShape;
});

export const CheckpointStoreLive = Layer.effect(CheckpointStore, makeCheckpointStore);
