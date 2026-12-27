/**
 * A new install's short list at the foot of the threads: four things worth
 * trying, ticked off by doing them. It closes for good, or stays away once
 * everything is done (gettingStarted.ts).
 *
 * @module GettingStartedList
 */
import { scopedThreadKey, scopeThreadRef } from "@threadlines/client-runtime";
import type { GettingStartedStep, ScopedThreadRef } from "@threadlines/contracts";
import { useNavigate } from "@tanstack/react-router";
import { CheckIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { usePrimaryEnvironmentId } from "../../environments/primary";
import {
  closeGettingStarted,
  GETTING_STARTED_STEPS,
  markStepsDone,
  recordNextStep,
  stepsDoneByThreads,
  useGettingStarted,
} from "../../gettingStarted";
import { useAuthAccess, usePrimarySessionAccess } from "../../hooks/useAuthAccess";
import { useRoomsEnabled } from "../../hooks/useRoomsEnabled";
import { cn } from "../../lib/utils";
import { nextPlaceArrivalHash } from "../../placeArrival";
import {
  selectBootstrapCompleteForActiveEnvironment,
  selectSidebarThreadsAcrossEnvironments,
  selectSidebarThreadSummaryByRef,
  selectThreadByRef,
  selectThreadDetailLoaded,
  useStore,
} from "../../store";
import { isAutoArchiveProtectedThread } from "../../threadAutoArchive";
import { buildThreadRouteParams } from "../../threadRoutes";
import type { SidebarThreadSummary } from "../../types";
import { useSecondAgentDialogStore } from "../chat/secondAgentDialogStore";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

const STEP_LABEL: Record<GettingStartedStep, string> = {
  answer: "Get your first answer",
  second_agent: "Have a second agent check it",
  another_thread: "Start another thread",
  phone: "Connect your phone",
};

/** Whether this window may let a phone in: the same rule Settings has for it. */
function useCanConnectPhone(enabled: boolean): boolean {
  const hasOwnComputer = usePrimaryEnvironmentId() !== null;
  return usePrimarySessionAccess(enabled && hasOwnComputer).role === "owner";
}

/**
 * Whether the thread has an answer to check. A stopped turn leaves the ones
 * before it, which only the thread's messages tell. Until those have loaded,
 * an answer in any thread counts.
 */
function hasAnswer(
  threadRef: ScopedThreadRef,
  { latestTurn }: SidebarThreadSummary,
  anyThreadAnswered: boolean,
): boolean {
  if (latestTurn?.state === "completed") return true;
  const state = useStore.getState();
  return selectThreadDetailLoaded(state, threadRef)
    ? (selectThreadByRef(state, threadRef)?.messages.some(({ role }) => role === "assistant") ??
        false)
    : anyThreadAnswered;
}

export function GettingStartedList({
  onNewThread,
  onNavigate,
}: {
  readonly onNewThread: () => void;
  /** Closes the sidebar where it covers the chat. */
  readonly onNavigate: () => void;
}) {
  const record = useGettingStarted();
  const loaded = useStore(selectBootstrapCompleteForActiveEnvironment);
  const navigate = useNavigate();
  const roomsEnabled = useRoomsEnabled(record?.environmentId);
  const canConnectPhone = useCanConnectPhone(record !== null);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const firstThreadRef =
    record === null ? null : scopeThreadRef(record.environmentId, record.threadId);
  const firstThread = useStore((state) =>
    firstThreadRef === null ? undefined : selectSidebarThreadSummaryByRef(state, firstThreadRef),
  );
  const steps = GETTING_STARTED_STEPS.filter(
    (step) =>
      record?.done.includes(step) ||
      (step === "phone"
        ? canConnectPhone
        : step === "second_agent"
          ? roomsEnabled && firstThread !== undefined && firstThread.archivedAt === null
          : true),
  );
  const isComplete = record !== null && steps.every((step) => record.done.includes(step));
  const nextStep = steps.find((step) => !record?.done.includes(step));
  // The last tick stays on screen until the app closes; it isn't pulled away.
  const [wasOpen, setWasOpen] = useState(false);
  if (record !== null && loaded && !isComplete && !wasOpen) setWasOpen(true);
  if (record === null || !loaded || record.closed.includes("list") || (isComplete && !wasOpen)) {
    return null;
  }

  const open = (step: GettingStartedStep) => {
    if (step === "another_thread") {
      onNewThread();
      return;
    }
    onNavigate();
    if (step === "phone") {
      void navigate({
        to: "/settings/connections",
        hash: nextPlaceArrivalHash("connections.connectDevice"),
      });
      return;
    }
    if (firstThreadRef === null) return;
    // On another computer the thread opens alone: installs act on this one.
    if (step === "second_agent" && firstThread?.environmentId === primaryEnvironmentId) {
      // The thread may be open already, so a click that can't do more says why.
      if (isAutoArchiveProtectedThread({ ...firstThread, pinnedAt: null })) {
        toastManager.add({
          type: "info",
          title: "The thread is busy",
          description: "Try again when this thread is ready.",
        });
      } else if (hasAnswer(firstThreadRef, firstThread, record.done.includes("answer"))) {
        useSecondAgentDialogStore.getState().open(scopedThreadKey(firstThreadRef));
      } else {
        toastManager.add({
          type: "info",
          title: "Nothing to check yet",
          description: "Get an answer in this thread first.",
        });
      }
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(firstThreadRef),
    });
  };

  return (
    <section
      aria-labelledby="getting-started-title"
      className="mt-4 pb-1 select-none"
      data-testid="getting-started"
    >
      <div className="flex h-7 items-center gap-1 pr-2 pl-3">
        <h2
          id="getting-started-title"
          className="min-w-0 flex-1 truncate text-[11px] font-medium text-muted-foreground"
        >
          Getting started
        </h2>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Close getting started"
          className="text-muted-foreground"
          onClick={() => {
            recordNextStep({ kind: "next_steps_list_closed" });
            closeGettingStarted("list");
          }}
        >
          <XIcon />
        </Button>
      </div>
      <ul>
        {steps.map((step) => {
          const isDone = record.done.includes(step);
          const row = (
            <>
              <StepNode state={isDone ? "done" : step === nextStep ? "next" : "later"} />
              <span className="min-w-0 flex-1 truncate">{STEP_LABEL[step]}</span>
            </>
          );
          const rowClassName =
            "flex h-7 w-full items-center gap-2 px-3 text-left text-xs pointer-coarse:h-11";
          return (
            <li
              key={step}
              // The thread from this step's node to the next one's.
              className={cn(
                "relative not-last:after:pointer-events-none not-last:after:absolute not-last:after:top-[calc(50%+9px)] not-last:after:left-[19px] not-last:after:h-[calc(100%-18px)] not-last:after:w-px",
                isDone ? "after:bg-primary-graph/60" : "after:bg-muted-foreground/30",
              )}
            >
              {isDone ? (
                <span className={cn(rowClassName, "text-muted-foreground")}>
                  {row}
                  <span className="sr-only">Done</span>
                </span>
              ) : (
                <button
                  type="button"
                  className={cn(
                    rowClassName,
                    "cursor-pointer text-foreground transition-colors hover:bg-sidebar-accent focus-ring focus-visible:ring-inset",
                  )}
                  onClick={() => open(step)}
                >
                  {row}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** A step's node on the list's thread: walked, the one to take now, or still ahead. */
function StepNode({ state }: { readonly state: "done" | "next" | "later" }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-3.5 shrink-0 items-center justify-center rounded-full",
        state === "done" && "bg-primary-graph/20 text-primary-readable",
        state === "next" && "border-[1.5px] border-primary-graph",
        state === "later" && "border border-muted-foreground/45",
      )}
    >
      {state === "done" ? <CheckIcon className="size-2.5" strokeWidth={3} /> : null}
    </span>
  );
}

/** Ticks the steps off as they happen, whether or not the list is on screen. */
export function GettingStartedRuntime() {
  const record = useGettingStarted();
  if (record === null || GETTING_STARTED_STEPS.every((step) => record.done.includes(step))) {
    return null;
  }
  return (
    <>
      <ThreadStepsWatch />
      {record.done.includes("phone") ? null : <PhoneStepWatch />}
    </>
  );
}

function ThreadStepsWatch() {
  const loaded = useStore(selectBootstrapCompleteForActiveEnvironment);
  const steps = useStore(
    useShallow((state) => stepsDoneByThreads(selectSidebarThreadsAcrossEnvironments(state))),
  );
  useEffect(() => {
    if (loaded) markStepsDone(steps);
  }, [loaded, steps]);
  return null;
}

function PhoneStepWatch() {
  const { clientSessions } = useAuthAccess(useCanConnectPhone(true));
  const hasPhone = clientSessions.some(
    ({ current, role, client }) =>
      !current &&
      role !== "peer" &&
      (client.deviceType === "mobile" || client.deviceType === "tablet"),
  );
  useEffect(() => {
    if (hasPhone) markStepsDone(["phone"]);
  }, [hasPhone]);
  return null;
}
