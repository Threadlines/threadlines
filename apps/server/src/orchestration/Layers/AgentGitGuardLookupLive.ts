/**
 * Live implementation of `agentGitGuardLookup`, wired once orchestration
 * projections and `ServerSettingsService` are running (mirrors
 * `OutsideWorkLookupLive`).
 */
import type { OrchestrationThread, ThreadId, ThreadParticipantId } from "@threadlines/contracts";
import type { AgentDeviceShellLaunchKind } from "@threadlines/shared/agentDeviceGuardrails";
import {
  evaluateAgentGitInspection,
  hasAnyRestrictionForPolicy,
  hasConfiguredRuleForInspection,
  resolveActiveAgentGitScopes,
  type AgentGitCommandInspection,
  type AgentGitGuardVerdict,
  type AgentGitRulesConfig,
} from "@threadlines/shared/agentGitGuardrails";
import { isAttachedChild } from "@threadlines/shared/childThreads";
import { resolveEffectiveSourceControlSettings } from "@threadlines/shared/serverSettings";
import { parseSessionKey, sessionSlotParticipantId } from "@threadlines/shared/threadParticipants";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import {
  agentDeviceGuardLookup,
  type AgentDeviceGuardProvider,
} from "../../provider/agentDeviceGuardLookup.ts";
import { agentGitGuardLookup } from "../../provider/agentGitGuardLookup.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { makeDailyAnalyticsCounter } from "../../telemetry/DailyCounter.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { continuesPersonTurn } from "../turnOrigin.ts";

function firstBlockedRuleForInspection(
  inspection: AgentGitCommandInspection,
): "forcePush" | "push" | "commits" | "pullRequests" | "aiTrailers" {
  if (inspection.forcePush) return "forcePush";
  if (inspection.push) return "push";
  if (inspection.commits) return "commits";
  if (inspection.pullRequests) return "pullRequests";
  return "aiTrailers";
}

function goalActiveForParticipant(
  thread: Pick<OrchestrationThread, "goal" | "session">,
  participantId: ThreadParticipantId | null,
): boolean {
  const goal = thread.goal;
  if (goal === null || goal.status !== "active") {
    return false;
  }
  const ownerParticipantId =
    goal.participantId !== undefined
      ? goal.participantId
      : sessionSlotParticipantId(thread.session);
  return ownerParticipantId === participantId;
}

