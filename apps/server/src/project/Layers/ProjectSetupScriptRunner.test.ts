// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { ProjectId, type OrchestrationProject } from "@threadlines/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { describe, expect, it, vi } from "vite-plus/test";

import { ServerConfig } from "../../config.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../../orchestration/Services/OrchestrationEngine.ts";
import { SecretScrubber, makeSecretScrubber } from "../../secrets/SecretScrubber.ts";
import { type TerminalCommandRunUpdate, TerminalManager } from "../../terminal/Services/Manager.ts";
import { makeClearedWorktrees } from "../../vcs/clearedWorktrees.ts";
import { ProjectSetupScriptRunner } from "../Services/ProjectSetupScriptRunner.ts";
import { ProjectSetupScriptRunnerLive } from "./ProjectSetupScriptRunner.ts";

const makeProject = (scripts: OrchestrationProject["scripts"]): OrchestrationProject => ({
  id: ProjectId.make("project-1"),
  kind: "workspace",
  title: "Project",
  workspaceRoot: "/repo/project",
  defaultModelSelection: null,
  scripts,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
});

const makeProjectionSnapshotQueryLayer = (project: OrchestrationProject) =>
  Layer.succeed(ProjectionSnapshotQuery, {
    getProjectCatalog: () => Effect.die("unused"),
    getCommandReadModel: () => Effect.die("unused"),
    getSnapshot: () => Effect.die("unused"),
    listRunningWorkflowRuns: () => Effect.succeed([]),
    listArchivedThreadsLiveState: () => Effect.succeed([]),
    getShellSnapshot: () => Effect.die("unused"),
    getArchivedShellSnapshot: () => Effect.die("unused"),
    getSnapshotSequence: () => Effect.succeed({ snapshotSequence: 1 }),
    getCounts: () => Effect.die("unused"),
    getActiveProjectByWorkspaceRoot: (workspaceRoot) =>
      Effect.succeed(
        workspaceRoot === project.workspaceRoot ? Option.some(project) : Option.none(),
      ),
    isProjectPhoneAlertsMuted: () => Effect.succeed(false),
    listProjectShells: () => Effect.die("unused"),
    getProjectShellById: (projectId) =>
      Effect.succeed(projectId === project.id ? Option.some(project) : Option.none()),
    getThreadCheckpointContext: () => Effect.die("unused"),
    getFullThreadDiffContext: () => Effect.die("unused"),
    listThreadDiffStatBaselines: () => Effect.die("unused"),
    listThreadTurnOverlapsSince: () => Effect.die("unused"),
    listThreadIdsWithOpenAgentRequests: () => Effect.die("unused"),
    listClaimedSettingsChanges: () => Effect.die("unused"),
    listSecretRequests: () => Effect.die("unused"),
    listThreadShells: () => Effect.succeed([]),
    getThreadShellById: () => Effect.die("unused"),
    getTurnActivities: () => Effect.succeed([]),
    getThreadMessage: () => Effect.succeed(Option.none()),
    hasAssistantMessageForTurn: () => Effect.succeed(false),
    getThreadIngestionContext: () => Effect.succeed(Option.none()),
    listThreadsWithMove: () => Effect.succeed([]),
    isThreadWorkspacePathInUse: () => Effect.succeed(false),
    getThreadDetailById: () => Effect.die("unused"),
  });

