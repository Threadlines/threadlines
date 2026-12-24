import type { CiStep } from "@threadlines/contracts";
import { describe, expect, it } from "@effect/vitest";

import { readStepLog } from "./ciLog.ts";

const step = (
  number: number,
  name: string,
  startedAt: string,
  completedAt: string,
  status: CiStep["status"] = "success",
): CiStep => ({
  number,
  name,
  status,
  startedAt: `2026-12-23T${startedAt}Z`,
  completedAt: `2026-12-23T${completedAt}Z`,
});

// A shortened copy of a real job: three steps share 09:37:21, and cleanup shares the failure's second.
const STEPS = [
  step(1, "Set up job", "09:36:22", "09:36:22"),
  step(7, "Lint", "09:36:57", "09:37:21"),
  step(8, "Skipped on forks", "09:37:21", "09:37:21", "skipped"),
  step(9, "Vendored source is current", "09:37:21", "09:37:21"),
  step(10, "Typecheck", "09:37:21", "09:39:11"),
  step(13, "Check bundle size", "09:40:05", "09:40:06", "failure"),
  step(28, "Post Checkout", "09:40:06", "09:40:06"),
];
const ESC = "\u001b";
const LOG = [
  "\uFEFF2026-12-23T09:36:22.2089130Z Current runner version: '2.338.2'",
  "2026-12-23T09:36:57.1000000Z ##[group]Run vp lint",
  "2026-12-23T09:36:57.1000001Z shell: /usr/bin/bash -e {0}",
  "2026-12-23T09:36:57.1000002Z ##[endgroup]",
  "2026-12-23T09:37:21.0000000Z Found 0 warnings",
  "2026-12-23T09:37:21.1000000Z ##[group]Run node check-vendored.ts",
  "2026-12-23T09:37:21.1000001Z ##[endgroup]",
  "2026-12-23T09:37:21.2000000Z vendored source matches",
  "2026-12-23T09:37:21.3000000Z ##[group]Run vp run typecheck",
  "2026-12-23T09:37:21.3000001Z ##[endgroup]",
  "2026-12-23T09:39:10.0000000Z typecheck done",
  "2026-12-23T09:40:05.4000000Z ##[group]Run node check-web-bundle-size.ts",
  "2026-12-23T09:40:05.4000001Z env:",
  "2026-12-23T09:40:05.4000002Z   CI: true",
  "2026-12-23T09:40:05.4000003Z ##[endgroup]",
  `2026-12-23T09:40:05.9000000Z ${ESC}[31mFAIL${ESC}[0m: startup is 920,642 B`,
  "  a line of its own, without a time",
  "2026-12-23T09:40:06.0100000Z ##[error]Process completed with exit code 1.",
  "2026-12-23T09:40:06.0900000Z Post job cleanup.",
  "2026-12-23T09:40:06.1000000Z git config --unset-all",
  "",
].join("\n");

const read = (stepNumber: number | undefined, limit = 100) =>
  readStepLog({ text: LOG, steps: STEPS, stepNumber, limit });

describe("readStepLog", () => {
  it("shows what a failed step wrote, ending at its error", () => {
    expect(read(13)).toEqual({
      lines: [
        { text: "FAIL: startup is 920,642 B" },
        { text: "  a line of its own, without a time" },
        { text: "Process completed with exit code 1.", level: "error" },
      ],
      omitted: 0,
    });
  });

  it("tells apart steps that ran within the same second", () => {
    expect(read(7).lines).toEqual([{ text: "Found 0 warnings" }]);
    expect(read(9).lines).toEqual([{ text: "vendored source matches" }]);
    expect(read(10).lines).toEqual([{ text: "typecheck done" }]);
  });

  it("tells setting up apart from a first step in the same second, on Gitea", () => {
    const text = [
      "2026-12-23T09:00:00.1000000Z runner1(version:v2.0.0) received task 7",
      "2026-12-23T09:00:00.2000000Z ⭐ Run Main actions/checkout@v4",
      "2026-12-23T09:00:00.3000000Z cloned",
      "2026-12-23T09:00:00.4000000Z ⭐ Run Main make test",
      "2026-12-23T09:00:02.0000000Z ok",
    ].join("\n");
    const steps = [
      step(1, "Set up job", "09:00:00", "09:00:00"),
      step(2, "Checkout", "09:00:00", "09:00:00"),
      step(3, "Test", "09:00:00", "09:00:02"),
    ];
    const textOf = (stepNumber: number) =>
      readStepLog({ text, steps, stepNumber, limit: 9 }).lines.map((line) => line.text);
    expect(textOf(1)).toEqual(["runner1(version:v2.0.0) received task 7"]);
    expect(textOf(2)).toEqual(["⭐ Run Main actions/checkout@v4", "cloned"]);
    expect(textOf(3)).toEqual(["⭐ Run Main make test", "ok"]);
  });

  it("keeps one blank line where a step printed several", () => {
    const text = [
      "2026-12-23T09:00:00Z a",
      "2026-12-23T09:00:00Z ",
      "",
      "2026-12-23T09:00:01Z b",
      "",
    ];
    expect(
      readStepLog({ text: text.join("\n"), steps: [], stepNumber: undefined, limit: 9 }).lines,
    ).toEqual([{ text: "a" }, { text: "" }, { text: "b" }]);
  });

  it("keeps the end of a long step and says how much came before", () => {
    expect(read(13, 1)).toEqual({
      lines: [{ text: "Process completed with exit code 1.", level: "error" }],
      omitted: 2,
    });
  });

  it("removes terminal control codes, so a log can't redraw or retitle anything", () => {
    const hostile = `2026-12-23T09:40:05.9Z 10%\r100%${ESC}]0;title\u0007${ESC}[2J done\u0008`;
    expect(
      readStepLog({ text: hostile, steps: [], stepNumber: undefined, limit: 5 }).lines,
    ).toEqual([{ text: "100% done" }]);
  });
});
