import { SetupTelemetryEvent } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";
import { recordSetupEvent } from "./SetupTelemetry.ts";

describe("setup telemetry", () => {
  const decode = Schema.decodeUnknownSync(SetupTelemetryEvent);
  it("only records the allowed properties", () => {
    const record = vi.fn(() => Effect.void);
    const analytics = { record, flush: Effect.void };
    const shown = { step: "agents", isFirstRun: true, anyAgentFound: false, anyAgentReady: false };
    const finished = { isFirstRun: false, destination: "general_chat", connectSkipped: true };
    const suggested = {
      isFirstRun: true,
      destination: "folder",
      connectSkipped: false,
      firstMessage: "suggestion",
      suggestion: "find_small_bug",
      projectFrom: "agent_history",
    };
    for (const event of [
      { kind: "step_shown", ...shown },
      { kind: "step_shown", ...shown, step: "folder", anyProjectFound: true },
      { kind: "finished", ...finished },
      { kind: "finished", ...suggested, project: "secret", prompt: "private words" },
      { kind: "dismissed", step: "connect" },
      { kind: "first_chat_shown", destination: "folder", agents: "ready" },
      { kind: "first_chat_typing_started", prompt: "private words" },
      { kind: "first_chat_suggestion_clicked", suggestion: "explain_project" },
      { kind: "first_chat_message_held", reason: "notAuthenticated", otherAgentReady: true },
      { kind: "first_chat_message_failed", error: "private words" },
      { kind: "next_steps_shown", followUp: true, secondAgent: "ask", agent: "private" },
      { kind: "next_steps_clicked", action: "ask_agent", prompt: "private words" },
      { kind: "next_steps_list_step_done", step: "second_agent" },
      { kind: "next_steps_list_closed" },
      { kind: "pick_up_shown", threads: 2, titles: ["private words"] },
      { kind: "pick_up_clicked", action: "review", title: "private words" },
    ]) {
      const input = decode({ ...event, path: "/private", repo: "secret" });
      const extra = { ...input, account: "secret" };
      Effect.runSync(recordSetupEvent(analytics, extra));
    }
    expect(record.mock.calls).toEqual([
      ["setup.step_shown", shown],
      ["setup.step_shown", { ...shown, step: "folder", anyProjectFound: true }],
      ["setup.finished", finished],
      ["setup.finished", suggested],
      ["setup.dismissed", { step: "connect" }],
      ["first_chat.shown", { destination: "folder", agents: "ready" }],
      ["first_chat.typing_started"],
      ["first_chat.suggestion_clicked", { suggestion: "explain_project" }],
      ["first_chat.message_held", { reason: "notAuthenticated", otherAgentReady: true }],
      ["first_chat.message_failed"],
      ["next_steps.shown", { followUp: true, secondAgent: "ask" }],
      ["next_steps.clicked", { action: "ask_agent" }],
      ["next_steps.list_step_done", { step: "second_agent" }],
      ["next_steps.list_closed"],
      ["pick_up.shown", { threads: 2 }],
      ["pick_up.clicked", { action: "review" }],
    ]);
  });
  it("rejects free text and mistyped fields", () => {
    expect(() =>
      decode({ kind: "finished", destination: "folder", connectSkipped: true }),
    ).toThrow();
    expect(() => decode({ kind: "dismissed", step: "/path" })).toThrow();
    expect(() =>
      decode({ kind: "first_chat_suggestion_clicked", suggestion: "my own words" }),
    ).toThrow();
    expect(() =>
      decode({ kind: "finished", isFirstRun: true, destination: "repo", connectSkipped: false }),
    ).toThrow();
    expect(() =>
      decode({
        kind: "finished",
        isFirstRun: true,
        destination: "folder",
        connectSkipped: false,
        projectFrom: "/Users/me/code",
      }),
    ).toThrow();
    expect(() =>
      decode({
        kind: "step_shown",
        step: "folder",
        isFirstRun: true,
        anyAgentReady: true,
        anyAgentFound: "user",
      }),
    ).toThrow();
  });
  it("honors live opt-out", () => {
    const record = vi.fn(() => Effect.void);
    Effect.runSync(
      recordSetupEvent(
        {
          record,
          flush: Effect.void,
          consent: { isEnabledSync: () => false, onDisabled: () => () => {} },
        },
        { kind: "finished", isFirstRun: true, destination: "folder", connectSkipped: false },
      ),
    );
    expect(record).not.toHaveBeenCalled();
  });
});
