import {
  ACP_REGISTRY_DRIVER_KIND,
  CommandId,
  DEFAULT_MODEL,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@threadlines/contracts";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Context from "effect/Context";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";

import { ServerConfig } from "./config.ts";
import { Keybindings } from "./keybindings.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import { ensureGeneralChatsProject } from "./orchestration/generalChats.ts";
import { OrchestrationEngineService } from "./orchestration/Services/OrchestrationEngine.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotCounts,
} from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import { OrchestrationReactor } from "./orchestration/Services/OrchestrationReactor.ts";
import { ComputerLinkReactors } from "./links/ComputerLinkReactors.ts";
import { ComputerLinkRepository, isUsableLink } from "./links/ComputerLinkRepository.ts";
import { RelayDeviceRepository } from "./relay/RelayDeviceRepository.ts";
import { pairedDeviceCountsProperties } from "./telemetry/AnalyticsProperties.ts";
import { AssistantAlerts } from "./assistants/AssistantAlerts.ts";
import { AssistantEvents } from "./assistants/AssistantEvents.ts";
import { OutsideAgentConnectionRepository } from "./outsideAgents/OutsideAgentConnectionRepository.ts";
import { PushAlerts } from "./pushAlerts/PushAlerts.ts";
import { ScheduledTaskRepository } from "./scheduled/ScheduledTaskRepository.ts";
import { ScheduledTasks } from "./scheduled/ScheduledTasks.ts";
import { ProjectNotesUndo } from "./projectContext/ProjectNotesUndo.ts";
import { ThreadAutoArchiveSweeper } from "./orchestration/Services/ThreadAutoArchiveSweeper.ts";
import { ProjectMedia } from "./media/ProjectMedia.ts";
import { ContinueAtResetSweeper } from "./orchestration/Services/ContinueAtResetSweeper.ts";
import { PullRequestAutomationWatcher } from "./orchestration/Services/PullRequestAutomationWatcher.ts";
import { ThreadPullRequestLinker } from "./orchestration/Services/ThreadPullRequestLinker.ts";
import { AutomaticGitFetchSupervisor } from "./vcs/AutomaticGitFetchSupervisor.ts";
import { LowSpaceWatch } from "./storage/LowSpaceWatch.ts";
import { StandbyWorktreePool } from "./vcs/StandbyWorktreePool.ts";
import { WorktreeAutoCleanupSweeper } from "./vcs/WorktreeAutoCleanupSweeper.ts";
import { pauseActiveThreadGoalForStop } from "./orchestration/threadGoalLifecycle.ts";
import { ServerLifecycleEvents } from "./serverLifecycleEvents.ts";
import { ServerSettingsService } from "./serverSettings.ts";
import { ServerEnvironment } from "./environment/Services/ServerEnvironment.ts";
import { AnalyticsService } from "./telemetry/Services/AnalyticsService.ts";
import { ServerAuth } from "./auth/Services/ServerAuth.ts";
import { ProviderSessionReaper } from "./provider/Services/ProviderSessionReaper.ts";
import { ProviderService } from "./provider/Services/ProviderService.ts";
import { SleepInhibitor } from "./power/Services/SleepInhibitor.ts";
import { ThemeLibrary } from "./themes/ThemeLibrary.ts";
import {
  formatHeadlessServeOutput,
  issueHeadlessServeAccessInfo,
  resolveAdvertisedServerUrl,
} from "./startupAccess.ts";
import { participantSessionKey } from "@threadlines/shared/threadParticipants";

