import { it } from "@effect/vitest";
import {
  ApprovalRequestId,
  ProviderDriverKind,
  type ProviderRuntimeEvent,
} from "@threadlines/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { describe, expect } from "vite-plus/test";

import {
  completedTurns,
  replyTo,
  startAgy,
  subagentStatuses,
  TEST_BEYOND_SETTLE_MS,
  testServices,
} from "./AntigravityTurns.test-harness.ts";
import { makeAntigravityDescriptor } from "../acp/AntigravityAcpSupport.ts";

describe("Antigravity turns", () => {
  it.live(
    "keeps a turn working while its command runs, then shows the reply the agent starts by itself",
    () =>
      Effect.gen(function* () {
        const agy = yield* startAgy("background");
        const { turnId } = yield* agy.adapter.sendTurn({
          threadId: agy.threadId,
          input: "build it",
          attachments: [],
        });
        // The prompt has answered, the command still runs: the turn is open.
        yield* agy.waitFor((events) => replyTo(events, turnId).includes("I'll report"));
        yield* Effect.sleep("200 millis");
        expect(completedTurns(agy.events)).toHaveLength(0);
        const [running] = yield* agy.adapter.listSessions();
        expect(running?.status).toBe("running");
        // The prompt's tokens are written as it answers, not when the hold ends.
        expect(agy.usage.map((entry) => entry.turnId)).toEqual([turnId]);

        yield* agy.waitFor((events) => completedTurns(events).length === 1);
        expect(replyTo(agy.events, turnId)).toContain("The build passed.");
        expect(completedTurns(agy.events)[0]).toMatchObject({
          turnId,
          payload: { state: "completed" },
        });
        // One turn: the agent's reply did not open a second.
        expect(agy.events.filter((event) => event.type === "turn.started")).toHaveLength(1);
        // Input is input plus cached reads; thinking sits inside output.
        expect(agy.usage).toEqual([
          expect.objectContaining({
            turnId,
            totals: {
              uncachedInputTokens: 1_000,
              cachedInputTokens: 4_000,
              cacheCreationTokens: 0,
              outputTokens: 50,
              reasoningTokens: 20,
            },
          }),
        ]);
        // The context meter reads Antigravity's usage_update.
        expect(
          agy.events.find((event) => event.type === "thread.token-usage.updated"),
        ).toMatchObject({ payload: { usage: { usedTokens: 9_000, maxTokens: 1_048_576 } } });
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("stops a turn held by a running command, once, and cancels the command", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("hang");
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "build it",
        attachments: [],
      });
      yield* agy.waitFor((events) => replyTo(events, turnId).includes("I'll report"));
      yield* Effect.sleep("300 millis");
      expect(completedTurns(agy.events)).toHaveLength(0);

      yield* agy.adapter.interruptTurn(agy.threadId);
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      // Long enough for a second settle to show if there were one.
      yield* Effect.sleep(Duration.millis(TEST_BEYOND_SETTLE_MS));
      expect(completedTurns(agy.events)).toEqual([
        expect.objectContaining({
          turnId,
          payload: { state: "cancelled", stopReason: "cancelled" },
        }),
      ]);
      // The CLI's cancellation notice, after the stop, opens no turn of its own.
      expect(agy.events.filter((event) => event.type === "turn.started")).toHaveLength(1);
      expect(JSON.stringify(agy.events)).not.toContain("cancelled by the client");
      const frames = yield* agy.frames();
      expect(frames.filter((frame) => frame.method === "session/cancel")).toHaveLength(1);
      const [idle] = yield* agy.adapter.listSessions();
      expect(idle?.status).toBe("ready");
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live(
    "holds a turn for a launched subagent until its report ends, with no records to read",
    () =>
      Effect.gen(function* () {
        const agy = yield* startAgy("subagent");
        const { turnId } = yield* agy.adapter.sendTurn({
          threadId: agy.threadId,
          input: "find the flaky test",
          attachments: [],
        });
        yield* agy.waitFor((events) => completedTurns(events).length === 1);
        expect(replyTo(agy.events, turnId)).toContain("The researcher found it.");
        expect(completedTurns(agy.events)[0]?.turnId).toBe(turnId);
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("shows each subagent with its role, prompt, report and steps", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("subagent-records");
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "find and review the flaky test",
        attachments: [],
      });
      // The first report and the reply to it leave the second subagent at work.
      yield* agy.waitFor((events) => replyTo(events, turnId).includes("The researcher found it."));
      yield* Effect.sleep(Duration.millis(TEST_BEYOND_SETTLE_MS));
      expect(completedTurns(agy.events)).toHaveLength(0);
      expect(subagentStatuses(agy.events)).toEqual({
        call_research: "completed",
        call_review: "running",
      });

      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      expect(completedTurns(agy.events)[0]).toMatchObject({
        turnId,
        payload: { state: "completed" },
      });
      expect(replyTo(agy.events, turnId)).toContain("The reviewer agreed.");
      expect(subagentStatuses(agy.events)).toEqual({
        call_research: "completed",
        call_review: "completed",
      });
      // Each launch shows as a subagent with its role, prompt and report.
      const started = agy.events.filter(
        (event) => event.type === "subagent.metadata.updated" && event.payload.status === "running",
      );
      expect(started.map((event) => event.payload)).toEqual([
        expect.objectContaining({
          callId: "call_research",
          agentRole: "Researcher",
          objective: "Find the flaky test",
          isBackgrounded: true,
        }),
        expect.objectContaining({ callId: "call_review", agentRole: "Reviewer" }),
      ]);
      expect(
        agy.events.find(
          (event) =>
            event.type === "subagent.metadata.updated" &&
            event.payload.callId === "call_research" &&
            event.payload.status === "completed",
        ),
      ).toMatchObject({ turnId, payload: { resultBody: "The flaky test is api.test.ts." } });
      // Nothing is left running in the task snapshot.
      const snapshots = agy.events.flatMap((event) =>
        event.type === "task.snapshot.updated" ? [event.payload.tasks.length] : [],
      );
      expect(snapshots.at(-1)).toBe(0);

      // The subagent view reads the child's steps from the CLI's records.
      const transcript = yield* agy.adapter.readSubagentTranscript!(agy.threadId, {
        threadId: agy.threadId,
        agentId: "call_research",
      });
      expect(transcript.agent).toMatchObject({ id: "child-research", agentType: "Researcher" });
      expect(transcript.entries).toEqual([
        { id: "launch", role: "user", text: "Find the flaky test", toolUses: [] },
        {
          id: "step-1",
          role: "assistant",
          text: "",
          toolUses: [{ name: "view_file", summary: "/project/api.test.ts" }],
        },
        {
          id: "step-2",
          role: "system",
          text: "",
          toolUses: [],
          outputPreview: "1: it.skip('flaky')",
        },
        { id: "step-3", role: "assistant", text: "Found it.", toolUses: [] },
      ]);
      // A launch the records don't name says so.
      const missing = yield* Effect.flip(
        agy.adapter.readSubagentTranscript!(agy.threadId, {
          threadId: agy.threadId,
          agentId: "call_unknown",
        }),
      );
      expect(missing.message).toContain("Antigravity did not record which subagent this started");
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live(
    "shows batch swarm workers as subagents with board reports, holds the turn, pins the reaper, and skips session/close",
    () =>
      Effect.gen(function* () {
        const agy = yield* startAgy("swarm-records");
        const { turnId } = yield* agy.adapter.sendTurn({
          threadId: agy.threadId,
          input: "/swarm audit parser and lexer",
          attachments: [],
        });

        // Shard 1 parks on the board while shard 2 is still working: turn stays held.
        yield* agy.waitFor((events) => replyTo(events, turnId).includes("Shard 1 finished."));
        yield* Effect.sleep(Duration.millis(TEST_BEYOND_SETTLE_MS));
        expect(completedTurns(agy.events)).toHaveLength(0);
        expect(subagentStatuses(agy.events)).toEqual({
          "call_swarm_batch::swarm::shard-1": "completed",
          "call_swarm_batch::swarm::shard-2": "running",
        });

        // Once shard 2 also parks, the turn settles with both board reports.
        yield* agy.waitFor((events) => completedTurns(events).length === 1);
        expect(completedTurns(agy.events)[0]).toMatchObject({
          turnId,
          payload: { state: "completed" },
        });
        expect(subagentStatuses(agy.events)).toEqual({
          "call_swarm_batch::swarm::shard-1": "completed",
          "call_swarm_batch::swarm::shard-2": "completed",
        });

        // Swarm tools get readable titles on timeline rows.
        const toolTitles = agy.events.flatMap((event) =>
          event.type === "item.completed" && event.payload.title ? [event.payload.title] : [],
        );
        expect(toolTitles).toContain("Add 2 swarm workers (@shard-1..2)");
        expect(toolTitles).toContain("Wait for swarm board");

        // Each worker carries its model and board report.
        expect(
          agy.events.find(
            (event) =>
              event.type === "subagent.metadata.updated" &&
              event.payload.callId === "call_swarm_batch::swarm::shard-1" &&
              event.payload.status === "completed",
          ),
        ).toMatchObject({
          turnId,
          payload: {
            model: "gemini-4-neon",
            resultBody: "@coordinator [done] Parser passed.",
          },
        });

        // Active snapshot is 0 (UI looks idle), while listSessions keeps parked workers counted for the reaper.
        const snapshots = agy.events.flatMap((event) =>
          event.type === "task.snapshot.updated" ? [event.payload.tasks.length] : [],
        );
        expect(snapshots.at(-1)).toBe(0);
        const [session] = yield* agy.adapter.listSessions();
        expect(session?.pendingBackgroundTaskCount).toBe(2);

        // Both batch workers open their own transcripts with model metadata.
        const shardTwo = yield* agy.adapter.readSubagentTranscript!(agy.threadId, {
          threadId: agy.threadId,
          agentId: "call_swarm_batch::swarm::shard-2",
        });
        expect(shardTwo.agent).toMatchObject({
          id: "child-shard-2",
          agentType: "@shard-2",
          model: "gemini-4-neon",
        });
        expect(shardTwo.entries.map((entry) => entry.text)).toContain("Lexer is clean.");

        // Follow-up round wakes parked shard-1 via `post_message` (no new `swarm add`):
        // turn 2 must stay held until shard-1 parks again and reopen its UI row.
        const { turnId: turnTwoId } = yield* agy.adapter.sendTurn({
          threadId: agy.threadId,
          input: "ask @shard-1 to check edge cases",
          attachments: [],
        });
        yield* agy.waitFor((events) => replyTo(events, turnTwoId).includes("Woke shard 1."));
        yield* Effect.sleep(Duration.millis(TEST_BEYOND_SETTLE_MS));
        expect(completedTurns(agy.events)).toHaveLength(1);
        expect(subagentStatuses(agy.events)).toEqual({
          "call_swarm_batch::swarm::shard-1": "running",
          "call_swarm_batch::swarm::shard-2": "completed",
        });

        yield* agy.waitFor((events) => completedTurns(events).length === 2);
        expect(replyTo(agy.events, turnTwoId)).toContain("Shard 1 verified edge cases.");
        expect(subagentStatuses(agy.events)).toEqual({
          "call_swarm_batch::swarm::shard-1": "completed",
          "call_swarm_batch::swarm::shard-2": "completed",
        });
        expect(
          agy.events.findLast(
            (event) =>
              event.type === "subagent.metadata.updated" &&
              event.payload.callId === "call_swarm_batch::swarm::shard-1" &&
              event.payload.status === "completed",
          ),
        ).toMatchObject({
          payload: { resultBody: "@coordinator [done] Edge cases verified." },
        });

        // Swarm state and member transcript read live while session is running.
        const liveSwarm = yield* agy.adapter.swarm!.readState({ threadId: agy.threadId });
        expect(liveSwarm?.sessionLive).toBe(true);
        expect(liveSwarm?.totalWorkerCount).toBe(2);
        const shardOneMember = liveSwarm?.members.find((m) => m.name === "shard-1");
        expect(shardOneMember?.canOpenTranscript).toBe(true);
        const liveMemberTranscript = yield* agy.adapter.swarm!.readMemberTranscript({
          threadId: agy.threadId,
          swarmId: liveSwarm!.swarmId,
          memberId: shardOneMember!.id,
        });
        expect(liveMemberTranscript.agent?.agentType).toBe("@shard-1");

        // Teardown skips `session/close` even though the mock advertised `sessionCapabilities.close`.
        const persistedCursor = session?.resumeCursor;
        yield* agy.adapter.stopSession(agy.threadId);
        const frames = yield* agy.frames();
        expect(frames.some((frame) => frame.method === "session/close")).toBe(false);

        // After session stops, swarm stays readable as last-recorded via persisted resumeCursor.
        const stoppedSwarm = yield* agy.adapter.swarm!.readState({
          threadId: agy.threadId,
          resumeCursor: persistedCursor,
        });
        expect(stoppedSwarm?.sessionLive).toBe(false);
        expect(stoppedSwarm?.swarmId).toBe(liveSwarm?.swarmId);
        const stoppedTranscript = yield* agy.adapter.swarm!.readMemberTranscript({
          threadId: agy.threadId,
          resumeCursor: persistedCursor,
          swarmId: stoppedSwarm!.swarmId,
          memberId: shardOneMember!.id,
        });
        expect(stoppedTranscript.agent?.agentType).toBe("@shard-1");

        // Mismatched swarmId is refused even with a valid memberId.
        const mismatchExit = yield* Effect.exit(
          agy.adapter.swarm!.readMemberTranscript({
            threadId: agy.threadId,
            resumeCursor: persistedCursor,
            swarmId: `${agy.threadId}::other-session`,
            memberId: shardOneMember!.id,
          }),
        );
        expect(mismatchExit._tag).toBe("Failure");
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("opens a turn for a reply the agent starts after its turn ended", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("wake");
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "set a timer",
        attachments: [],
      });
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      yield* agy.waitFor((events) => completedTurns(events).length === 2);
      const [first, second] = completedTurns(agy.events);
      expect(first?.turnId).toBe(turnId);
      expect(second?.turnId).not.toBe(turnId);
      expect(replyTo(agy.events, second!.turnId!)).toBe("Woke up by myself.");
      expect(second?.payload.state).toBe("completed");
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("steers a running turn with a second prompt, never cancelling it", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("steer");
      expect(agy.adapter.capabilities.activeTurnSteering).toBe("supported");
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "go",
        attachments: [],
      });
      yield* agy.waitFor((events) => replyTo(events, turnId).includes("Working on it."));
      const steered = yield* agy.adapter.steerTurn!({
        threadId: agy.threadId,
        expectedTurnId: turnId,
        input: "also check the tests",
      });
      expect(steered.turnId).toBe(turnId);
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      yield* Effect.sleep("300 millis");
      expect(completedTurns(agy.events)).toHaveLength(1);
      expect(completedTurns(agy.events)[0]).toMatchObject({
        turnId,
        payload: { state: "completed" },
      });
      expect(replyTo(agy.events, turnId)).toContain("Steered: also check the tests");
      const frames = yield* agy.frames();
      expect(frames.filter((frame) => frame.method === "session/prompt")).toHaveLength(2);
      expect(frames.some((frame) => frame.method === "session/cancel")).toBe(false);
      // Both prompts' tokens count, each under an id of its own.
      expect(
        agy.usage.map((entry) => [entry.turnId, entry.totals.uncachedInputTokens]).toSorted(),
      ).toEqual([
        [turnId, 100],
        [`${turnId}:2`, 300],
      ]);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("fails a turn whose normal end hid an upstream error, with the error's words", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("log-error");
      yield* agy.adapter.sendTurn({ threadId: agy.threadId, input: "hi", attachments: [] });
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      expect(completedTurns(agy.events)[0]?.payload).toMatchObject({
        state: "failed",
        failureCategory: "server_error",
        errorMessage:
          "Antigravity: Bad Gateway: Failed to connect to backend API (502 Bad Gateway)",
      });
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live(
    "fails a held turn when an upstream error lands during its post-prompt wake-up reply",
    () =>
      Effect.gen(function* () {
        const agy = yield* startAgy("background-log-error");
        yield* agy.adapter.sendTurn({ threadId: agy.threadId, input: "build it", attachments: [] });
        yield* agy.waitFor((events) => completedTurns(events).length === 1);
        expect(completedTurns(agy.events)[0]?.payload).toMatchObject({
          state: "failed",
          failureCategory: "server_error",
          errorMessage:
            "Antigravity: Bad Gateway: Failed to connect to backend API (502 Bad Gateway)",
        });
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live(
    "folds ask_question form elicitations into a question card and returns flat ACP answers",
    () =>
      Effect.gen(function* () {
        const agy = yield* startAgy("ask-question");
        const { turnId } = yield* agy.adapter.sendTurn({
          threadId: agy.threadId,
          input: "ask me",
          attachments: [],
        });
        yield* agy.waitFor((events) =>
          events.some((event) => event.type === "user-input.requested"),
        );
        const requested = agy.events.find(
          (event): event is Extract<ProviderRuntimeEvent, { type: "user-input.requested" }> =>
            event.type === "user-input.requested",
        )!;
        expect(requested.payload.questions).toEqual([
          {
            id: "q1",
            header: "Question 1",
            question: "Which runtime should we target?",
            options: [
              { label: "Node.js", description: "Default runtime" },
              { label: "Deno", description: "Deno" },
            ],
            multiSelect: false,
          },
          {
            id: "q2",
            header: "Question 2",
            question: "Which checks should run?",
            options: [
              { label: "Typecheck", description: "Typecheck" },
              { label: "Unit tests", description: "Unit tests" },
              { label: "Lint", description: "Lint" },
            ],
            multiSelect: true,
          },
        ]);
        yield* agy.adapter.respondToUserInput(
          agy.threadId,
          ApprovalRequestId.make(String(requested.requestId)),
          { q1: "Bun instead", q2: ["Typecheck", "Lint"] },
        );
        yield* agy.waitFor((events) => completedTurns(events).length === 1);
        expect(replyTo(agy.events, turnId)).toContain(
          JSON.stringify({
            action: "accept",
            content: { q1_other: "Bun instead", q2: ["1", "3"] },
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("attaches HTTP MCP servers even when agy omits mcpCapabilities.http in initialize", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("simple");
      const frames = yield* agy.frames();
      const initFrame = frames.find((frame) => frame.method === "initialize") as
        | { params?: { clientCapabilities?: { elicitation?: unknown } } }
        | undefined;
      expect(initFrame?.params?.clientCapabilities?.elicitation).toEqual({ form: {} });
      const newSessionFrame = frames.find((frame) => frame.method === "session/new") as
        | { params?: { mcpServers?: ReadonlyArray<{ type?: string; name?: string }> } }
        | undefined;
      expect(newSessionFrame?.params?.mcpServers?.some((server) => server.type === "http")).toBe(
        true,
      );
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("carries an exhausted quota's reset time to the usage-limit notice", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("quota");
      yield* agy.adapter.sendTurn({ threadId: agy.threadId, input: "hi", attachments: [] });
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      expect(completedTurns(agy.events)[0]?.payload).toMatchObject({
        state: "failed",
        failureCategory: "rate_limit",
        usageLimit: { resetsAt: "2099-01-01T00:00:00.000Z" },
      });
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("ends a session Google can't continue, saying its conversation is lost", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("lost-signature");
      yield* agy.adapter.sendTurn({ threadId: agy.threadId, input: "hi", attachments: [] });
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      expect(completedTurns(agy.events)[0]?.payload).toMatchObject({ state: "failed" });
      yield* agy.waitFor((events) => events.some((event) => event.type === "session.exited"));
      // ProviderService forgets the conversation off this (see its tests),
      // so the next start opens a new one seeded with the thread's history.
      expect(agy.events.find((event) => event.type === "session.exited")).toMatchObject({
        // Named, so only a binding still on this session forgets it.
        payload: { conversationLost: { sessionCreatedAt: agy.session.createdAt } },
      });
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );
});

describe("Antigravity turns, the hard cases", () => {
  it.live("keeps a turn open for a scheduled wake whose call never changes until it fires", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("schedule");
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "remind me",
        attachments: [],
      });
      yield* agy.waitFor((events) => replyTo(events, turnId).includes("Timer set."));
      yield* Effect.sleep(Duration.millis(TEST_BEYOND_SETTLE_MS));
      expect(completedTurns(agy.events)).toHaveLength(0);
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      expect(replyTo(agy.events, turnId)).toContain("Timer fired.");
      expect(agy.events.filter((event) => event.type === "turn.started")).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("fails a held turn and stops the session when the agent exits", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("exit");
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "build it",
        attachments: [],
      });
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      expect(completedTurns(agy.events)[0]).toMatchObject({
        turnId,
        payload: { state: "failed", errorMessage: "Antigravity stopped before its work finished." },
      });
      yield* agy.waitFor((events) => events.some((event) => event.type === "session.exited"));
      expect(agy.events.find((event) => event.type === "session.exited")).toMatchObject({
        payload: { exitKind: "error" },
      });
      expect(yield* agy.adapter.listSessions()).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("ends a held turn when its session is stopped", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("hang");
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "build it",
        attachments: [],
      });
      yield* agy.waitFor((events) => replyTo(events, turnId).includes("I'll report"));
      yield* Effect.sleep("300 millis");
      yield* agy.adapter.stopSession(agy.threadId);
      expect(agy.events.filter((event) => event.type === "turn.aborted")).toEqual([
        expect.objectContaining({ turnId }),
      ]);
      expect(completedTurns(agy.events)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("recycles an agent that ignores Stop, even while another message waits", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("ignore-cancel");
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "think",
        attachments: [],
      });
      yield* agy.waitFor((events) => replyTo(events, turnId).includes("Thinking hard."));
      const waiting = yield* agy.adapter
        .sendTurn({ threadId: agy.threadId, input: "next", attachments: [] })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Effect.sleep("100 millis");
      yield* agy.adapter.interruptTurn(agy.threadId);
      // The cancel deadline passes and the agent is restarted.
      yield* agy.waitFor((events) => completedTurns(events).length === 1, 2_500);
      expect(completedTurns(agy.events)[0]).toMatchObject({
        turnId,
        payload: { state: "cancelled" },
      });
      expect(Exit.isFailure(yield* Fiber.join(waiting))).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("takes a steer sent while the answer is read, and shows the steer's permission", () =>
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let first = true;
      // The first prompt's outcome check waits for the test.
      const agy = yield* startAgy(
        "permission-second",
        (descriptor) => {
          const machine = descriptor.turnMachine!;
          const outcome = machine.outcome!;
          return {
            ...descriptor,
            turnMachine: {
              ...machine,
              steer: true,
              outcome: {
                watch: (sessionId, model) =>
                  outcome.watch(sessionId, model).pipe(
                    Effect.map((watch) => ({
                      ...watch,
                      check: (answer: Parameters<typeof watch.check>[0]) => {
                        if (!first) return watch.check(answer);
                        first = false;
                        return Deferred.succeed(reading, undefined).pipe(
                          Effect.andThen(Deferred.await(release)),
                          Effect.andThen(watch.check(answer)),
                        );
                      },
                    })),
                  ),
              },
            },
          };
        },
        "approval-required",
      );
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "first",
        attachments: [],
      });
      yield* Deferred.await(reading);
      // The steer lands while the first answer is read: it carries the turn on.
      const steered = yield* agy.adapter.steerTurn!({
        threadId: agy.threadId,
        expectedTurnId: turnId,
        input: "second",
      });
      expect(steered.turnId).toBe(turnId);
      yield* agy.waitFor((events) => events.some((event) => event.type === "request.opened"));
      const opened = agy.events.find((event) => event.type === "request.opened");
      expect(opened?.turnId).toBe(turnId);
      yield* agy.adapter.respondToRequest(agy.threadId, opened!.requestId as never, "accept");
      // The first answer's reading finishes late: it settles nothing.
      yield* Deferred.succeed(release, undefined);
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      yield* Effect.sleep("300 millis");
      expect(completedTurns(agy.events)).toEqual([
        expect.objectContaining({
          turnId,
          payload: expect.objectContaining({ state: "completed" }),
        }),
      ]);
      expect(replyTo(agy.events, turnId)).toContain("Second done.");
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("steers without inheriting the error the earlier prompt left in the log", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("steer-log-error");
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "go",
        attachments: [],
      });
      yield* agy.waitFor((events) => replyTo(events, turnId).includes("Working on it."));
      yield* agy.adapter.steerTurn!({
        threadId: agy.threadId,
        expectedTurnId: turnId,
        input: "try again",
      });
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      expect(completedTurns(agy.events)[0]?.payload.state).toBe("completed");
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("steers without inheriting an error the earlier prompt writes late", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("steer-late-log-error");
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "go",
        attachments: [],
      });
      yield* agy.waitFor((events) => replyTo(events, turnId).includes("Working on it."));
      yield* agy.adapter.steerTurn!({
        threadId: agy.threadId,
        expectedTurnId: turnId,
        input: "try again",
      });
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      expect(completedTurns(agy.events)[0]?.payload.state).toBe("completed");
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live(
    "fails a steer whose own error is logged before the earlier prompt answers (finding 5)",
    () =>
      Effect.gen(function* () {
        const agy = yield* startAgy("steer-own-log-error");
        const { turnId } = yield* agy.adapter.sendTurn({
          threadId: agy.threadId,
          input: "go",
          attachments: [],
        });
        yield* agy.waitFor((events) => replyTo(events, turnId).includes("Working on it."));
        yield* agy.adapter.steerTurn!({
          threadId: agy.threadId,
          expectedTurnId: turnId,
          input: "try again",
        });
        yield* agy.waitFor((events) => completedTurns(events).length === 1);
        // Moving the reading past the older prompt's answer would hide this.
        expect(completedTurns(agy.events)[0]?.payload).toMatchObject({
          state: "failed",
          errorMessage: expect.stringContaining("502"),
        });
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("writes the cost the agent reports with the prompt that spent it", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("cost");
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "build it",
        attachments: [],
      });
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      yield* Effect.sleep("100 millis");
      const lines = agy.usage.map((entry) => ({
        turnId: entry.turnId,
        input: entry.totals.uncachedInputTokens,
        cost: Math.round((entry.costUsd ?? -1) * 1000) / 1000,
      }));
      // The tokens and the cost spent up to the answer share one line; the
      // cost of the agent's own reply after it has a line of its own.
      expect(lines).toEqual([
        { turnId, input: 400, cost: 0.02 },
        { turnId: `${turnId}:after`, input: 0, cost: 0.03 },
      ]);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live(
    "opens a new conversation when the lost one is resumed before its binding forgets it",
    () =>
      Effect.gen(function* () {
        const agy = yield* startAgy("lost-signature");
        yield* agy.adapter.sendTurn({ threadId: agy.threadId, input: "hi", attachments: [] });
        yield* agy.waitFor((events) => events.some((event) => event.type === "session.exited"));
        // A message sent at once restarts the thread on its old cursor, before
        // ProviderService has written the forget into its binding.
        const restarted = yield* agy.adapter.startSession({
          threadId: agy.threadId,
          provider: ProviderDriverKind.make("antigravity"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
          resumeCursor: agy.session.resumeCursor,
        });
        expect(restarted.resumeFailed).toBe(true);
        const frames = yield* agy.frames();
        expect(frames.filter((frame) => frame.method === "session/new")).toHaveLength(2);
        expect(frames.some((frame) => frame.method === "session/resume")).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("holds a turn until each subagent has reported", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("subagents");
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "research and test",
        attachments: [],
      });
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      expect(replyTo(agy.events, turnId)).toContain("The tester reported.");
      expect(agy.events.filter((event) => event.type === "turn.started")).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("ends the hold when the records show every child reported in one reply", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("records-one-reply");
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "research and review",
        attachments: [],
      });
      // Counting one subagent per reply would hold the second for 30 minutes.
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      expect(replyTo(agy.events, turnId)).toContain("Both agents reported.");
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("stops holding a child the agent killed", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("records-killed");
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "research and review",
        attachments: [],
      });
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      expect(replyTo(agy.events, turnId)).toContain("I stopped the reviewer.");
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("frees a subagent whose report never sends its closing usage update", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("subagent-quiet", (descriptor) => ({
        ...descriptor,
        turnMachine: { ...descriptor.turnMachine!, replyQuietLimit: Duration.millis(250) },
      }));
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "research",
        attachments: [],
      });
      // Long before the 30-minute silent limit.
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      expect(replyTo(agy.events, turnId)).toContain("The researcher reported.");
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it("keeps production turn-machine timer defaults unset on the Antigravity descriptor", () => {
    const prod = makeAntigravityDescriptor({
      paths: { profileDir: "/tmp/agy-prod-profile", tempRoot: "/tmp/agy-prod-tmp" },
      runtime: undefined,
      releases: undefined,
      signIn: { method: "oauth-personal", project: "", location: "", key: "" },
    });
    expect(prod.turnMachine?.settleLimit).toBeUndefined();
    expect(prod.turnMachine?.cancelDeadline).toBeUndefined();
    expect(prod.turnMachine?.stopCheckInterval).toBeUndefined();
    expect(prod.turnMachine?.outcomeWatchTimeout).toBeUndefined();
  });
});
