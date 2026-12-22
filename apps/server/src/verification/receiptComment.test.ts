import {
  type OrchestrationVerificationRun,
  TurnId,
  VerificationRunId,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isReceiptComment,
  receiptResultOf,
  renderReceiptComment,
  sameReceiptComment,
} from "./receiptComment.ts";

const NOW = "2026-12-22T10:00:00.000Z";
const COMMIT = "abcdef1234567890abcdef1234567890abcdef12";

function makeRun(
  overrides: Partial<OrchestrationVerificationRun> = {},
): OrchestrationVerificationRun {
  return {
    runId: VerificationRunId.make("run-1"),
    turnId: TurnId.make("turn-1"),
    rootTurnId: TurnId.make("turn-1"),
    scriptId: "test",
    scriptName: "Test",
    command: "pnpm test --secret",
    trigger: "auto",
    status: "passed",
    attempt: 0,
    maxRetries: 2,
    startedAt: NOW,
    finishedAt: NOW,
    durationMs: 62_000,
    exitCode: 0,
    timedOut: false,
    outputTail: "private output",
    code: { tree: "tree-1", headCommit: COMMIT },
    ...overrides,
  };
}

const several = makeRun({
  status: "failed",
  checks: [
    { scriptId: "a", scriptName: "Lint", command: "a", status: "passed", durationMs: 300 },
    { scriptId: "b", scriptName: "Types", command: "b", status: "failed", durationMs: 41_200 },
    {
      scriptId: "c",
      scriptName: "Tests",
      command: "c",
      status: "failed",
      timedOut: true,
      durationMs: 120_000,
    },
  ],
});

describe("receipt comment", () => {
  it("names each check with its result and time, and leaves out commands and output", () => {
    const render = (run: OrchestrationVerificationRun, outdated = false) =>
      renderReceiptComment({
        result: receiptResultOf(run, COMMIT),
        outdated,
        platform: "darwin",
      });
    expect(render(several).split("\n")).toEqual([
      "### Receipt: 2 of 3 checks failed",
      "",
      "Checked commit `abcdef1`.",
      "",
      "| Check | Result | Time |",
      "| --- | --- | --- |",
      "| Lint | Passed | under 1s |",
      "| Types | **Failed** | 41s |",
      "| Tests | **Timed out** | 2m |",
      "",
      "Run by Threadlines on a Mac, not reported by the agent.",
      "",
      expect.stringMatching(/^\[threadlines-receipt\]: # \([0-9a-f]{16}\)$/),
    ]);
    expect(render(makeRun())).toContain("| Test | Passed | 1m 2s |");
    expect(render(makeRun())).not.toMatch(/pnpm|private/);
    expect(render(makeRun(), true)).toMatch(
      /^### Receipt: out of date\n\nThis pull request has newer commits\. These results are for `abcdef1`\./,
    );
  });

  it("shows a script's name as plain text, whatever is in it", () => {
    const body = renderReceiptComment({
      result: receiptResultOf(
        makeRun({ scriptName: "a | b\n<img> [x](https://e.co) @team #12 `c` www.e.co GH-12" }),
        COMMIT,
      ),
      outdated: false,
      platform: "linux",
    });
    const row = body.split("\n").find((line) => line.includes("img"));
    expect(row).toBe(
      "| a \\| b &lt;img\\> \\[x\\]\\(https:\u200b//e.co\\) @\u200bteam #\u200b12 \\`c\\` www\u200b.e.co GH-\u200b12 | Passed | 1m 2s |",
    );
  });

  it("is recognized again, also after a host reformatted it, but not once its words changed", () => {
    const body = renderReceiptComment({
      result: receiptResultOf(several, COMMIT),
      outdated: false,
      platform: "win32",
    });
    const reformatted = `${body.replaceAll("\n", "\r\n").replaceAll("| ", "|  ")}\r\n`;
    expect(isReceiptComment(reformatted)).toBe(true);
    expect(sameReceiptComment(reformatted, body)).toBe(true);
    expect(sameReceiptComment(`${body}\nThanks!`, body)).toBe(false);
    for (const edited of [
      `${body}\nThanks!`,
      `Thanks!\n${body}`,
      body.replace("Checked commit", "Please look at"),
      body.replace("Windows PC,", "Windows PC"),
      body.replace("| Types |", "| Types (known flake) |"),
      body.replace("| Lint | Passed |", "| By hand | Passed | |\n| Lint | Passed |"),
      body.replace(/\n\[threadlines-receipt.*/, ""),
    ]) {
      expect(edited).not.toBe(body);
      expect(isReceiptComment(edited)).toBe(false);
      expect(sameReceiptComment(edited, body)).toBe(false);
    }
  });
});