export class ServerRuntimeStartupError extends Data.TaggedError("ServerRuntimeStartupError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export interface ServerRuntimeStartupShape {
  readonly awaitCommandReady: Effect.Effect<void, ServerRuntimeStartupError>;
  readonly markHttpListening: Effect.Effect<void>;
  readonly enqueueCommand: <A, E>(
    effect: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | ServerRuntimeStartupError>;
}

export class ServerRuntimeStartup extends Context.Service<
  ServerRuntimeStartup,
  ServerRuntimeStartupShape
>()("threadlines/serverRuntimeStartup") {}

interface QueuedCommand {
  readonly run: Effect.Effect<void, never>;
}

type CommandReadinessState = "pending" | "ready" | ServerRuntimeStartupError;

interface CommandGate {
  readonly awaitCommandReady: Effect.Effect<void, ServerRuntimeStartupError>;
  readonly signalCommandReady: Effect.Effect<void>;
  readonly failCommandReady: (error: ServerRuntimeStartupError) => Effect.Effect<void>;
  readonly enqueueCommand: <A, E>(
    effect: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | ServerRuntimeStartupError>;
}

const settleQueuedCommand = <A, E>(deferred: Deferred.Deferred<A, E>, exit: Exit.Exit<A, E>) =>
  Exit.isSuccess(exit)
    ? Deferred.succeed(deferred, exit.value)
    : Deferred.failCause(deferred, exit.cause);

export const makeCommandGate = Effect.gen(function* () {
  const commandReady = yield* Deferred.make<void, ServerRuntimeStartupError>();
  const commandQueue = yield* Queue.unbounded<QueuedCommand>();
  const commandReadinessState = yield* Ref.make<CommandReadinessState>("pending");

  const commandWorker = Effect.forever(
    Queue.take(commandQueue).pipe(Effect.flatMap((command) => command.run)),
  );
  yield* Effect.forkScoped(commandWorker);

  return {
    awaitCommandReady: Deferred.await(commandReady),
    signalCommandReady: Effect.gen(function* () {
      yield* Ref.set(commandReadinessState, "ready");
      yield* Deferred.succeed(commandReady, undefined).pipe(Effect.orDie);
    }),
    failCommandReady: (error) =>
      Effect.gen(function* () {
        yield* Ref.set(commandReadinessState, error);
        yield* Deferred.fail(commandReady, error).pipe(Effect.orDie);
      }),
    enqueueCommand: <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        const readinessState = yield* Ref.get(commandReadinessState);
        if (readinessState === "ready") {
          return yield* effect;
        }
        if (readinessState !== "pending") {
          return yield* readinessState;
        }

        const result = yield* Deferred.make<A, E | ServerRuntimeStartupError>();
        yield* Queue.offer(commandQueue, {
          run: Deferred.await(commandReady).pipe(
            Effect.flatMap(() => effect),
            Effect.exit,
            Effect.flatMap((exit) => settleQueuedCommand(result, exit)),
          ),
        });
        return yield* Deferred.await(result);
      }),
  } satisfies CommandGate;
});