describe("ProjectSetupScriptRunner", () => {
  it.each([0, 23])("records a fast setup exit %i once and scrubs failures", async (exitCode) => {
    const project = makeProject([
      {
        id: "setup",
        name: "Setup",
        command: "vp install",
        icon: "configure",
        runOnWorktreeCreate: true,
      },
    ]);
    const activities: Array<{ kind: string; payload: { detail?: string } }> = [];
    const cleanup = vi.fn();
    const scrubber = makeSecretScrubber();
    scrubber.watch("TEST_TOKEN", "sensitive-test-token");
    let listener: (event: TerminalCommandRunUpdate) => Effect.Effect<void>;
    await Effect.runPromise(
      Effect.gen(function* () {
        const finished = yield* Deferred.make<void>();
        const layer = ProjectSetupScriptRunnerLive.pipe(
          Layer.provide(makeProjectionSnapshotQueryLayer(project)),
          Layer.provide(Layer.succeed(SecretScrubber, scrubber)),
          Layer.provide(
            Layer.succeed(OrchestrationEngineService, {
              dispatch: ({ activity }: { activity: (typeof activities)[number] }) =>
                Effect.gen(function* () {
                  activities.push(activity);
                  if (activities.length === 2) yield* Deferred.succeed(finished, undefined);
                  return { sequence: activities.length };
                }),
            } as never),
          ),
          Layer.provide(
            Layer.succeed(TerminalManager, {
              subscribeCommandRuns: (cb: typeof listener) =>
                Effect.sync(() => {
                  listener = cb;
                  return cleanup;
                }),
              startCommandRun: ({ runId }: { runId: string }) =>
                Effect.gen(function* () {
                  const event = {
                    type: "finished" as const,
                    runId,
                    exitCode,
                    at: "2026-01-01T00:00:00Z",
                    startedAt: null,
                    output: "x".repeat(1800) + " sensitive-test-token last line",
                  };
                  yield* listener({ ...event, runId: "other", exitCode: 99 });
                  yield* listener(event);
                  return "default";
                }),
            } as never),
          ),
        );
        yield* Effect.gen(function* () {
          const runner = yield* ProjectSetupScriptRunner;
          yield* runner.runForThread({
            threadId: "thread-1",
            projectId: project.id,
            worktreePath: "/work",
          });
          yield* Deferred.await(finished);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.timeout("2 seconds")),
    );
    expect(activities).toMatchObject([
      { kind: "setup-script.started", payload: { tracked: true } },
      { kind: exitCode ? "setup-script.failed" : "setup-script.finished", payload: { exitCode } },
    ]);
    expect(JSON.stringify(activities)).not.toContain("sensitive-test-token");
    if (exitCode) expect(activities[1]?.payload.detail).toMatch(/last line$/u);
    else expect(activities[1]?.payload.detail).toBeUndefined();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });
  it.each([0, 23])(
    "counts cleared packages as back only when setup exits 0, not %i",
    async (exitCode) => {
      const base = NodeFs.realpathSync.native(
        NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "tl-setup-back-")),
      );
      try {
        const worktreePath = NodePath.join(base, "worktree");
        const stateDir = NodePath.join(base, "state");
        NodeFs.mkdirSync(worktreePath);
        const store = makeClearedWorktrees(stateDir);
        await store.markMissing({
          path: worktreePath,
          roots: [{ path: "node_modules", markers: [".modules.yaml"] }],
          setupHash: null,
          sinceMs: 1,
        });
        const project = makeProject([
          {
            id: "setup",
            name: "Setup",
            command: "vp install",
            icon: "configure",
            runOnWorktreeCreate: true,
          },
        ]);
        let missingWhenRecorded: unknown;
        await Effect.runPromise(
          Effect.gen(function* () {
            const recorded = yield* Deferred.make<void>();
            let listener: (event: TerminalCommandRunUpdate) => Effect.Effect<void>;
            const layer = ProjectSetupScriptRunnerLive.pipe(
              Layer.provide(makeProjectionSnapshotQueryLayer(project)),
              Layer.provide(Layer.succeed(SecretScrubber, makeSecretScrubber())),
              Layer.provide(Layer.succeed(ServerConfig, { stateDir } as never)),
              Layer.provide(
                Layer.succeed(OrchestrationEngineService, {
                  dispatch: ({ activity }: { activity: { kind: string } }) =>
                    Effect.gen(function* () {
                      if (activity.kind !== "setup-script.started") {
                        missingWhenRecorded = yield* Effect.promise(() =>
                          store.missingPackages(worktreePath),
                        );
                        yield* Deferred.succeed(recorded, undefined);
                      }
                      return { sequence: 1 };
                    }),
                } as never),
              ),
              Layer.provide(
                Layer.succeed(TerminalManager, {
                  subscribeCommandRuns: (cb: typeof listener) =>
                    Effect.sync(() => {
                      listener = cb;
                      return () => undefined;
                    }),
                  startCommandRun: ({ runId }: { runId: string }) =>
                    Effect.suspend(() =>
                      listener({
                        type: "finished",
                        runId,
                        exitCode,
                        at: "2026-01-01T00:00:00Z",
                        startedAt: null,
                        output: "",
                      } as never),
                    ).pipe(Effect.as("default")),
                } as never),
              ),
            );
            yield* Effect.gen(function* () {
              const runner = yield* ProjectSetupScriptRunner;
              yield* runner.runForThread({
                threadId: "thread-1",
                projectId: project.id,
                worktreePath,
              });
              yield* Deferred.await(recorded);
            }).pipe(Effect.provide(layer));
          }).pipe(Effect.timeout("5 seconds")),
        );
        if (exitCode === 0) expect(missingWhenRecorded).toBeNull();
        else expect(missingWhenRecorded).not.toBeNull();
      } finally {
        NodeFs.rmSync(base, { recursive: true, force: true });
      }
    },
  );
});
