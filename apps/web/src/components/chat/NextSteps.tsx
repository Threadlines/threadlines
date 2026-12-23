/**
 * What a new install is offered under its first answer: a reply to send, and a
 * second agent to check the answer. One quiet row above the message box, in
 * the first thread only, gone once it is used or closed (gettingStarted.ts).
 *
 * @module NextSteps
 */
import { scopeThreadRef } from "@threadlines/client-runtime";
import type {
  EnvironmentId,
  OrchestrationThreadParticipant,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@threadlines/contracts";
import { XIcon } from "lucide-react";
import { useEffect } from "react";

import {
  composerDraftHasUserContent,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { usePrimaryEnvironmentId } from "../../environments/primary";
import {
  closeGettingStarted,
  followUpFor,
  type NextStepFollowUp,
  recordNextStep,
  useGettingStarted,
} from "../../gettingStarted";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { hasRoomHistory } from "../../rooms";
import { selectSidebarThreadSummaryByRef, useStore } from "../../store";
import { isAutoArchiveProtectedThread } from "../../threadAutoArchive";
import type { Thread } from "../../types";
import { isProviderReady } from "../settings/agentStatus";
import { getDriverOption } from "../settings/providerDriverMeta";
import { hasOpenSetupChoice } from "../setup/agentSetup.logic";
import { Button } from "../ui/button";
import { suggestionOf } from "./firstChat";

/** What the row offers about another agent. */
export type SecondAgentOffer =
  | { readonly kind: "ask"; readonly entry: ProviderInstanceEntry }
  | { readonly kind: "add" };

export interface NextStepsOffer {
  readonly followUp: NextStepFollowUp | null;
  readonly secondAgent: SecondAgentOffer | null;
}

/** An agent of another kind that can take a message now, with no question of its own open. */
export function readySecondAgent(
  entries: ReadonlyArray<ProviderInstanceEntry>,
  ownDriver: ProviderDriverKind | undefined,
): ProviderInstanceEntry | null {
  return (
    entries.find(
      (entry) =>
        entry.driverKind !== ownDriver &&
        entry.isAvailable &&
        isProviderReady(entry.snapshot) &&
        !hasOpenSetupChoice(entry.snapshot),
    ) ?? null
  );
}

/** The first thread's own turns: past this many messages the user has found their way. */
const LAST_MESSAGE_WITH_OFFER = 2;

/**
 * What to offer in this thread now, or null. `isQuiet` is the chat view's own
 * reading that nothing is running, waiting or being sent.
 */
export function useNextSteps(input: {
  readonly environmentId: EnvironmentId;
  readonly thread: Thread | undefined;
  readonly isQuiet: boolean;
  readonly changedFiles: boolean;
  readonly roomsEnabled: boolean;
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly composerTarget: ComposerThreadTarget;
}): NextStepsOffer | null {
  const { environmentId, thread, instanceEntries, composerTarget } = input;
  const record = useGettingStarted();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const threadId = thread?.id ?? null;
  const isFirstThread =
    record !== null &&
    record.environmentId === environmentId &&
    record.threadId === threadId &&
    !record.closed.includes("next_steps");
  // Whatever else in the thread waits for the user or for work comes first.
  const isBusy = useStore((state) => {
    if (!isFirstThread || threadId === null) return true;
    const summary = selectSidebarThreadSummaryByRef(state, scopeThreadRef(environmentId, threadId));
    return !summary || isAutoArchiveProtectedThread({ ...summary, pinnedAt: null });
  });
  const hasContent = useComposerDraftStore(
    (state) => isFirstThread && composerDraftHasUserContent(state.getComposerDraft(composerTarget)),
  );
  if (
    !isFirstThread ||
    !input.isQuiet ||
    isBusy ||
    hasContent ||
    thread === undefined ||
    thread.latestTurn?.state !== "completed" ||
    thread.voiceActive === true ||
    (thread.agentRequests?.open.length ?? 0) > 0 ||
    (thread.childRequests?.open.length ?? 0) > 0 ||
    hasRoomHistory(thread)
  ) {
    return null;
  }
  const sent = thread.messages.filter((message) => message.role === "user");
  if (sent.length === 0 || sent.length > LAST_MESSAGE_WITH_OFFER) return null;

  const followUp =
    sent.length === 1
      ? followUpFor({
          suggestion: suggestionOf(sent[0]!.text),
          changedFiles: input.changedFiles,
        })
      : null;
  const ownDriver = instanceEntries.find(
    (entry) => entry.instanceId === thread.modelSelection.instanceId,
  )?.driverKind;
  const ready = input.roomsEnabled ? readySecondAgent(instanceEntries, ownDriver) : null;
  const secondAgent: SecondAgentOffer | null = !input.roomsEnabled
    ? null
    : ready
      ? { kind: "ask", entry: ready }
      : // Installing and signing in act on this computer only.
        environmentId === primaryEnvironmentId
        ? { kind: "add" }
        : null;
  return followUp || secondAgent ? { followUp, secondAgent } : null;
}

export function NextSteps({
  offer,
  addingAgent,
  onFollowUp,
  onAsk,
  onAdd,
}: {
  readonly offer: NextStepsOffer;
  /** The agent is joining the thread; its message goes out when it has. */
  readonly addingAgent: boolean;
  readonly onFollowUp: (prompt: string) => void;
  readonly onAsk: (instanceId: ProviderInstanceId) => void;
  readonly onAdd: () => void;
}) {
  const { followUp, secondAgent } = offer;
  const hasFollowUp = followUp !== null;
  const secondAgentKind = secondAgent?.kind ?? "none";
  useEffect(() => {
    recordNextStep({
      kind: "next_steps_shown",
      followUp: hasFollowUp,
      secondAgent: secondAgentKind,
    });
  }, [hasFollowUp, secondAgentKind]);
  const askEntry = secondAgent?.kind === "ask" ? secondAgent.entry : null;
  const Icon = askEntry ? getDriverOption(askEntry.driverKind)?.icon : undefined;
  return (
    <div className="mb-2 flex items-start gap-2" data-testid="next-steps">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          {followUp ? (
            <Button
              size="sm"
              variant="outline"
              disabled={addingAgent}
              onClick={() => {
                recordNextStep({ kind: "next_steps_clicked", action: "follow_up" });
                onFollowUp(followUp.prompt);
              }}
            >
              {followUp.label}
            </Button>
          ) : null}
          {askEntry ? (
            <Button
              size="sm"
              variant="outline"
              disabled={addingAgent}
              onClick={() => {
                recordNextStep({ kind: "next_steps_clicked", action: "ask_agent" });
                onAsk(askEntry.instanceId);
              }}
            >
              {Icon ? <Icon aria-hidden /> : null}
              {addingAgent
                ? `Adding ${askEntry.displayName}…`
                : `Ask ${askEntry.displayName} to check this`}
            </Button>
          ) : secondAgent ? (
            <Button
              size="sm"
              variant="outline"
              disabled={addingAgent}
              onClick={() => {
                recordNextStep({ kind: "next_steps_clicked", action: "add_agent" });
                onAdd();
              }}
            >
              Add a second agent to check this
            </Button>
          ) : null}
        </div>
        {askEntry ? (
          <p className="mt-1.5 text-xs text-muted-foreground select-none">
            {askEntry.displayName} joins this thread. After that, you can't revert messages here.
          </p>
        ) : null}
      </div>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label="Hide next steps"
        className="shrink-0 text-muted-foreground"
        onClick={() => {
          recordNextStep({ kind: "next_steps_clicked", action: "close" });
          closeGettingStarted("next_steps");
        }}
      >
        <XIcon />
      </Button>
    </div>
  );
}

/** Whether an agent asked to join is in the thread now. */
export function hasJoined(
  participants: ReadonlyArray<OrchestrationThreadParticipant> | undefined,
  id: OrchestrationThreadParticipant["id"],
): boolean {
  return participants?.some((agent) => agent.id === id && agent.leftAt === null) === true;
}