export const recordStartupHeartbeat = Effect.gen(function* () {
  const analytics = yield* AnalyticsService;
  const consent = analytics.consent;
  if (consent !== undefined && !consent.isEnabledSync()) {
    return;
  }
  let consentRevoked = false;
  const unsubscribeConsent = consent?.onDisabled(() => {
    consentRevoked = true;
  });

  yield* Effect.gen(function* () {
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    const themeLibrary = yield* ThemeLibrary;
    const serverSettings = yield* Effect.serviceOption(ServerSettingsService);
    const computerLinks = yield* Effect.serviceOption(ComputerLinkRepository);
    const relayDevices = yield* Effect.serviceOption(RelayDeviceRepository);
    const scheduledTaskRepo = yield* Effect.serviceOption(ScheduledTaskRepository);
    const outsideAgentRepo = yield* Effect.serviceOption(OutsideAgentConnectionRepository);

    const counts = yield* projectionSnapshotQuery.getCounts().pipe(
      Effect.catch((cause) =>
        Effect.logWarning("failed to gather startup projection counts for telemetry", {
          cause,
        }).pipe(
          Effect.as<ProjectionSnapshotCounts>({
            threadCount: 0,
            projectCount: 0,
          }),
        ),
      ),
    );

    // Themes kept in this computer's library, deleted ones left out.
    const savedThemeCount = yield* themeLibrary.snapshot.pipe(
      Effect.map(({ entries }) => entries.filter((entry) => !entry.deleted).length),
      Effect.catch((cause) =>
        Effect.logWarning("failed to count saved themes for telemetry", { cause }).pipe(
          Effect.as(null),
        ),
      ),
    );

    const settingsSummary = Option.isSome(serverSettings)
      ? yield* serverSettings.value.readStored.pipe(
          Effect.map((settings) => {
            const extraAccountCount = Object.entries(settings.providerInstances ?? {}).filter(
              ([instanceId, instance]) =>
                instance.driver !== ACP_REGISTRY_DRIVER_KIND && instanceId !== instance.driver,
            ).length;
            return {
              extraAccountCount,
              devicesEnabled: settings.enableDevices,
              agentDeviceAccess: settings.agentDeviceAccess,
              continueAfterRestart: settings.continueAfterRestart,
            };
          }),
          Effect.catch(() => Effect.succeed(undefined)),
        )
      : undefined;

    const linkedComputerCount = Option.isSome(computerLinks)
      ? yield* computerLinks.value.list.pipe(
          Effect.map((rows) => rows.filter(isUsableLink).length),
          Effect.catch(() => Effect.succeed(undefined)),
        )
      : undefined;

    const pairedDeviceCounts = Option.isSome(relayDevices)
      ? yield* relayDevices.value.listDevices.pipe(
          Effect.map(pairedDeviceCountsProperties),
          Effect.catch(() => Effect.succeed(undefined)),
        )
      : undefined;

    const scheduledTaskCount = Option.isSome(scheduledTaskRepo)
      ? yield* scheduledTaskRepo.value.listTasks.pipe(
          Effect.map((rows) => rows.filter((row) => row.status === "active").length),
          Effect.catch(() => Effect.succeed(undefined)),
        )
      : undefined;

    const connectionCounts = Option.isSome(outsideAgentRepo)
      ? yield* outsideAgentRepo.value.listLive.pipe(
          Effect.map((rows) => ({
            assistantCount: rows.filter((row) => row.kind === "assistant").length,
            outsideAgentCount: rows.filter((row) => row.kind === "local").length,
          })),
          Effect.catch(() => Effect.succeed(undefined)),
        )
      : undefined;

    if (consentRevoked || (consent !== undefined && !consent.isEnabledSync())) {
      return;
    }

    yield* analytics.record("server.boot.heartbeat", {
      threadCount: counts.threadCount,
      projectCount: counts.projectCount,
      ...(counts.leadChatCount !== undefined ? { leadChatCount: counts.leadChatCount } : {}),
      ...(counts.projectsWithBriefCount !== undefined
        ? { projectsWithBriefCount: counts.projectsWithBriefCount }
        : {}),
      ...(counts.projectNoteCount !== undefined
        ? { projectNoteCount: counts.projectNoteCount }
        : {}),
      ...(counts.singleAgentThreadCount !== undefined
        ? { singleAgentThreadCount: counts.singleAgentThreadCount }
        : {}),
      ...(counts.roomThreadCount !== undefined ? { roomThreadCount: counts.roomThreadCount } : {}),
      ...(counts.roomTwoAgentThreadCount !== undefined
        ? { roomTwoAgentThreadCount: counts.roomTwoAgentThreadCount }
        : {}),
      ...(counts.roomThreePlusAgentThreadCount !== undefined
        ? { roomThreePlusAgentThreadCount: counts.roomThreePlusAgentThreadCount }
        : {}),
      savedThemeCount,
      ...(settingsSummary ?? {}),
      ...(linkedComputerCount !== undefined ? { linkedComputerCount } : {}),
      ...(pairedDeviceCounts ?? {}),
      ...(scheduledTaskCount !== undefined ? { scheduledTaskCount } : {}),
      ...(connectionCounts ?? {}),
    });
  }).pipe(
    Effect.ensuring(
      unsubscribeConsent !== undefined ? Effect.sync(unsubscribeConsent) : Effect.void,
    ),
  );
});

export const launchStartupHeartbeat = recordStartupHeartbeat.pipe(
  Effect.annotateSpans({ "startup.phase": "heartbeat.record" }),
  Effect.withSpan("server.startup.heartbeat.record"),
  Effect.ignoreCause({ log: true }),
  Effect.forkScoped,
  Effect.asVoid,
);

export const getAutoBootstrapDefaultModelSelection = (): ModelSelection => ({
  instanceId: ProviderInstanceId.make("codex"),
  model: DEFAULT_MODEL,
});

