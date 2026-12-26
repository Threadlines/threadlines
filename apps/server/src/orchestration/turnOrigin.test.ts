import {
  ChildRequestId,
  EMPTY_AGENT_REQUEST_STATE,
  EnvironmentId,
  MessageId,
  OutsideAgentConnectionId,
  RoomAgentRequestId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import { shouldSuggestNextMessage, turnMessageOrigin } from "./turnOrigin.ts";

const USER_THREAD = {
  parentThreadId: null,
  attachedToParent: false,
  remoteOrigin: null,
  outsideOrigin: null,
  outsideWork: [],
  agentRequests: EMPTY_AGENT_REQUEST_STATE,
} as const;

describe("turnMessageOrigin", () => {
  it("counts a message as a person's only when a client app sent it for them", () => {
    expect([
      turnMessageOrigin({ message: { composer: "typed" } }),
      // A plan they chose to implement: not typed, but sent from their device.
      turnMessageOrigin({ message: { sentFrom: { kind: "phone" } } }),
      turnMessageOrigin({ message: { trigger: "accountSwitch" } }),
      // Server-written words with no mark (pull request automation).
      turnMessageOrigin({ message: {} }),
      turnMessageOrigin({ message: { trigger: "usageLimitReset" } }),
    ]).toEqual(["person", "person", "person", "automatic", "automatic"]);
  });

  it("names agents, other threads and task runs before anything else", () => {
    const fromThread = {
      threadId: ThreadId.make("thread-parent"),
      requestId: ChildRequestId.make("request-1"),
      kind: "report" as const,
    };
    const fromOutside = {
      connectionId: OutsideAgentConnectionId.make("connection-1"),
      name: "Claude Code",
    };
    expect([
      turnMessageOrigin({ message: { fromAgent: { participantId: null } } }),
      turnMessageOrigin({ message: { composer: "typed" }, askedByAgent: true }),
      turnMessageOrigin({ message: {}, fromThread }),
      turnMessageOrigin({ message: { fromOutside } }),
      turnMessageOrigin({ message: {}, scheduledTaskId: "task-1" }),
    ]).toEqual(["room_agent", "room_agent", "other_thread", "outside_agent", "task"]);
  });
});

describe("shouldSuggestNextMessage", () => {
  const childReport = {
    threadId: ThreadId.make("thread-child"),
    requestId: ChildRequestId.make("request-1"),
    kind: "report" as const,
  };
  const childRequest = {
    threadId: ThreadId.make("thread-parent"),
    requestId: ChildRequestId.make("request-2"),
    kind: "request" as const,
  };

  it("suggests after any turn whose reply waits for the user, whoever started it", () => {
    const reviewer = { participantId: ThreadParticipantId.make("reviewer") };
    const starts: ReadonlyArray<
      Pick<Parameters<typeof shouldSuggestNextMessage>[0], "origin" | "message">
    > = [
      { origin: "person", message: {} },
      { origin: "other_thread", message: {} },
      { origin: "room_agent", message: { fromAgent: reviewer, requestKind: "reply" } },
      { origin: "automatic", message: { trigger: "serverRestart" } },
      { origin: "automatic", message: { trigger: "verificationRetry" } },
      // The output of a command the user ran from the chat.
      { origin: "automatic", message: { id: MessageId.make("command-output:run-1") } },
      // A pull request fix, or a scheduled run's message sent again with Retry.
      { origin: "automatic", message: {} },
      { origin: "task", message: {} },
    ];
    for (const start of starts) {
      expect(shouldSuggestNextMessage({ ...start, thread: USER_THREAD }), start.origin).toBe(true);
    }
  });

  it("skips replies that go back to another agent, thread or computer", () => {
    expect(
      shouldSuggestNextMessage({
        origin: "room_agent",
        message: {
          fromAgent: { participantId: null },
          requestKind: "hand_off",
        },
        thread: USER_THREAD,
      }),
    ).toBe(false);
    expect(
      shouldSuggestNextMessage({
        origin: "outside_agent",
        message: {},
        thread: USER_THREAD,
      }),
    ).toBe(false);
    const threadsThatAnswerSomeoneElse = [
      {
        ...USER_THREAD,
        parentThreadId: ThreadId.make("thread-parent"),
        attachedToParent: true,
      },
      {
        ...USER_THREAD,
        remoteOrigin: {
          linkDeviceId: "device-remote",
          environmentId: EnvironmentId.make("env-remote"),
          environmentLabel: "Remote Mac",
          threadId: ThreadId.make("thread-remote-parent"),
          threadTitle: "Remote parent",
        },
      },
      {
        ...USER_THREAD,
        outsideOrigin: {
          connectionId: OutsideAgentConnectionId.make("conn-1"),
          name: "Grok Bot",
        },
      },
    ];
    for (const thread of threadsThatAnswerSomeoneElse) {
      for (const origin of ["other_thread", "task", "automatic"] as const) {
        expect(shouldSuggestNextMessage({ origin, message: {}, thread }), origin).toBe(false);
      }
    }
    // Outside work is scoped per participant: another participant's mark does not block primary.
    const otherAgent = ThreadParticipantId.make("agent-outside");
    const outsideWork = [
      {
        participantId: otherAgent,
        since: "2026-11-24T00:00:00.000Z",
        version: 1,
        connections: [
          {
            connectionId: OutsideAgentConnectionId.make("conn-1"),
            name: "Grok Bot",
          },
        ],
      },
    ];
    expect(
      shouldSuggestNextMessage({
        origin: "other_thread",
        message: {},
        participantId: null,
        thread: { ...USER_THREAD, outsideWork },
      }),
    ).toBe(true);
    expect(
      shouldSuggestNextMessage({
        origin: "other_thread",
        message: {},
        participantId: otherAgent,
        thread: { ...USER_THREAD, outsideWork },
      }),
    ).toBe(false);
    // A nested room reply back to an agent still answering an outer hand-off.
    const nestedAgent = ThreadParticipantId.make("agent-b");
    expect(
      shouldSuggestNextMessage({
        origin: "room_agent",
        message: {
          fromAgent: { participantId: ThreadParticipantId.make("agent-c") },
          requestKind: "reply",
        },
        participantId: nestedAgent,
        thread: {
          ...USER_THREAD,
          agentRequests: {
            ...EMPTY_AGENT_REQUEST_STATE,
            chainEpoch: 1,
            open: [
              {
                requestId: RoomAgentRequestId.make("req-outer"),
                kind: "hand_off",
                status: "running",
                from: { participantId: null },
                to: { participantId: nestedAgent },
                callerTurnId: TurnId.make("turn-1"),
                requestMessageId: MessageId.make("msg-1"),
                chainEpoch: 1,
                createdAt: "2026-11-24T00:00:00.000Z",
              },
            ],
          },
        },
      }),
    ).toBe(false);
  });

  it("suggests on continues and room replies in a thread that answers someone else when they carry forward a person's turn", () => {
    const attachedChild = {
      ...USER_THREAD,
      parentThreadId: ThreadId.make("thread-parent"),
      attachedToParent: true,
    };
    const msg = (
      id: string,
      extra: Partial<{
        readonly role: "user" | "assistant";
        readonly turnId: TurnId | null;
        readonly participantId: ThreadParticipantId | null;
        readonly composer: "typed";
        readonly fromThread: typeof childRequest | typeof childReport;
        readonly fromAgent: { readonly participantId: ThreadParticipantId | null };
        readonly requestKind: "hand_off" | "reply";
        readonly requestOutcome: "cancelled";
        readonly trigger:
          | "serverRestart"
          | "usageLimitReset"
          | "accountSwitch"
          | "verificationRetry";
        readonly notSent: true;
      }> = {},
    ) => ({
      id: MessageId.make(id),
      role: extra.role ?? ("user" as const),
      turnId: extra.turnId ?? null,
      ...extra,
    });

    // Person sent a message in an attached child, then a server restart continued it
    // (skipping an intervening cancelled queued parent request that never ran).
    const restartAfterPerson = msg("msg-restart", { trigger: "serverRestart" });
    expect(
      shouldSuggestNextMessage({
        origin: "automatic",
        message: restartAfterPerson,
        thread: {
          ...attachedChild,
          messages: [
            msg("msg-parent-req", { fromThread: childRequest }),
            msg("msg-person", { composer: "typed" }),
            msg("msg-cancelled-parent-req", {
              fromThread: childRequest,
              requestOutcome: "cancelled",
            }),
            msg("msg-assistant", { role: "assistant", turnId: TurnId.make("turn-1") }),
            restartAfterPerson,
          ],
        },
      }),
    ).toBe(true);

    // Chained continues (limit reset then restart) and a room reply for a person's turn qualify too.
    const astra = ThreadParticipantId.make("agent-astra");
    const chainedRestart = msg("msg-restart-2", { trigger: "serverRestart" });
    expect(
      shouldSuggestNextMessage({
        origin: "automatic",
        message: chainedRestart,
        thread: {
          ...attachedChild,
          messages: [
            msg("msg-person", { composer: "typed" }),
            msg("msg-handoff", {
              participantId: astra,
              fromAgent: { participantId: null },
              requestKind: "hand_off",
            }),
            msg("msg-reply", { fromAgent: { participantId: astra }, requestKind: "reply" }),
            msg("msg-limit", { trigger: "usageLimitReset" }),
            chainedRestart,
          ],
        },
      }),
    ).toBe(true);

    const roomReplyAfterPerson = msg("msg-reply", {
      fromAgent: { participantId: astra },
      requestKind: "reply",
    });
    expect(
      shouldSuggestNextMessage({
        origin: "room_agent",
        message: roomReplyAfterPerson,
        thread: {
          ...attachedChild,
          messages: [
            msg("msg-person", { composer: "typed" }),
            msg("msg-handoff", {
              participantId: astra,
              fromAgent: { participantId: null },
              requestKind: "hand_off",
            }),
            roomReplyAfterPerson,
          ],
        },
      }),
    ).toBe(true);

    // Output of a command the user ran, or a failed check's retry, carries on the turn before
    // it, even with an earlier one in between. On a parent's request, it does not qualify.
    const results = [
      [msg("command-output:run-1"), msg("command-output:run-2")],
      [
        msg("msg-retry-1", { trigger: "verificationRetry" }),
        msg("msg-retry-2", { trigger: "verificationRetry" }),
      ],
    ] as const;
    for (const [first, second] of results) {
      const suggestsAfter = (starter: ReturnType<typeof msg>) =>
        shouldSuggestNextMessage({
          origin: "automatic",
          message: second,
          thread: { ...attachedChild, messages: [starter, first, second] },
        });
      expect(suggestsAfter(msg("msg-person", { composer: "typed" })), second.id).toBe(true);
      expect(suggestsAfter(msg("msg-parent-req", { fromThread: childRequest })), second.id).toBe(
        false,
      );
    }

    // Continuing a parent request (even after an earlier person turn, a steered aside, or a restart) does not qualify.
    const limitAfterParent = msg("msg-limit-parent", { trigger: "usageLimitReset" });
    const restartAfterParentLimit = msg("msg-restart-parent", { trigger: "serverRestart" });
    expect(
      shouldSuggestNextMessage({
        origin: "automatic",
        message: restartAfterParentLimit,
        thread: {
          ...attachedChild,
          messages: [
            msg("msg-old-person", { composer: "typed" }),
            msg("msg-parent-req", { fromThread: childRequest }),
            msg("msg-steered-person", { composer: "typed", turnId: TurnId.make("turn-parent") }),
            limitAfterParent,
            restartAfterParentLimit,
          ],
        },
      }),
    ).toBe(false);
  });
});
