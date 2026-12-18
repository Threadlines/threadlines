import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_MODEL,
  type OrchestrationCommand,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@threadlines/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { ServerConfig } from "./config.ts";
import { ComputerLinkRepository } from "./links/ComputerLinkRepository.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "./orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import { RelayDeviceRepository } from "./relay/RelayDeviceRepository.ts";
import { ServerSettingsService } from "./serverSettings.ts";
import { AnalyticsService } from "./telemetry/Services/AnalyticsService.ts";
import { ThemeLibrary } from "./themes/ThemeLibrary.ts";
import {
  getAutoBootstrapDefaultModelSelection,
  launchStartupHeartbeat,
  makeCommandGate,
  recordStartupHeartbeat,
  resolveAutoBootstrapWelcomeTargets,
  resolveWelcomeBase,
  ServerRuntimeStartupError,
} from "./serverRuntimeStartup.ts";

it("uses the canonical Codex default for auto-bootstrapped model selection", () => {
  assert.deepStrictEqual(getAutoBootstrapDefaultModelSelection(), {
    instanceId: ProviderInstanceId.make("codex"),
    model: DEFAULT_MODEL,
  });
});

it.effect("enqueueCommand waits for readiness and then drains queued work", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const executionCount = yield* Ref.make(0);
      const commandGate = yield* makeCommandGate;

      const queuedCommandFiber = yield* commandGate
        .enqueueCommand(Ref.updateAndGet(executionCount, (count) => count + 1))
        .pipe(Effect.forkScoped);

      yield* Effect.yieldNow;
      assert.equal(yield* Ref.get(executionCount), 0);

      yield* commandGate.signalCommandReady;

      const result = yield* Fiber.join(queuedCommandFiber);
      assert.equal(result, 1);
      assert.equal(yield* Ref.get(executionCount), 1);
    }),
  ),
);

it.effect("enqueueCommand fails queued work when readiness fails", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const commandGate = yield* makeCommandGate;
      const failure = yield* Deferred.make<void, never>();

      const queuedCommandFiber = yield* commandGate
        .enqueueCommand(Deferred.await(failure).pipe(Effect.as("should-not-run")))
        .pipe(Effect.forkScoped);

      yield* commandGate.failCommandReady(
        new ServerRuntimeStartupError({
          message: "startup failed",
        }),
      );

      const error = yield* Effect.flip(Fiber.join(queuedCommandFiber));
      assert.equal(error.message, "startup failed");
    }),
  ),
);

it.effect("launchStartupHeartbeat does not block the caller while counts are loading", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const releaseCounts = yield* Deferred.make<void, never>();

      yield* launchStartupHeartbeat.pipe(
        Effect.provideService(ProjectionSnapshotQuery, {
          getProjectCatalog: () => Effect.die("unused"),
          getCommandReadModel: () => Effect.die("unused"),
          getSnapshot: () => Effect.die("unused"),
          listRunningWorkflowRuns: () => Effect.succeed([]),
          listArchivedThreadsLiveState: () => Effect.succeed([]),
          getShellSnapshot: () => Effect.die("unused"),
          getArchivedShellSnapshot: () => Effect.die("unused"),
          getSnapshotSequence: () => Effect.die("unused"),
          getCounts: () =>
            Deferred.await(releaseCounts).pipe(
              Effect.as({
                projectCount: 2,
                threadCount: 3,
              }),
            ),
          getActiveProjectByWorkspaceRoot: () => Effect.succeed(Option.none()),
          isProjectPhoneAlertsMuted: () => Effect.succeed(false),
          listProjectShells: () => Effect.die("unused"),
          getProjectShellById: () => Effect.succeed(Option.none()),
          getFirstActiveThreadIdByProjectId: () => Effect.succeed(Option.none()),
          getThreadCheckpointContext: () => Effect.succeed(Option.none()),
          getFullThreadDiffContext: () => Effect.succeed(Option.none()),
          listThreadDiffStatBaselines: () => Effect.succeed([]),
          listThreadTurnOverlapsSince: () => Effect.succeed([]),
          listThreadIdsWithOpenAgentRequests: () => Effect.succeed([]),
          listClaimedSettingsChanges: () => Effect.succeed([]),
          listSecretRequests: () => Effect.succeed([]),
          listThreadShells: () => Effect.succeed([]),
          getThreadShellById: () => Effect.succeed(Option.none()),
          getTurnActivities: () => Effect.succeed([]),
          getThreadMessage: () => Effect.succeed(Option.none()),
          hasAssistantMessageForTurn: () => Effect.succeed(false),
          getThreadIngestionContext: () => Effect.succeed(Option.none()),
          listThreadsWithMove: () => Effect.succeed([]),
          isThreadWorkspacePathInUse: () => Effect.succeed(false),
          getThreadDetailById: () => Effect.succeed(Option.none()),
        }),
        Effect.provideService(AnalyticsService, {
          record: () => Effect.void,
          flush: Effect.void,
        }),
        Effect.provide(Layer.mock(ThemeLibrary)({ snapshot: Effect.succeed({ entries: [] }) })),
      );
    }),
  ),
);