export const resolveWelcomeBase = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig;
  const segments = serverConfig.cwd.split(/[/\\]/).filter(Boolean);
  const projectName = segments[segments.length - 1] ?? "project";

  return {
    cwd: serverConfig.cwd,
    projectName,
  } as const;
});

export const resolveAutoBootstrapWelcomeTargets = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig;
  const projectionReadModelQuery = yield* ProjectionSnapshotQuery;
  const orchestrationEngine = yield* OrchestrationEngineService;
  const path = yield* Path.Path;

  let bootstrapProjectId: ProjectId | undefined;
  let bootstrapThreadId: ThreadId | undefined;

  if (serverConfig.autoBootstrapProjectFromCwd) {
    yield* Effect.gen(function* () {
      const existingProject = yield* projectionReadModelQuery.getActiveProjectByWorkspaceRoot(
        serverConfig.cwd,
      );
      let nextProjectId: ProjectId;
      let nextProjectDefaultModelSelection: ModelSelection | null;

      if (Option.isNone(existingProject)) {
        const createdAt = DateTime.formatIso(yield* DateTime.now);
        nextProjectId = ProjectId.make(crypto.randomUUID());
        const bootstrapProjectTitle = path.basename(serverConfig.cwd) || "project";
        // Leave new projects unpinned so UI-created threads can follow the
        // active provider instance's live `isDefault` model. The startup
        // thread below still needs a concrete model before provider snapshots
        // are available, so it uses the canonical offline fallback.
        nextProjectDefaultModelSelection = null;
        yield* orchestrationEngine.dispatch({
          type: "project.create",
          commandId: CommandId.make(crypto.randomUUID()),
          projectId: nextProjectId,
          title: bootstrapProjectTitle,
          workspaceRoot: serverConfig.cwd,
          defaultModelSelection: nextProjectDefaultModelSelection,
          createdAt,
        });
      } else {
        nextProjectId = existingProject.value.id;
        nextProjectDefaultModelSelection = existingProject.value.defaultModelSelection;
      }

      const existingThreadId =
        yield* projectionReadModelQuery.getFirstActiveThreadIdByProjectId(nextProjectId);
      if (Option.isNone(existingThreadId)) {
        const createdAt = DateTime.formatIso(yield* DateTime.now);
        const createdThreadId = ThreadId.make(crypto.randomUUID());
        yield* orchestrationEngine.dispatch({
          type: "thread.create",
          commandId: CommandId.make(crypto.randomUUID()),
          threadId: createdThreadId,
          projectId: nextProjectId,
          title: "New thread",
          modelSelection:
            nextProjectDefaultModelSelection ?? getAutoBootstrapDefaultModelSelection(),
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt,
        });
        bootstrapProjectId = nextProjectId;
        bootstrapThreadId = createdThreadId;
      } else {
        bootstrapProjectId = nextProjectId;
        bootstrapThreadId = existingThreadId.value;
      }
    });
  }

  return {
    ...(bootstrapProjectId ? { bootstrapProjectId } : {}),
    ...(bootstrapThreadId ? { bootstrapThreadId } : {}),
  } as const;
});

const resolveStartupBrowserTarget = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig;
  const serverAuth = yield* ServerAuth;
  // Dev servers keep the Vite dev URL: the client is only served there, and
  // that harness retargets by hand anyway.
  // An operator-set advertised host wins outright: inside a container the
  // resolved interfaces are internal addresses no client can reach.
  const baseTarget =
    serverConfig.devUrl?.toString() ??
    resolveAdvertisedServerUrl({
      host: serverConfig.advertisedHost ?? serverConfig.host,
      port: serverConfig.port,
      mode: serverConfig.mode,
    });
  return yield* Effect.succeed(serverConfig.mode === "desktop" ? baseTarget : undefined).pipe(
    Effect.flatMap((target) =>
      target ? Effect.succeed(target) : serverAuth.issueStartupPairingUrl(baseTarget),
    ),
  );
});

const maybeOpenBrowser = (target: string) =>
  Effect.gen(function* () {
    const serverConfig = yield* ServerConfig;
    if (serverConfig.noBrowser) {
      return;
    }
    const externalLauncher = yield* ExternalLauncher.ExternalLauncher;

    yield* externalLauncher.launchBrowser(target).pipe(
      Effect.catch(() =>
        Effect.logInfo("browser auto-open unavailable", {
          hint: `Open ${target} in your browser.`,
        }),
      ),
    );
  });

