/** The Windows flash and macOS bounce share the same desktop IPC decision. */
import { DesktopTaskbarStatusInputSchema } from "@threadlines/contracts";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { shouldAlertOnCompletion, shouldKeepCompletionAlert } from "./DesktopStatusIndicator.ts";

const decodeStatus = Schema.decodeUnknownSync(DesktopTaskbarStatusInputSchema);

it.each([
  ["only scheduled checks run", { checkingOnly: true, completedThreadCount: 1 }, true],
  ["the last reply was read", { checkingOnly: true, completedThreadCount: 0 }, false],
  ["ordinary work joins", { checkingOnly: false, completedThreadCount: 1 }, false],
  ["an older renderer reports work", { completedThreadCount: 1 }, false],
] as const)("handles an existing alert without replay when %s", (_, fields, keep) => {
  const input = decodeStatus({ status: "working", runningThreadCount: 1, ...fields });

  expect(shouldKeepCompletionAlert(input)).toBe(keep);
  expect(shouldAlertOnCompletion({ status: "completed" }, input)).toBe(false);
});

it.each([
  ["a quiet check restores a badge", "working", { notifyCompletion: false }, false],
  ["a late capture reports news", "completed", { notifyCompletion: true }, true],
  ["ordinary work finishes", "working", {}, true],
  ["the unread count changes at rest", "completed", {}, false],
] as const)("decides whether to flash or bounce when %s", (_, previous, override, expected) => {
  const input = decodeStatus({ status: "completed", completedThreadCount: 1, ...override });

  expect(shouldAlertOnCompletion({ status: previous }, input)).toBe(expected);
});
