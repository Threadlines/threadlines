/**
 * What happens when a thread comes back to a worktree whose packages were
 * cleared while it was idle (docs/design/storage-page.md, "Coming back to a
 * cleared thread"): setup starts by itself when that is safe, and until the
 * packages are back every turn and check hears that they are gone.
 */
import type { OrchestrationThread } from "@threadlines/contracts";
import { setupProjectScript } from "@threadlines/shared/projectScripts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ServerConfig } from "../config.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { makeClearedWorktrees } from "../vcs/clearedWorktrees.ts";
import { setupHash } from "../vcs/storedWorktrees.ts";
import { holdWorktree } from "../vcs/worktreeGate.ts";
import { ProjectSetupScriptRunner } from "./Services/ProjectSetupScriptRunner.ts";

export const makeClearedPackages = Effect.gen(function* () {
  const config = yield* Effect.serviceOption(ServerConfig);
  const snapshots = yield* ProjectionSnapshotQuery;
  const setupRunner = yield* Effect.serviceOption(ProjectSetupScriptRunner);
  const cleared = Option.isSome(config) ? makeClearedWorktrees(config.value.stateDir) : null;

  /** The packages still missing from the worktree around `folder`, or null. */
  const missing = (folder: string | null | undefined) =>
    cleared === null || !folder
      ? Effect.succeed(null)
      : Effect.tryPromise(() => cleared.missingPackages(folder)).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("could not read what was cleared from a worktree", {
              folder,
              cause,
            }).pipe(Effect.as(null)),
          ),
        );

  /** Setup is running for them already, started by someone else. */
  const claimSetup = (worktreePath: string) =>
    cleared === null
      ? Effect.succeed(false)
      : Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
          Effect.tryPromise(() => cleared.claimSetup(worktreePath, nowMs)).pipe(
            Effect.orElseSucceed(() => false),
          ),
        );

  /**
   * Starts the project's setup script for cleared packages, once per clear, and
   * only the script this checkout ran before. True when it started.
   */
  const startSetup = (
    thread: Pick<OrchestrationThread, "id" | "projectId" | "worktreePath">,
  ): Effect.Effect<boolean> =>
    holdWorktree(
      thread.worktreePath,
      Effect.gen(function* () {
        const gone = yield* missing(thread.worktreePath);
        if (cleared === null || gone === null || Option.isNone(setupRunner)) return false;
        if (!gone.setupRan || gone.setupStartedAtMs !== null) return false;
        const project = Option.getOrUndefined(
          yield* snapshots.getProjectShellById(thread.projectId),
        );
        const script = setupProjectScript(project?.scripts ?? []);
        if (!project || !script || setupHash(script.command) !== gone.setupHash) return false;
        if (!(yield* claimSetup(gone.path))) return false;
        const launched = yield* setupRunner.value
          .runForThread({
            threadId: thread.id,
            projectId: project.id,
            worktreePath: thread.worktreePath!,
            expectedCommand: script.command,
          })
          .pipe(Effect.orElseSucceed(() => null));
        if (launched?.status === "started") return true;
        yield* Effect.tryPromise(() => cleared.releaseSetup(gone.path));
        return false;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("could not start setup for cleared packages", {
            threadId: thread.id,
            cause,
          }).pipe(Effect.as(false)),
        ),
      ),
    );

  return { missing, claimSetup, startSetup };
});