it.effect("recordStartupHeartbeat includes feature adoption counts and flags", () =>
  Effect.gen(function* () {
    const recorded: Array<{
      readonly event: string;
      readonly properties: Readonly<Record<string, unknown>> | undefined;
    }> = [];

    yield* recordStartupHeartbeat.pipe(
      Effect.provideService(ProjectionSnapshotQuery, {
        getProjectCatalog: () => Effect.die("unused"),
        getCommandReadModel: () => Effect.die("unused"),
        getSnapshot: () => Effect.die("unused"),
        listRunningWorkflowRuns: () => Effect.succeed([]),
        listArchivedThreadsLiveState: () => Effect.succeed([]),
        getShellSnapshot: () => Effect.die("unused"),
        getArchivedShellSnapshot: () => Effect.die("unused"),
        getSnapshotSequence: () => Effect.die("unused"),
        getCounts: () =>
          Effect.succeed({
            projectCount: 4,
            threadCount: 12,
            leadChatCount: 2,
            projectsWithBriefCount: 3,
            projectNoteCount: 9,
            singleAgentThreadCount: 6,
            roomThreadCount: 4,
            roomTwoAgentThreadCount: 2,
            roomThreePlusAgentThreadCount: 2,
          }),
        getActiveProjectByWorkspaceRoot: () => Effect.succeed(Option.none()),
        isProjectPhoneAlertsMuted: () => Effect.succeed(false),
        listProjectShells: () => Effect.die("unused"),
        getProjectShellById: () => Effect.succeed(Option.none()),
        getFirstActiveThreadIdByProjectId: () => Effect.succeed(Option.none()),
        getThreadCheckpointContext: () => Effect.succeed(Option.none()),
        getFullThreadDiffContext: () => Effect.succeed(Option.none()),
        listThreadDiffStatBaselines: () => Effect.succeed([]),
        listThreadTurnOverlapsSince: () => Effect.succeed([]),
        listThreadIdsWithOpenAgentRequests: () => Effect.succeed([]),
        listClaimedSettingsChanges: () => Effect.succeed([]),
        listSecretRequests: () => Effect.succeed([]),
        listThreadShells: () => Effect.succeed([]),
        getThreadShellById: () => Effect.succeed(Option.none()),
        getTurnActivities: () => Effect.succeed([]),
        getThreadMessage: () => Effect.succeed(Option.none()),
        hasAssistantMessageForTurn: () => Effect.succeed(false),
        getThreadIngestionContext: () => Effect.succeed(Option.none()),
        listThreadsWithMove: () => Effect.succeed([]),
        isThreadWorkspacePathInUse: () => Effect.succeed(false),
        getThreadDetailById: () => Effect.succeed(Option.none()),
      }),
      Effect.provideService(AnalyticsService, {
        record: (event, properties) => Effect.sync(() => recorded.push({ event, properties })),
        flush: Effect.void,
      }),
      Effect.provide(
        Layer.mergeAll(
          ServerSettingsService.layerTest({
            enableDevices: true,
            agentDeviceAccess: true,
            continueAfterRestart: false,
            providerInstances: {
              [ProviderInstanceId.make("codex")]: { driver: "codex" as never },
              [ProviderInstanceId.make("claudeAgent_work")]: { driver: "claudeAgent" as never },
              [ProviderInstanceId.make("acp_pi-acp")]: { driver: "acpRegistry" as never },
            },
          }),
          Layer.mock(ThemeLibrary)({ snapshot: Effect.succeed({ entries: [] }) }),
          Layer.mock(ComputerLinkRepository)({
            list: Effect.succeed([{ state: "active" } as never, { state: "revoked" } as never]),
          }),
          Layer.mock(RelayDeviceRepository)({
            listDevices: Effect.succeed([
              { state: "active", grant: "client", kind: "phone", label: "Will's iPhone" } as never,
              { state: "active", grant: "client", kind: "browser", label: "Work Chrome" } as never,
              { state: "revoked", grant: "client", kind: "phone", label: "Old iPhone" } as never,
              { state: "active", grant: "peer", kind: "computer", label: "Mac mini" } as never,
            ]),
          }),
        ),
      ),
    );

    assert.equal(recorded.length, 1);
    assert.deepStrictEqual(recorded[0], {
      event: "server.boot.heartbeat",
      properties: {
        threadCount: 12,
        projectCount: 4,
        leadChatCount: 2,
        projectsWithBriefCount: 3,
        projectNoteCount: 9,
        singleAgentThreadCount: 6,
        roomThreadCount: 4,
        roomTwoAgentThreadCount: 2,
        roomThreePlusAgentThreadCount: 2,
        savedThemeCount: 0,
        extraAccountCount: 1,
        devicesEnabled: true,
        agentDeviceAccess: true,
        continueAfterRestart: false,
        linkedComputerCount: 1,
        pairedDeviceCount: 2,
        pairedPhoneCount: 1,
        pairedTabletCount: 0,
        pairedBrowserCount: 1,
        pairedComputerClientCount: 0,
        inboundLinkedComputerCount: 1,
      },
    });
  }),
);

