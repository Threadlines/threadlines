import { randomUUID } from "node:crypto";

import {
  CommandId,
  EventId,
  ThreadId,
  DEFAULT_TERMINAL_ID,
  ProjectId,
} from "@threadlines/contracts";
import { projectScriptRuntimeEnv, setupProjectScript } from "@threadlines/shared/projectScripts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { OrchestrationEngineService } from "../../orchestration/Services/OrchestrationEngine.ts";
import { SecretScrubber } from "../../secrets/SecretScrubber.ts";
import { ServerConfig } from "../../config.ts";
import { makeClearedWorktrees } from "../../vcs/clearedWorktrees.ts";
import { setupHash } from "../../vcs/storedWorktrees.ts";
import { setupProcessId } from "../setupStatus.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { TerminalManager } from "../../terminal/Services/Manager.ts";
import {
  type ProjectSetupScriptRunnerShape,
  type SetupCompletion,
  ProjectSetupScriptRunner,
  ProjectSetupScriptRunnerError,
} from "../Services/ProjectSetupScriptRunner.ts";

const makeProjectSetupScriptRunner = Effect.gen(function* () {
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const terminalManager = yield* TerminalManager;
  const engine = yield* OrchestrationEngineService;
  const scrubber = yield* SecretScrubber;
  const scope = yield* Effect.scope;
  const config = yield* Effect.serviceOption(ServerConfig);
  const cleared = Option.isSome(config) ? makeClearedWorktrees(config.value.stateDir) : null;

  const runForThread: ProjectSetupScriptRunnerShape["runForThread"] = (input) =>
    Effect.gen(function* () {
      const project =
        (input.projectId
          ? yield* projectionSnapshotQuery
              .getProjectShellById(ProjectId.make(input.projectId))
              .pipe(Effect.map(Option.getOrUndefined))
          : null) ??
        (input.projectCwd
          ? yield* projectionSnapshotQuery
              .getActiveProjectByWorkspaceRoot(input.projectCwd)
              .pipe(Effect.map(Option.getOrUndefined))
          : null) ??
        null;

      if (!project) {
        return yield* new ProjectSetupScriptRunnerError({
          message: "Project was not found for setup script execution.",
        });
      }

      const script = setupProjectScript(project.scripts);
      if (
        !script ||
        (input.expectedCommand !== undefined && script.command !== input.expectedCommand)
      ) {
        return {
          status: "no-script",
        } as const;
      }

      const cwd = input.worktreePath;
      const env = projectScriptRuntimeEnv({
        project: { cwd: project.workspaceRoot },
        worktreePath: input.worktreePath,
      });

      // Like any command Threadlines starts for the user, the script takes a
      // free tab (the thread's first tab, or its own from before, unused)
      // before it opens a new one.
      const tab = {
        threadId: input.threadId,
        cwd,
        worktreePath: input.worktreePath,
        env,
        ...(input.preferredTerminalId !== undefined
          ? { terminalId: input.preferredTerminalId }
          : {
              terminalId: `setup-${script.id}-${randomUUID().slice(0, 8)}`,
              reuseTerminalIds: [DEFAULT_TERMINAL_ID, `setup-${script.id}`],
            }),
      };
      const runId = randomUUID();
      const record = (terminalId: string, result?: SetupCompletion, tracked = true) =>
        Effect.gen(function* () {
          const createdAt = DateTime.formatIso(yield* DateTime.now);
          const failed = result !== undefined && result.exitCode !== 0;
          const kind = failed
            ? "setup-script.failed"
            : result
              ? "setup-script.finished"
              : "setup-script.started";
          const detail =
            failed && result.output
              ? scrubber.scrubText(result.output).text.trim().slice(-1000)
              : "";
          yield* engine.dispatch({
            type: "thread.activity.append",
            threadId: ThreadId.make(input.threadId),
            commandId: CommandId.make(`${kind}:${runId}`),
            createdAt,
            activity: {
              id: EventId.make(`${kind}:${runId}`),
              createdAt,
              turnId: null,
              kind,
              tone: failed ? "error" : "info",
              summary: failed
                ? result.exitCode === null
                  ? "Setup script stopped"
                  : `Setup script failed with exit code ${result.exitCode}`
                : result
                  ? "Setup script finished"
                  : "Setup script started",
              payload: {
                scriptId: script.id,
                scriptName: script.name,
                commandHash: setupHash(script.command),
                terminalId,
                worktreePath: cwd,
                tracked,
                setupProcessId,
                runId,
                ...(result ? { exitCode: result.exitCode } : {}),
                ...(detail ? { detail } : {}),
              },
            },
          });
        }).pipe(Effect.ignoreCause({ log: true }));
      if (input.preferredTerminalId === undefined) {
        const done = yield* Deferred.make<SetupCompletion>();
        // Subscribe first. A short command can finish before startCommandRun returns.
        const unsubscribe = yield* terminalManager.subscribeCommandRuns((event) => {
          if (event.runId !== runId || event.type === "running" || event.type === "waiting")
            return Effect.void;
          return Deferred.succeed(done, {
            exitCode: event.type === "finished" ? event.exitCode : null,
            output:
              event.type === "failed" ? event.error : "output" in event ? (event.output ?? "") : "",
          }).pipe(Effect.asVoid);
        });
        const cleanup = Effect.sync(unsubscribe);
        const tracked = yield* terminalManager
          .startCommandRun({
            ...tab,
            runId,
            mode: "run",
            command: script.command,
            requirePreferredShell: true,
            dialect: process.platform === "win32" ? "powershell" : "posix",
          })
          .pipe(
            Effect.onExit((exit) => (exit._tag === "Failure" ? cleanup : Effect.void)),
            Effect.catch((error) =>
              error._tag === "TerminalCommandRunError" && error.unsupportedShell
                ? Effect.succeed(null)
                : Effect.fail(error),
            ),
          );
        if (tracked !== null) {
          yield* record(tracked).pipe(Effect.onInterrupt(() => cleanup));
          yield* Deferred.await(done).pipe(
            // Before it is recorded, which is what a waiting check goes by.
            Effect.tap((result) =>
              result.exitCode === 0 && cleared !== null
                ? Effect.tryPromise(() => cleared.packagesBack(cwd)).pipe(
                    Effect.ignoreCause({ log: true }),
                  )
                : Effect.void,
            ),
            Effect.flatMap((result) => record(tracked, result)),
            Effect.ensuring(cleanup),
            Effect.forkIn(scope),
          );
          return {
            status: "started" as const,
            scriptId: script.id,
            scriptName: script.name,
            terminalId: tracked,
            cwd,
            recorded: true,
          };
        }
        // Only a refusal before spawn can fall back. Never run setup twice.
      }
      const opened = yield* terminalManager.open(tab);
      const terminalId = opened.terminalId;
      yield* terminalManager.write({
        threadId: input.threadId,
        terminalId,
        data: `${script.command}\r`,
        origin: "script",
      });

      yield* record(terminalId, undefined, false);
      return {
        recorded: true,
        status: "started",
        scriptId: script.id,
        scriptName: script.name,
        terminalId,
        cwd,
      } as const;
    }).pipe(
      Effect.mapError((cause) => {
        if (
          typeof cause === "object" &&
          cause !== null &&
          "_tag" in cause &&
          cause._tag === "ProjectSetupScriptRunnerError"
        ) {
          return cause as ProjectSetupScriptRunnerError;
        }
        const message =
          typeof cause === "object" &&
          cause !== null &&
          "message" in cause &&
          typeof cause.message === "string"
            ? cause.message
            : String(cause);
        return new ProjectSetupScriptRunnerError({ message });
      }),
    );

  return {
    runForThread,
  } satisfies ProjectSetupScriptRunnerShape;
});

export const ProjectSetupScriptRunnerLive = Layer.effect(
  ProjectSetupScriptRunner,
  makeProjectSetupScriptRunner,
);