const runStartupPhase = <A, E, R>(phase: string, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.annotateSpans({ "startup.phase": phase }),
    Effect.withSpan(`server.startup.${phase}`),
  );

export const pauseActiveGoalsForShutdown = Effect.gen(function* () {
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const providerService = yield* ProviderService;
  const orchestrationEngine = yield* OrchestrationEngineService;
  const snapshot = yield* projectionSnapshotQuery.getShellSnapshot({
    includeRepositoryIdentities: false,
  });
  const activeGoalThreads = snapshot.threads.filter((thread) => thread.goal?.status === "active");

  yield* Effect.forEach(
    activeGoalThreads,
    (thread) =>
      pauseActiveThreadGoalForStop({
        // In a room the goal belongs to its owning agent (or the slot holder on legacy goals).
        threadId: participantSessionKey(
          thread.id,
          thread.goal?.participantId !== undefined
            ? thread.goal.participantId
            : (thread.session?.participantId ?? null),
        ),
        projectionSnapshotQuery,
        providerService,
        orchestrationEngine,
      }).pipe(
        Effect.timeout(Duration.seconds(5)),
        Effect.catchCause((cause) =>
          Effect.logWarning("provider.goal.pause-on-shutdown-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      ),
    // Shutdown has one shared desktop grace window, so pause live sessions in
    // parallel instead of allowing batches to outlive that window.
    { concurrency: "unbounded", discard: true },
  );
});

export const makeServerRuntimeStartup = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig;
  const keybindings = yield* Keybindings;
  const orchestrationReactor = yield* OrchestrationReactor;
  // Computer links, when this server has them.
  const computerLinkReactors = yield* Effect.serviceOption(ComputerLinkReactors);
  // Scheduled tasks, when this server has them.
  const scheduledTasks = yield* Effect.serviceOption(ScheduledTasks);
  const projectNotesUndo = yield* Effect.serviceOption(ProjectNotesUndo);
  const pushAlerts = yield* Effect.serviceOption(PushAlerts);
  const assistantEvents = yield* Effect.serviceOption(AssistantEvents);
  const assistantAlerts = yield* Effect.serviceOption(AssistantAlerts);
  const providerSessionReaper = yield* ProviderSessionReaper;
  const threadAutoArchiveSweeper = yield* ThreadAutoArchiveSweeper;
  const continueAtResetSweeper = yield* ContinueAtResetSweeper;
  const pullRequestAutomationWatcher = yield* PullRequestAutomationWatcher;
  const threadPullRequestLinker = yield* ThreadPullRequestLinker;
  const standbyWorktreePool = yield* Effect.serviceOption(StandbyWorktreePool);
  const worktreeAutoCleanupSweeper = yield* Effect.serviceOption(WorktreeAutoCleanupSweeper);
  const lowSpaceWatch = yield* Effect.serviceOption(LowSpaceWatch);
  const automaticGitFetchSupervisor = yield* AutomaticGitFetchSupervisor;
  const sleepInhibitor = yield* SleepInhibitor;
  const projectMedia = yield* ProjectMedia;
  const lifecycleEvents = yield* ServerLifecycleEvents;
  const serverSettings = yield* ServerSettingsService;
  const serverEnvironment = yield* ServerEnvironment;

  const commandGate = yield* makeCommandGate;
  const httpListening = yield* Deferred.make<void>();
  const reactorScope = yield* Scope.make("sequential");

  yield* Effect.addFinalizer(() => Scope.close(reactorScope, Exit.void));
  // Registered after the reactor finalizer so LIFO scope teardown pauses and
  // persists goals while provider sessions and ingestion are still alive.
  yield* Effect.addFinalizer(() =>
    pauseActiveGoalsForShutdown.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider.goal.pause-all-on-shutdown-failed", { cause }),
      ),
    ),
  );

  const startup = Effect.gen(function* () {
    yield* Effect.logDebug("startup phase: starting keybindings runtime");
    yield* runStartupPhase(
      "keybindings.start",
      keybindings.start.pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to start keybindings runtime", {
            path: error.configPath,
            detail: error.detail,
            cause: error.cause,
          }),
        ),
        Effect.forkScoped,
      ),
    );

    yield* Effect.logDebug("startup phase: starting server settings runtime");
    yield* runStartupPhase(
      "settings.start",
      serverSettings.start.pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to start server settings runtime", {
            path: error.settingsPath,
            detail: error.detail,
            cause: error.cause,
          }),
        ),
        Effect.forkScoped,
      ),
    );

    yield* Effect.logDebug("startup phase: starting orchestration reactors");
    yield* runStartupPhase(
      "reactors.start",
      Effect.gen(function* () {
        yield* orchestrationReactor.start().pipe(Scope.provide(reactorScope));
        if (Option.isSome(computerLinkReactors)) {
          yield* computerLinkReactors.value.start().pipe(Scope.provide(reactorScope));
        }
        // After the orchestration reactor settled the sessions the previous
        // process left, so a run whose turn a restart cut off reads as such.
        if (Option.isSome(scheduledTasks)) {
          yield* scheduledTasks.value.start().pipe(Scope.provide(reactorScope));
        }
        if (Option.isSome(projectNotesUndo)) {
          yield* projectNotesUndo.value.start().pipe(Scope.provide(reactorScope));
        }
        // After the scheduler, whose waiting changes it watches.
        if (Option.isSome(pushAlerts)) {
          yield* pushAlerts.value.start().pipe(Scope.provide(reactorScope));
        }
        if (Option.isSome(assistantEvents)) {
          yield* assistantEvents.value.start().pipe(Scope.provide(reactorScope));
        }
        // After the record it sends from.
        if (Option.isSome(assistantAlerts)) {
          yield* assistantAlerts.value.start().pipe(Scope.provide(reactorScope));
        }
        yield* providerSessionReaper.start().pipe(Scope.provide(reactorScope));
        yield* threadAutoArchiveSweeper.start().pipe(Scope.provide(reactorScope));
        // After the orchestration reactor settled the sessions the previous
        // process left, so a thread it continues starts like any other turn.
        yield* continueAtResetSweeper.start().pipe(Scope.provide(reactorScope));
        yield* pullRequestAutomationWatcher.start().pipe(Scope.provide(reactorScope));
        yield* threadPullRequestLinker.start().pipe(Scope.provide(reactorScope));
        yield* automaticGitFetchSupervisor.start().pipe(Scope.provide(reactorScope));
        if (Option.isSome(standbyWorktreePool)) {
          yield* standbyWorktreePool.value.start().pipe(Scope.provide(reactorScope));
        }
        if (Option.isSome(worktreeAutoCleanupSweeper)) {
          yield* worktreeAutoCleanupSweeper.value.start().pipe(Scope.provide(reactorScope));
        }
        if (Option.isSome(lowSpaceWatch)) {
          const tellPhones = Option.match(pushAlerts, {
            onNone: () => () => Effect.succeed([]),
            onSome: ({ sendLowSpace }) => sendLowSpace,
          });
          yield* lowSpaceWatch.value.start(tellPhones).pipe(Scope.provide(reactorScope));
        }
        yield* sleepInhibitor.start().pipe(Scope.provide(reactorScope));
        // Older chats' pictures for the Media tab, a little at a time.
        yield* projectMedia.startChatBackfill().pipe(Scope.provide(reactorScope));
        // Last, once everything above listens: a turn it continues starts
        // like any other.
        yield* orchestrationReactor.continueTurnsCutByRestart;
      }),
    );

    yield* Effect.logDebug("startup phase: ensuring general chats project");
    yield* runStartupPhase(
      "general-chats.ensure",
      ensureGeneralChatsProject().pipe(
        Effect.catch((cause) =>
          Effect.logWarning("failed to ensure the General Chats system project", {
            cause,
          }),
        ),
      ),
    );

    const welcomeBase = yield* resolveWelcomeBase;
    const environment = yield* serverEnvironment.getDescriptor;
    yield* Effect.logDebug("startup phase: preparing welcome payload");
    yield* Effect.logDebug("startup phase: publishing welcome event", {
      environmentId: environment.environmentId,
      cwd: welcomeBase.cwd,
      projectName: welcomeBase.projectName,
    });
    yield* runStartupPhase(
      "welcome.publish",
      lifecycleEvents.publish({
        version: 1,
        type: "welcome",
        payload: {
          environment,
          ...welcomeBase,
        },
      }),
    );

    if (serverConfig.autoBootstrapProjectFromCwd) {
      yield* Effect.forkScoped(
        runStartupPhase(
          "welcome.autobootstrap",
          Effect.gen(function* () {
            const bootstrapTargets = yield* resolveAutoBootstrapWelcomeTargets;
            if (!bootstrapTargets.bootstrapProjectId && !bootstrapTargets.bootstrapThreadId) {
              return;
            }

            yield* Effect.logDebug("startup phase: publishing bootstrapped welcome event", {
              environmentId: environment.environmentId,
              cwd: welcomeBase.cwd,
              projectName: welcomeBase.projectName,
              bootstrapProjectId: bootstrapTargets.bootstrapProjectId,
              bootstrapThreadId: bootstrapTargets.bootstrapThreadId,
            });
            yield* lifecycleEvents.publish({
              version: 1,
              type: "welcome",
              payload: {
                environment,
                ...welcomeBase,
                ...bootstrapTargets,
              },
            });
          }).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("startup auto-bootstrap welcome failed", {
                cause,
              }),
            ),
          ),
        ),
      );
    }
  }).pipe(
    Effect.annotateSpans({
      "server.mode": serverConfig.mode,
      "server.port": serverConfig.port,
      "server.host": serverConfig.host ?? "default",
    }),
    Effect.withSpan("server.startup", { kind: "server", root: true }),
  );

  yield* Effect.forkScoped(
    Effect.gen(function* () {
      const startupExit = yield* Effect.exit(startup);
      if (Exit.isFailure(startupExit)) {
        const error = new ServerRuntimeStartupError({
          message: "Server runtime startup failed before command readiness.",
          cause: startupExit.cause,
        });
        yield* Effect.logError("server runtime startup failed", { cause: startupExit.cause });
        yield* commandGate.failCommandReady(error);
        return;
      }

      yield* Effect.logDebug("Accepting commands");
      yield* commandGate.signalCommandReady;
      yield* Effect.logDebug("startup phase: waiting for http listener");
      yield* runStartupPhase("http.wait", Deferred.await(httpListening));
      yield* Effect.logDebug("startup phase: publishing ready event");
      yield* runStartupPhase(
        "ready.publish",
        lifecycleEvents.publish({
          version: 1,
          type: "ready",
          payload: {
            at: DateTime.formatIso(yield* DateTime.now),
            environment: yield* serverEnvironment.getDescriptor,
          },
        }),
      );

      yield* Effect.logDebug("startup phase: recording startup heartbeat");
      yield* launchStartupHeartbeat;
      if (serverConfig.startupPresentation === "headless") {
        yield* Effect.logDebug("startup phase: headless access info");
        const accessInfo = yield* issueHeadlessServeAccessInfo();
        yield* runStartupPhase(
          "headless.output",
          Console.log(formatHeadlessServeOutput(accessInfo)),
        );
      } else {
        yield* Effect.logDebug("startup phase: browser open check");
        const startupBrowserTarget = yield* resolveStartupBrowserTarget;
        if (serverConfig.mode !== "desktop") {
          yield* Effect.logInfo(
            "Authentication required. Open Threadlines using the pairing URL.",
          ).pipe(Effect.annotateLogs({ pairingUrl: startupBrowserTarget }));
        }
        yield* runStartupPhase("browser.open", maybeOpenBrowser(startupBrowserTarget));
      }
      yield* Effect.logDebug("startup phase: complete");
    }),
  );

  return {
    awaitCommandReady: commandGate.awaitCommandReady,
    markHttpListening: Deferred.succeed(httpListening, undefined),
    enqueueCommand: commandGate.enqueueCommand,
  } satisfies ServerRuntimeStartupShape;
});

export const ServerRuntimeStartupLive = Layer.effect(
  ServerRuntimeStartup,
  makeServerRuntimeStartup,
);