it.effect("resolveWelcomeBase derives cwd and project name from server config", () =>
  Effect.gen(function* () {
    const welcome = yield* resolveWelcomeBase.pipe(
      Effect.provideService(ServerConfig, {
        cwd: "/tmp/startup-project",
      } as never),
    );

    assert.deepStrictEqual(welcome, {
      cwd: "/tmp/startup-project",
      projectName: "startup-project",
    });
  }),
);

it.effect("resolveAutoBootstrapWelcomeTargets returns existing project and thread ids", () => {
  const bootstrapProjectId = ProjectId.make("project-startup-bootstrap");
  const bootstrapThreadId = ThreadId.make("thread-startup-bootstrap");

  return Effect.gen(function* () {
    const dispatchCalls = yield* Ref.make<ReadonlyArray<string>>([]);
    const targets = yield* resolveAutoBootstrapWelcomeTargets.pipe(
      Effect.provideService(ServerConfig, {
        cwd: "/tmp/startup-project",
        autoBootstrapProjectFromCwd: true,
      } as never),
      Effect.provideService(ProjectionSnapshotQuery, {
        getProjectCatalog: () => Effect.die("unused"),
        getCommandReadModel: () => Effect.die("unused"),
        getSnapshot: () => Effect.die("unused"),
        listRunningWorkflowRuns: () => Effect.succeed([]),
        listArchivedThreadsLiveState: () => Effect.succeed([]),
        getShellSnapshot: () => Effect.die("unused"),
        getArchivedShellSnapshot: () => Effect.die("unused"),
        getSnapshotSequence: () => Effect.die("unused"),
        getCounts: () => Effect.die("unused"),
        getActiveProjectByWorkspaceRoot: () =>
          Effect.succeed(
            Option.some({
              id: bootstrapProjectId,
              kind: "workspace" as const,
              title: "Startup Project",
              workspaceRoot: "/tmp/startup-project",
              defaultModelSelection: getAutoBootstrapDefaultModelSelection(),
              scripts: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              deletedAt: null,
            }),
          ),
        isProjectPhoneAlertsMuted: () => Effect.succeed(false),
        listProjectShells: () => Effect.die("unused"),
        getProjectShellById: () => Effect.die("unused"),
        getFirstActiveThreadIdByProjectId: () => Effect.succeed(Option.some(bootstrapThreadId)),
        getThreadCheckpointContext: () => Effect.succeed(Option.none()),
        getFullThreadDiffContext: () => Effect.succeed(Option.none()),
        listThreadDiffStatBaselines: () => Effect.succeed([]),
        listThreadTurnOverlapsSince: () => Effect.succeed([]),
        listThreadIdsWithOpenAgentRequests: () => Effect.succeed([]),
        listClaimedSettingsChanges: () => Effect.succeed([]),
        listSecretRequests: () => Effect.succeed([]),
        listThreadShells: () => Effect.succeed([]),
        getThreadShellById: () => Effect.die("unused"),
        getTurnActivities: () => Effect.succeed([]),
        getThreadMessage: () => Effect.succeed(Option.none()),
        hasAssistantMessageForTurn: () => Effect.succeed(false),
        getThreadIngestionContext: () => Effect.succeed(Option.none()),
        listThreadsWithMove: () => Effect.succeed([]),
        isThreadWorkspacePathInUse: () => Effect.succeed(false),
        getThreadDetailById: () => Effect.die("unused"),
      }),
      Effect.provideService(OrchestrationEngineService, {
        readEvents: () => Stream.empty,
        readThreadEvents: () => Effect.succeed([]),
        getCommandReceipt: () => Effect.succeed(Option.none()),
        dispatch: (command) =>
          Ref.update(dispatchCalls, (calls) => [...calls, command.type]).pipe(
            Effect.as({ sequence: 1 }),
          ),
        streamDomainEvents: Stream.empty,
        subscribeDomainEvents: Effect.succeed(Stream.empty),
      } satisfies OrchestrationEngineShape),
      Effect.provide(NodeServices.layer),
    );

    assert.deepStrictEqual(targets, {
      bootstrapProjectId,
      bootstrapThreadId,
    });
    assert.deepStrictEqual(yield* Ref.get(dispatchCalls), []);
  });
});

