/**
 * WorktreeCleanupScripts - runs a project's cleanup script in a worktree that is
 * about to be deleted, for example to stop the database it started.
 *
 * What the script does can't be undone, so it runs only once nothing is left
 * that would refuse the deletion. It can take minutes, so the repository isn't
 * locked meanwhile, and everything is checked again after it.
 *
 * @module WorktreeCleanupScripts
 */
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import {
  GitCommandError,
  type ProjectId,
  ProjectScript,
  type VcsWorktreeInUseError,
} from "@threadlines/contracts";
import { areFilesystemPathsEqual } from "@threadlines/shared/path";
import { cleanupProjectScript, projectScriptRuntimeEnv } from "@threadlines/shared/projectScripts";
import { isWorkspacePathAtOrInside } from "@threadlines/shared/worktreeUsage";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { makeKeyedLock } from "../links/keyedLock.ts";
import { VerificationRunner } from "../verification/VerificationRunner.ts";
import { findLinkedWorktree } from "../worktreePorts/linkedWorktree.ts";
import { WorktreePorts } from "../worktreePorts/WorktreePorts.ts";

const SCRIPT_TIMEOUT_SECONDS = 120;
/** How long automatic cleanup leaves a worktree alone after its script failed. */
const FAILED_SCRIPT_PAUSE_MS = 24 * 60 * 60 * 1_000;
/** File times can be a little off from the clock. */
const FILE_TIME_SLACK_MS = 1_000;

/** When the script ran. File times in between are its own work, not someone's. */
export interface CleanupScriptRun {
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
}

export function isFromCleanupScript(timeMs: number, run: CleanupScriptRun): boolean {
  return (
    timeMs >= run.startedAtMs - FILE_TIME_SLACK_MS &&
    timeMs <= run.finishedAtMs + FILE_TIME_SLACK_MS
  );
}

export interface WorktreeRemovalAttempt {
  /** For `GitRemoveWorktreeInput.beforeDelete`: stops there while the script still has to run. */
  readonly beforeDelete?: () => Effect.Effect<void, GitCommandError>;
  readonly scriptRun?: CleanupScriptRun;
}

type WorktreeRemovalError = GitCommandError | VcsWorktreeInUseError;

export interface WorktreeRemovalWithScript {
  readonly worktreePath: string;
  /** The project the user deletes it from. Automatic cleanup finds the owner itself. */
  readonly projectRoot?: string;
  readonly skipScript?: boolean;
  /**
   * For automatic cleanup, which comes back every hour: when the worktree was
   * last used. A script that already ran since then doesn't run again.
   */
  readonly unusedSinceMs?: number;
  /** With `unusedSinceMs`: a user asked for this cleanup, so a script that failed gets another go. */
  readonly retryFailedScript?: boolean;
  /** Deletes the worktree. Called again after the script, so it must check everything each time. */
  readonly removeWorktree: (
    attempt: WorktreeRemovalAttempt,
  ) => Effect.Effect<void, WorktreeRemovalError>;
}

export interface WorktreeCleanupScriptsShape {
  /** Runs the cleanup script when there is one, deletes the worktree and gives its ports back. */
  readonly remove: (input: WorktreeRemovalWithScript) => Effect.Effect<void, WorktreeRemovalError>;
}

export class WorktreeCleanupScripts extends Context.Service<
  WorktreeCleanupScripts,
  WorktreeCleanupScriptsShape
>()("threadlines/vcs/WorktreeCleanupScripts") {}

interface OwnedScript {
  readonly projectId: ProjectId;
  readonly projectRoot: string;
  readonly script: ProjectScript;
  readonly worktreeRoot: string;
}

interface LastRun extends CleanupScriptRun {
  readonly command: string;
  readonly failure: GitCommandError | null;
}

const decodeScripts = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(ProjectScript)),
);

const realPathOrSelf = (path: string) =>
  Effect.promise(() => NodeFs.realpath(path).catch(() => path));

