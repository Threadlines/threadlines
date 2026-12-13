/** The same decision must work without relying on a provider-specific form callback. */
import {
  AgentPageId,
  AgentPageVersionId,
  EventId,
  type OrchestrationAgentPage,
  ThreadParticipantId,
  type OrchestrationCommand,
  type OrchestrationThread,
  type OrchestrationThreadActivity,
  SideTurnId,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import { retainThreadActivities } from "@threadlines/shared/threadActivityRetention";
import { MAX_THREAD_ACTIVITIES } from "@threadlines/shared/threadLimits";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { makeChoiceToolHandler } from "./choiceToolHandlers.ts";
import { ChoiceParameters, choiceQuestions } from "./choiceTools.ts";
import type { McpInvocationScope } from "./McpSessionRegistry.ts";
import { roomToolsFor } from "./roomToolAccess.ts";

const threadId = ThreadId.make("choice-test");
const caller: McpInvocationScope = {
  threadId,
  sessionKey: threadId,
  participantId: null,
  generation: 1,
  agentId: "test",
  browser: false,
  pages: false,
  commands: false,
  device: false,
  computer: false,
  roomTools: new Set(roomToolsFor(undefined, { guideOnly: true })),
};
const group = {
  header: "Extras",
  question: "What should I include?",
  mode: "many",
  reason: "Photos make the difference easy to see.",
  options: [{ label: "Photos", recommended: true }, { label: "Costs" }],
} as const;
const input = { groups: [group] } as const;

/** A projection that can lag the caller and replay the same command. */
function harness(live = true, supportsLiveInput = true) {
  const calls: OrchestrationCommand[] = [];
  const activities: OrchestrationThreadActivity[] = [];
  const thread = {
    id: threadId,
    archivedAt: null,
    deletedAt: null,
    activities,
    pages: new Array<OrchestrationAgentPage>(),
    session: { status: "running", activeTurnId: TurnId.make("first"), participantId: null },
  };
  const ask = makeChoiceToolHandler({
    supportsLiveInput,
    engine: { dispatch: (command) => Effect.sync(() => ({ sequence: calls.push(command) })) },
    readThread: () =>
      Effect.succeed({
        ...thread,
        activities: retainThreadActivities(activities, MAX_THREAD_ACTIVITIES),
      } as unknown as OrchestrationThread),
    readTurnActivities: () => Effect.succeed(activities),
    isLive: () => Effect.succeed(live),
  });
  return {
    calls,
    activities,
    thread,
    post: (scope = caller, body: ChoiceParameters = input) => Effect.runPromise(ask(scope, body)),
  };
}

describe("ask_choice", () => {
  it("rejects invalid groups together, including conflicting or ambiguous recommendations", () => {
    const invalid = [
      { ...group, reason: " " },
      { ...group, options: [{ label: "Only" }, { label: "Other" }] },
      { ...group, options: [...group.options, { label: "  COSTS  " }] },
      {
        ...group,
        mode: "one",
        options: group.options.map((option) => ({ ...option, recommended: true })),
      },
      { ...group, options: [...group.options, { label: "Other (Recommended)" }] },
    ] as const;
    for (const bad of invalid) {
      expect(typeof choiceQuestions({ groups: [group, { ...bad, question: "Next?" }] })).toBe(
        "string",
      );
    }
    expect(typeof choiceQuestions({ groups: [group, group] })).toBe("string");
  });

  it("refuses empty, oversized or unsupported groups before display", () => {
    const valid = Schema.is(ChoiceParameters);
    expect(valid(input)).toBe(true);
    const decode = Schema.decodeUnknownOption(ChoiceParameters);
    for (const groups of [
      [],
      Array.from({ length: 5 }, () => ({ ...group })),
      [{ ...group, options: [] }],
      [{ ...group, mode: "mixed" }],
      [{ ...group, options: Array.from({ length: 13 }, () => ({ ...group.options[0] })) }],
    ]) {
      expect(decode({ groups })._tag).toBe("None");
    }
  });

  it("keeps cards off shared-directory, side and expired sessions", async () => {
    const { post, calls, thread } = harness();
    expect((await post({ ...caller, toolDirectory: "shared" })).outcome).toBe("not_allowed");
    expect(
      (await post({ ...caller, side: { sideTurnId: SideTurnId.make("side"), kind: "ask" } }))
        .outcome,
    ).toBe("not_allowed");
    expect((await post({ ...caller, roomTools: new Set() })).outcome).toBe("not_allowed");
    expect((await harness(false).post()).outcome).toBe("not_allowed");
    thread.session.status = "stopped";
    expect((await post()).outcome).toBe("refused");
    expect(calls).toEqual([]);
  });

  it("refuses unsupported live questions before opening a card and still accepts ordinary questions", async () => {
    const { post, calls } = harness(true, false);
    const scope = { ...caller, pages: true };
    for (const body of [
      { ...input, live: true },
      { ...input, live: true, pageId: "11111111-1111-4111-8111-111111111111" },
    ]) {
      expect(await post(scope, body)).toMatchObject({
        outcome: "refused",
        detail: expect.stringContaining("ordinary question"),
      });
    }
    expect(calls).toHaveLength(0);
    expect((await post()).outcome).toBe("asked_user");
    expect(calls[0]).not.toHaveProperty("activity.payload.liveInput");
  });

  it("keeps a private question distinct from a live one, even with identical fields", async () => {
    const { post, calls } = harness();
    const text = { header: "Reading", mode: "text", question: "Which reading?" } as const;
    const groups = [text, group];
    expect((await post(caller, { groups })).outcome).toBe("asked_user");
    expect((await post(caller, { groups, live: true })).outcome).toBe("asked_user");
    expect(calls[1]?.commandId).not.toEqual(calls[0]?.commandId);
    expect(calls[0]).not.toHaveProperty("activity.payload.liveInput");
    expect(calls[1]).toHaveProperty("activity.payload.liveInput", {});
  });

  it("only attaches fields to the caller's latest page with page access and opt-in", async () => {
    const { post, calls, thread } = harness();
    const pageId = AgentPageId.make("11111111-1111-4111-8111-111111111111");
    const versionId = AgentPageVersionId.make("22222222-2222-4222-8222-222222222222");
    const createdAt = "2026-01-01T00:00:00.000Z";
    const page = {
      pageId,
      versionId,
      version: 1,
      participantId: null,
      kind: "html",
      title: "My page",
      height: 360,
      turnId: TurnId.make("first"),
      createdAt,
      updatedAt: createdAt,
    } satisfies OrchestrationAgentPage;
    const scope = { ...caller, pages: true };
    const body = { ...input, live: true, pageId };
    expect((await post(scope, body)).outcome).toBe("refused");
    thread.pages.push(page);
    expect((await post(caller, body)).outcome).toBe("not_allowed");
    expect((await post(scope, { ...body, live: false })).outcome).toBe("refused");
    thread.pages.push({ ...page, version: 2, participantId: ThreadParticipantId.make("neighbor") });
    expect((await post(scope, body)).outcome).toBe("refused");
    expect(calls).toHaveLength(0);
    thread.pages.pop();
    expect((await post(scope, body)).outcome).toBe("asked_user");
    expect(calls[0]).toHaveProperty("activity.payload.liveInput.page", { pageId, versionId });
  });

  it("preserves one card on retries, with no reopening after the user answers", async () => {
    const { post, calls, activities } = harness();
    expect((await post()).outcome).toBe("asked_user");
    await post();
    expect(calls).toHaveLength(2);
    const first = calls[0];
    if (first?.type !== "thread.activity.append") throw new Error("missing request");
    expect(calls[1]?.commandId).toBe(first.commandId);
    activities.push(first.activity);
    expect((await post()).outcome).toBe("asked_user");
    expect(
      (await post(caller, { groups: [{ ...group, question: "Something else?" }] })).outcome,
    ).toBe("refused");
    activities.push({ ...first.activity, kind: "user-input.resolved" });
    const closed = await post();
    expect(closed.outcome).toBe("refused");
    expect(closed.detail).not.toContain("Check the chat");
    expect(calls).toHaveLength(2);
  });

  it("does not report a closed card as open after a long turn drops it from thread detail", async () => {
    const { post, calls, activities } = harness();
    await post();
    const first = calls[0];
    if (first?.type !== "thread.activity.append") throw new Error("missing request");
    activities.push(first.activity, {
      ...first.activity,
      id: EventId.make("closed"),
      kind: "user-input.resolved",
    });
    for (let index = 0; index < MAX_THREAD_ACTIVITIES; index++) {
      activities.push({
        ...first.activity,
        id: EventId.make(`step-${index}`),
        kind: "tool.completed",
        payload: {},
      });
    }
    expect((await post()).outcome).toBe("refused");
    expect(calls).toHaveLength(1);
  });

  it("can retry a rejected post once a concurrent question closes on the same turn", async () => {
    const { post, calls, activities } = harness();
    await post();
    const before = calls[0];
    if (before?.type !== "thread.activity.append") throw new Error("missing post");
    // The first attempt lost a race at dispatch. Only the winner was recorded.
    activities.push({
      ...before.activity,
      kind: "user-input.resolved",
      payload: { requestId: "winner" },
    });
    await post();
    const retry = calls[1];
    if (retry?.type !== "thread.activity.append") throw new Error("missing retry");
    expect(retry.commandId).not.toBe(before.commandId);
    expect(retry.activity.payload).toEqual(before.activity.payload);
    await post();
    expect(calls[2]?.commandId).toBe(retry.commandId);
  });
});
