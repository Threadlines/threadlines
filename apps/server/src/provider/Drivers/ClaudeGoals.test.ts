import { assert, describe, it } from "@effect/vitest";

import {
  applyClaudeGoalRecord,
  type ClaudeGoalState,
  claudeGoalCommandReply,
  claudeGoalMaxConditionChars,
  claudeGoalSnapshot,
  isClaudeGoalClearReply,
  parseClaudeGoalTranscript,
  supportsClaudeGoals,
} from "./ClaudeGoals.ts";

const line = (attachment: Record<string, unknown>, timestamp: string) =>
  JSON.stringify({
    type: "attachment",
    timestamp,
    attachment: { type: "goal_status", ...attachment },
  });

const fold = (contents: string): ClaudeGoalState | null =>
  parseClaudeGoalTranscript(contents).reduce<ClaudeGoalState | null>(
    (goal, record) => applyClaudeGoalRecord(goal, record, "2026-10-18T09:00:00.000Z"),
    null,
  );

describe("ClaudeGoals", () => {
  // The records Claude Code 2.1.301 writes, in the order a goal lives them.
  it("follows a goal from set through failed checks to its verdict, and out on clear", () => {
    const set = line(
      { met: false, sentinel: true, condition: "Tests pass" },
      "2026-10-18T08:00:00.000Z",
    );
    const checks = [
      line(
        { met: false, condition: "Tests pass", reason: "3 failing" },
        "2026-10-18T08:05:00.000Z",
      ),
      line(
        { met: false, condition: "Tests pass", reason: "1 failing" },
        "2026-10-18T08:09:00.000Z",
      ),
    ];
    const active = fold([set, '{"type":"user"}', ...checks].join("\n"));
    assert.deepEqual(active, {
      objective: "Tests pass",
      status: "active",
      setAt: "2026-10-18T08:00:00.000Z",
      updatedAt: "2026-10-18T08:09:00.000Z",
      checks: 2,
      lastCheck: "1 failing",
    });

    const impossible = line(
      {
        met: false,
        failed: true,
        condition: "Tests pass",
        reason: "No test runner.",
        iterations: 3,
      },
      "2026-10-18T08:12:00.000Z",
    );
    const blocked = fold([set, ...checks, impossible].join("\n"));
    assert.equal(blocked?.status, "blocked");
    assert.equal(blocked?.checks, 3);
    assert.equal(blocked?.lastCheck, "No test runner.");
    assert.equal(blocked === null ? undefined : claudeGoalSnapshot(blocked, 0).checks, 3);

    const cleared = line(
      { met: true, sentinel: true, condition: "Tests pass" },
      "2026-10-18T08:13:00.000Z",
    );
    assert.isNull(fold([set, ...checks, cleared].join("\n")));
  });

  // The verdict Claude Code 2.1.354 gives "…, or stop after 20 turns" when the turns ran out.
  it("tells a goal its own limit ended from one that was met", () => {
    const verdict = {
      met: true,
      condition: "Tests pass, or stop after 20 turns",
      reason: "The 20-turn limit ended it. Two tests still fail.",
      iterations: 20,
      durationMs: 90_000,
      tokens: 4_000,
    };
    const at = "2026-10-18T08:12:00.000Z";
    const stopped = fold(line({ ...verdict, unfinished: true }, at));
    assert.isNotNull(stopped);
    assert.deepInclude(claudeGoalSnapshot(stopped!, 0), {
      status: "complete",
      endedByLimit: true,
      lastCheck: "The 20-turn limit ended it. Two tests still fail.",
    });
    const met = fold(line(verdict, at));
    assert.notProperty(claudeGoalSnapshot(met!, 0), "endedByLimit");
  });

  it("reads the CLI's answer to a /goal command and nothing else", () => {
    const answer = {
      type: "assistant",
      message: { model: "<synthetic>", content: [{ type: "text", text: "Goal set: Tests pass" }] },
      local_command_run: { command: "goal", args: "Tests pass" },
    };
    assert.deepEqual(claudeGoalCommandReply(answer), {
      args: "Tests pass",
      text: "Goal set: Tests pass",
    });
    assert.isUndefined(
      claudeGoalCommandReply({ ...answer, local_command_run: { command: "compact", args: "" } }),
    );
    assert.isUndefined(claudeGoalCommandReply({ ...answer, local_command_run: undefined }));
  });

  it("distinguishes valid /goal clear replies from errors and gates versions", () => {
    assert.isTrue(isClaudeGoalClearReply("Goal cleared: Tests pass"));
    assert.isTrue(isClaudeGoalClearReply("No goal set"));
    assert.isTrue(isClaudeGoalClearReply("No active goal to clear."));
    assert.isFalse(isClaudeGoalClearReply("Error: failed to update session state"));
    assert.isFalse(isClaudeGoalClearReply(""));

    assert.isTrue(supportsClaudeGoals(undefined));
    assert.isTrue(supportsClaudeGoals("2.1.296"));
    assert.isTrue(supportsClaudeGoals("2.1.305"));
    assert.isFalse(supportsClaudeGoals("2.1.295"));

    assert.equal(claudeGoalMaxConditionChars("2.1.354"), 8_000);
    assert.equal(claudeGoalMaxConditionChars("2.1.353"), 4_000);
    assert.equal(claudeGoalMaxConditionChars(undefined), 4_000);
    assert.equal(claudeGoalMaxConditionChars("unknown"), 4_000);
  });
});