export const makeWorktreeCleanupScripts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ports = yield* WorktreePorts;
  const runner = yield* VerificationRunner;
  const lastRuns = new Map<string, LastRun>();
  /** Two deletions of one worktree at once would both run its script. */
  const removing = makeKeyedLock();

  const failure = (
    worktreePath: string,
    command: string,
    detail: string,
    cleanupScriptFailed?: GitCommandError["cleanupScriptFailed"],
  ) =>
    new GitCommandError({
      operation: "WorktreeCleanupScripts.remove",
      command,
      cwd: worktreePath,
      detail,
      ...(cleanupScriptFailed !== undefined ? { cleanupScriptFailed } : {}),
    });

  /** The projects whose cleanup script this worktree could need. */
  const ownersOf = (input: {
    readonly worktreePath: string;
    readonly worktreeRoot: string;
    readonly mainCheckout: string | null;
    readonly projectRoot: string | undefined;
  }) =>
    Effect.gen(function* () {
      const projects = yield* sql<{
        readonly id: ProjectId;
        readonly root: string;
        readonly scripts: string;
      }>`
        SELECT project_id AS "id", workspace_root AS "root", scripts_json AS "scripts"
        FROM projection_projects
        WHERE deleted_at IS NULL
      `;
      const askedFrom = projects.filter(
        (project) =>
          input.projectRoot !== undefined &&
          areFilesystemPathsEqual(project.root, input.projectRoot),
      );
      // Deleted threads count: deleting one is how most worktrees go.
      const threads = yield* sql<{ readonly projectId: string }>`
        SELECT DISTINCT project_id AS "projectId" FROM projection_threads
        WHERE worktree_path IN (${input.worktreePath}, ${input.worktreeRoot})
      `;
      if (threads.length > 0) {
        const ids = new Set(threads.map((thread) => thread.projectId));
        const users = projects.filter((project) => ids.has(project.id));
        const askedFromUser = users.filter((project) => askedFrom.includes(project));
        return askedFromUser.length > 0 ? askedFromUser : users;
      }
      if (askedFrom.length > 0 || input.mainCheckout === null) return askedFrom;
      const inRepository = [];
      for (const project of projects) {
        const root = yield* realPathOrSelf(project.root);
        if (isWorkspacePathAtOrInside(root, input.mainCheckout)) inRepository.push(project);
      }
      return inRepository;
    });

  const scriptFor = (input: Pick<WorktreeRemovalWithScript, "worktreePath" | "projectRoot">) =>
    Effect.gen(function* () {
      const worktreePath = NodePath.resolve(input.projectRoot ?? "", input.worktreePath);
      const worktree = yield* Effect.promise(() => findLinkedWorktree(worktreePath));
      // A folder inside a checkout isn't a worktree of its own.
      if (
        worktree === null ||
        !areFilesystemPathsEqual(worktree.root, yield* realPathOrSelf(worktreePath))
      ) {
        return null;
      }
      const owners = yield* ownersOf({
        worktreePath,
        worktreeRoot: worktree.root,
        mainCheckout: worktree.mainCheckout,
        projectRoot: input.projectRoot,
      });
      const scripts: Array<OwnedScript | null> = [];
      for (const owner of owners) {
        const script = cleanupProjectScript(yield* decodeScripts(owner.scripts));
        scripts.push(
          script && {
            projectId: owner.id,
            projectRoot: owner.root,
            script,
            worktreeRoot: worktree.root,
          },
        );
      }
      if (scripts.every((entry) => entry === null)) return null;
      // Even the same command would get another project's variables.
      if (scripts.length > 1) {
        return yield* failure(
          worktreePath,
          "worktree cleanup",
          "Several projects use this repository, so Threadlines can't tell which cleanup script to run. Delete the worktree from its project instead.",
        );
      }
      return scripts[0] ?? null;
    }).pipe(
      Effect.catchTags({
        SqlError: (cause) => Effect.fail(unreadable(input.worktreePath, cause)),
        SchemaError: (cause) => Effect.fail(unreadable(input.worktreePath, cause)),
      }),
    );

  const unreadable = (worktreePath: string, cause: unknown) =>
    failure(
      worktreePath,
      "worktree cleanup",
      `Couldn't check for a cleanup script. Try again. Details: ${String(cause)}`,
    );

  const runScript = ({ projectId, projectRoot, script, worktreeRoot }: OwnedScript) =>
    Effect.gen(function* () {
      const startedAtMs = yield* Clock.currentTimeMillis;
      const result = yield* runner.run({
        command: script.command,
        cwd: worktreeRoot,
        env: projectScriptRuntimeEnv({
          project: { cwd: projectRoot },
          worktreePath: worktreeRoot,
          extraEnv: yield* ports.environmentFor({ cwd: worktreeRoot, projectId }),
        }),
        timeoutMs: SCRIPT_TIMEOUT_SECONDS * 1_000,
      });
      const failed = result.timedOut || result.exitCode !== 0;
      const reason = result.timedOut
        ? `timed out after ${SCRIPT_TIMEOUT_SECONDS / 60} minutes`
        : result.failedToStart === true
          ? "couldn't start"
          : result.exitCode === null
            ? "stopped early"
            : `failed with exit code ${result.exitCode}`;
      const run: LastRun = {
        command: script.command,
        startedAtMs,
        finishedAtMs: yield* Clock.currentTimeMillis,
        failure: failed
          ? failure(
              worktreeRoot,
              script.command,
              `The cleanup script "${script.name}" ${reason}, so the worktree wasn't deleted.`,
              {
                scriptName: script.name,
                exitCode: result.exitCode,
                timedOut: result.timedOut,
                outputTail: result.outputTail,
              },
            )
          : null,
      };
      lastRuns.set(worktreeRoot, run);
      return run;
    });

  /** The run that still counts, for automatic cleanup. A user who deletes it again wants it to run. */
  const earlierRun = (
    owned: OwnedScript,
    {
      unusedSinceMs,
      retryFailedScript,
    }: Pick<WorktreeRemovalWithScript, "unusedSinceMs" | "retryFailedScript">,
  ) =>
    Effect.gen(function* () {
      const last = lastRuns.get(owned.worktreeRoot);
      if (
        unusedSinceMs === undefined ||
        last === undefined ||
        last.command !== owned.script.command ||
        unusedSinceMs > last.finishedAtMs + FILE_TIME_SLACK_MS
      ) {
        return null;
      }
      if (last.failure === null) return last;
      const pausedUntilMs = last.finishedAtMs + FAILED_SCRIPT_PAUSE_MS;
      return retryFailedScript === true || (yield* Clock.currentTimeMillis) >= pausedUntilMs
        ? null
        : last;
    });

  const removeWithScript = (input: WorktreeRemovalWithScript, owned: OwnedScript) =>
    Effect.gen(function* () {
      let run = yield* earlierRun(owned, input);
      if (run === null) {
        let due = false;
        const refused = yield* input
          .removeWorktree({
            beforeDelete: () => {
              due = true;
              return Effect.fail(
                failure(owned.worktreeRoot, owned.script.command, "The cleanup script runs first."),
              );
            },
          })
          .pipe(
            Effect.as(null),
            Effect.catch((error) => Effect.succeed(error)),
          );
        // Never got to deleting a folder, such as for one that is already gone.
        if (refused === null) return;
        if (!due) return yield* refused;
        run = yield* runScript(owned);
      }
      if (run.failure !== null) return yield* run.failure;
      yield* input
        .removeWorktree({ scriptRun: run })
        .pipe(
          Effect.mapError((error) =>
            input.unusedSinceMs === undefined
              ? error
              : failure(
                  owned.worktreeRoot,
                  owned.script.command,
                  `The cleanup script "${owned.script.name}" ran, but the worktree wasn't deleted: ${"detail" in error ? error.detail : error.message}`,
                ),
          ),
        );
      lastRuns.delete(owned.worktreeRoot);
    });

  return WorktreeCleanupScripts.of({
    remove: (input) =>
      Effect.gen(function* () {
        const worktreePath = NodePath.resolve(input.projectRoot ?? "", input.worktreePath);
        yield* removing(yield* realPathOrSelf(worktreePath))(
          Effect.gen(function* () {
            const owned = input.skipScript ? null : yield* scriptFor(input);
            yield* owned === null ? input.removeWorktree({}) : removeWithScript(input, owned);
            yield* ports.release(worktreePath);
          }),
        );
      }),
  });
});

export const WorktreeCleanupScriptsLive = Layer.effect(
  WorktreeCleanupScripts,
  makeWorktreeCleanupScripts,
);