export const AgentGitGuardLookupLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const snapshots = yield* ProjectionSnapshotQuery;
    const settingsService = yield* ServerSettingsService;

    const loadThreadForSession = (threadId: ThreadId) =>
      Effect.gen(function* () {
        const shell = yield* snapshots.getThreadShellById(threadId);
        if (Option.isSome(shell)) {
          return { shell: shell.value, detail: undefined as OrchestrationThread | undefined };
        }
        const detail = yield* snapshots.getThreadDetailById(threadId, { includeArchived: true });
        if (Option.isSome(detail)) {
          return { shell: detail.value, detail: detail.value };
        }
        return null;
      });

    const resolvePolicyForSession = (sessionKey: ThreadId) =>
      Effect.gen(function* () {
        const settings = yield* settingsService.getSettings;
        const target = parseSessionKey(sessionKey);
        const loaded = yield* loadThreadForSession(target.threadId);
        if (loaded === null) {
          return null;
        }
        const { shell } = loaded;
        const effective = resolveEffectiveSourceControlSettings(settings, shell.projectId);
        const rules: AgentGitRulesConfig = {
          blockCommitsIn: effective.agentGitBlockCommitsIn,
          blockPushIn: effective.agentGitBlockPushIn,
          blockPullRequestsIn: effective.agentGitBlockPullRequestsIn,
          blockForcePushIn: effective.agentGitBlockForcePushIn,
          blockAiTrailers: effective.agentGitBlockAiTrailers,
        };

        const activeTurn = agentGitGuardLookup.getActiveTurn(sessionKey);
        const goalActive =
          goalActiveForParticipant(shell, target.participantId) ||
          agentGitGuardLookup.hasPendingGoal(sessionKey);

        let isPersonTurn = activeTurn?.origin === "person" || activeTurn?.continuesPerson === true;
        if (!isPersonTurn && activeTurn === undefined && (shell.scheduledRun ?? null) !== null) {
          const detail =
            loaded.detail ??
            Option.getOrUndefined(
              yield* snapshots.getThreadDetailById(target.threadId, { includeArchived: true }),
            );
          if (detail !== undefined) {
            isPersonTurn = continuesPersonTurn({
              messages: detail.messages,
              queuedMessageIds: new Set(
                (detail.queuedFollowUps ?? []).map((entry) => entry.messageId),
              ),
              currentMessageId: undefined,
              participantId: target.participantId,
            });
          }
        }

        const activeScopes = resolveActiveAgentGitScopes({
          goalActive,
          isAttachedChild: isAttachedChild(shell),
          hasRemoteOrigin: (shell.remoteOrigin ?? null) !== null,
          stopsWithParent: shell.stopsWithParent === true,
          hasScheduledRun: (shell.scheduledRun ?? null) !== null,
          turnOrigin: activeTurn?.origin,
          fromThreadKind: activeTurn?.fromThreadKind,
          scheduledTaskId: activeTurn?.scheduledTaskId,
          isPersonTurn,
        });

        return { activeScopes, rules };
      });

    const AI_TRAILERS_INSPECTION: AgentGitCommandInspection = {
      commits: false,
      push: false,
      forcePush: false,
      pullRequests: false,
      aiTrailers: true,
    };

    const ALL_ACTIONS_INSPECTION: AgentGitCommandInspection = {
      commits: true,
      push: true,
      forcePush: true,
      pullRequests: true,
      aiTrailers: true,
    };

    const deviceShellRedirectCounter = yield* makeDailyAnalyticsCounter<{
      readonly kind: AgentDeviceShellLaunchKind;
      readonly provider: AgentDeviceGuardProvider;
    }>({
      event: "device.shell_redirects",
      keyOf: ({ kind, provider }) => `${kind}\u0000${provider}`,
    });

    yield* agentDeviceGuardLookup.provide({
      areDeviceToolsEnabled: () =>
        settingsService.getSettings.pipe(
          Effect.map((settings) => settings.enableDevices && settings.agentDeviceAccess),
          Effect.orElseSucceed(() => false),
        ),
      onRedirect: (event) => {
        deviceShellRedirectCounter.increment(event);
      },
    });

    yield* agentGitGuardLookup.provide({
      resolvePolicy: (sessionKey) =>
        resolvePolicyForSession(sessionKey).pipe(Effect.orElseSucceed(() => null)),

      isAttributionBlocked: (sessionKey) =>
        Effect.gen(function* () {
          const settings = yield* settingsService.getSettings;
          if (!hasConfiguredRuleForInspection(settings, AI_TRAILERS_INSPECTION)) {
            return false;
          }
          const policy = yield* resolvePolicyForSession(sessionKey);
          return policy === null ? true : policy.rules.blockAiTrailers;
        }).pipe(Effect.orElseSucceed(() => true)),

      hasAnyRestriction: (sessionKey) =>
        Effect.gen(function* () {
          const settings = yield* settingsService.getSettings;
          if (!hasConfiguredRuleForInspection(settings, ALL_ACTIONS_INSPECTION)) {
            return false;
          }
          const policy = yield* resolvePolicyForSession(sessionKey);
          return policy === null ? true : hasAnyRestrictionForPolicy(policy);
        }).pipe(Effect.orElseSucceed(() => true)),

      checkInspection: ({ sessionKey, inspection }) =>
        Effect.gen(function* () {
          const settings = yield* settingsService.getSettings;
          if (!hasConfiguredRuleForInspection(settings, inspection)) {
            return { allowed: true } satisfies AgentGitGuardVerdict;
          }

          const policy = yield* resolvePolicyForSession(sessionKey);
          if (policy === null) {
            // A rule is configured on this computer or one of its projects,
            // and the thread could not be loaded to determine its project or
            // scope: fail closed rather than letting a restricted write run.
            return {
              allowed: false,
              rule: firstBlockedRuleForInspection(inspection),
              matchingScopes: [],
              reason:
                "Blocked by Agent Git rules: Threadlines could not verify this thread's project and active run scope.",
            } satisfies AgentGitGuardVerdict;
          }

          return evaluateAgentGitInspection(inspection, policy);
        }).pipe(
          Effect.catch(() =>
            Effect.succeed({
              allowed: false,
              rule: firstBlockedRuleForInspection(inspection),
              matchingScopes: [],
              reason:
                "Blocked by Agent Git rules: Threadlines could not read active rules to verify this command.",
            } satisfies AgentGitGuardVerdict),
          ),
        ),
    });
  }),
);