it.effect("resolveAutoBootstrapWelcomeTargets creates a project and thread when missing", () =>
  Effect.gen(function* () {
    const dispatchCalls = yield* Ref.make<ReadonlyArray<OrchestrationCommand>>([]);
    const targets = yield* resolveAutoBootstrapWelcomeTargets.pipe(
      Effect.provideService(ServerConfig, {
        cwd: "/tmp/startup-project",
        autoBootstrapProjectFromCwd: true,
      } as never),
      Effect.provideService(ProjectionSnapshotQuery, {
        getProjectCatalog: () => Effect.die("unused"),
        getCommandReadModel: () => Effect.die("unused"),
        getSnapshot: () => Effect.die("unused"),
        listRunningWorkflowRuns: () => Effect.succeed([]),
        listArchivedThreadsLiveState: () => Effect.succeed([]),
        getShellSnapshot: () => Effect.die("unused"),
        getArchivedShellSnapshot: () => Effect.die("unused"),
        getSnapshotSequence: () => Effect.die("unused"),
        getCounts: () => Effect.die("unused"),
        getActiveProjectByWorkspaceRoot: () => Effect.succeed(Option.none()),
        isProjectPhoneAlertsMuted: () => Effect.succeed(false),
        listProjectShells: () => Effect.die("unused"),
        getProjectShellById: () => Effect.die("unused"),
        getFirstActiveThreadIdByProjectId: () => Effect.succeed(Option.none()),
        getThreadCheckpointContext: () => Effect.succeed(Option.none()),
        getFullThreadDiffContext: () => Effect.succeed(Option.none()),
        listThreadDiffStatBaselines: () => Effect.succeed([]),
        listThreadTurnOverlapsSince: () => Effect.succeed([]),
        listThreadIdsWithOpenAgentRequests: () => Effect.succeed([]),
        listClaimedSettingsChanges: () => Effect.succeed([]),
        listSecretRequests: () => Effect.succeed([]),
        listThreadShells: () => Effect.succeed([]),
        getThreadShellById: () => Effect.die("unused"),
        getTurnActivities: () => Effect.succeed([]),
        getThreadMessage: () => Effect.succeed(Option.none()),
        hasAssistantMessageForTurn: () => Effect.succeed(false),
        getThreadIngestionContext: () => Effect.succeed(Option.none()),
        listThreadsWithMove: () => Effect.succeed([]),
        isThreadWorkspacePathInUse: () => Effect.succeed(false),
        getThreadDetailById: () => Effect.die("unused"),
      }),
      Effect.provideService(OrchestrationEngineService, {
        readEvents: () => Stream.empty,
        readThreadEvents: () => Effect.succeed([]),
        getCommandReceipt: () => Effect.succeed(Option.none()),
        dispatch: (command) =>
          Ref.update(dispatchCalls, (calls) => [...calls, command]).pipe(
            Effect.as({ sequence: 1 }),
          ),
        streamDomainEvents: Stream.empty,
        subscribeDomainEvents: Effect.succeed(Stream.empty),
      } satisfies OrchestrationEngineShape),
      Effect.provide(NodeServices.layer),
    );

    assert.equal(typeof targets.bootstrapProjectId, "string");
    assert.equal(typeof targets.bootstrapThreadId, "string");
    const commands = yield* Ref.get(dispatchCalls);
    assert.deepStrictEqual(
      commands.map((command) => command.type),
      ["project.create", "thread.create"],
    );

    const projectCreate = commands[0];
    const threadCreate = commands[1];
    assert.equal(projectCreate?.type, "project.create");
    assert.equal(threadCreate?.type, "thread.create");
    if (projectCreate?.type === "project.create" && threadCreate?.type === "thread.create") {
      assert.equal(projectCreate.defaultModelSelection, null);
      assert.deepStrictEqual(threadCreate.modelSelection, getAutoBootstrapDefaultModelSelection());
    }
  }),
);
