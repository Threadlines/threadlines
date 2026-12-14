/** The same decision must work without relying on a provider-specific form callback. */
import {
  EventId,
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
import { Tool } from "effect/ai";
import { describe, expect, it } from "vite-plus/test";

import { makeChoiceToolHandler } from "./choiceToolHandlers.ts";
import { ChoiceParameters, ChoiceToolkit, choiceQuestions } from "./choiceTools.ts";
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
const text = { header: "Reading", question: "What does the meter read?", mode: "text" } as const;
/** The refusal for a missing header, question or reason, which also names a choice's options. */
const requirements =
  "Give each group a header and a distinct question. A group in mode one or many also needs a reason for the recommendation and 2 to 12 options.";

/** A projection that can lag the caller and replay the same command. */
function harness(live = true) {
  const calls: OrchestrationCommand[] = [];
  const activities: OrchestrationThreadActivity[] = [];
  const thread = {
    id: threadId,
    archivedAt: null,
    deletedAt: null,
    activities,
    session: { status: "running", activeTurnId: TurnId.make("first"), participantId: null },
  };
  const ask = makeChoiceToolHandler({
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
      [{ ...group, mode: "mixed" }],
      [{ ...group, options: Array.from({ length: 13 }, () => ({ ...group.options[0] })) }],
    ]) {
      expect(decode({ groups })._tag).toBe("None");
    }
    // Too few options pass the schema, as a text group's empty list must, and are refused here.
    for (const options of [[], [group.options[0]]]) {
      expect(decode({ groups: [{ ...group, options }] })._tag).toBe("Some");
      expect(choiceQuestions({ groups: [{ ...group, mode: "one", options }] })).toBe(
        "Give each group in mode one or many 2 to 12 options.",
      );
    }
    // A choice with no reason is refused here too, with its options named in the same message.
    const { header, question } = group;
    for (const mode of ["one", "many"] as const) {
      const choice = { header, question, mode };
      expect(choiceQuestions({ groups: [{ ...choice, options: group.options }] })).toBe(
        requirements,
      );
      expect(choiceQuestions({ groups: [choice] })).toBe(requirements);
    }
  });

  it("asks for a typed answer with no options or recommendation", async () => {
    expect(choiceQuestions({ groups: [text, group] })).toEqual([
      {
        id: "choice-1",
        header: "Reading",
        question: text.question,
        multiSelect: false,
        options: [],
      },
      expect.objectContaining({ id: "choice-2", question: `${group.reason} ${group.question}` }),
    ]);
    for (const bad of [
      { ...text, header: " " },
      { ...text, question: " " },
      { ...text, question: ` ${group.question.toUpperCase()} ` },
    ]) {
      expect(typeof choiceQuestions({ groups: [group, bad] })).toBe("string");
    }
    // The refusal must not send an agent to add a reason to a typed answer.
    expect(choiceQuestions({ groups: [{ ...text, header: " " }] })).toBe(requirements);
    // Options or a reason sent with a typed answer are refused, never dropped.
    const extras = "mode text takes no options or reason";
    expect(choiceQuestions({ groups: [{ ...text, options: group.options }] })).toContain(extras);
    expect(choiceQuestions({ groups: [{ ...text, reason: group.reason }] })).toContain(extras);
    expect(choiceQuestions({ groups: [{ ...text, options: [{ label: "42" }] }] })).toBe(
      "A group in mode text takes no options or reason. Leave them out, or use mode one or many to offer options.",
    );
    // An empty list or a blank reason counts as left out, including at the schema.
    const leftOut = { ...text, options: [], reason: "" };
    const decode = Schema.decodeUnknownOption(ChoiceParameters);
    expect(decode({ groups: [leftOut] })._tag).toBe("Some");
    expect(choiceQuestions({ groups: [leftOut] })).toEqual([
      expect.objectContaining({ id: "choice-1", options: [] }),
    ]);
    // The flat schema leaves a choice's missing options to this check.
    const { header, question, mode, reason } = group;
    expect(choiceQuestions({ groups: [{ header, question, mode, reason }] })).toBe(
      "Give each group in mode one or many 2 to 12 options.",
    );
    const { post, calls } = harness();
    expect((await post(caller, { groups: [{ ...text, reason }] })).outcome).toBe("refused");
    expect((await post(caller, { groups: [text] })).outcome).toBe("asked_user");
    expect(calls[0]).toMatchObject({
      activity: { payload: { questions: [{ id: "choice-1", options: [] }] } },
    });
  });

  it("serves one flat group schema, with no anyOf, oneOf or allOf for providers to strip", () => {
    for (const tool of Object.values(ChoiceToolkit.tools)) {
      const schema = JSON.stringify(Tool.getJsonSchema(tool));
      for (const keyword of ["anyOf", "oneOf", "allOf"]) {
        expect(schema).not.toContain(`"${keyword}"`);
      }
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
