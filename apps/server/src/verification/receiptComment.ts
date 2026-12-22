/**
 * The comment that shows a thread's check results on its pull request. Anyone
 * who can read the pull request reads it, so it names the checks and says how
 * they went, never the commands or their output.
 */
import { createHash } from "node:crypto";

import type { OrchestrationVerificationRun } from "@threadlines/contracts";
import { verificationChecksOf } from "@threadlines/shared/threadVerification";
import * as Schema from "effect/Schema";

/** What a comment shows, kept so it can be written again after the run is gone. */
export const ReceiptResult = Schema.Struct({
  runId: Schema.String,
  /** The pull request's commit whose files were checked. */
  commit: Schema.String,
  checks: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      result: Schema.Literals(["passed", "failed", "timed_out"]),
      durationMs: Schema.NullOr(Schema.Number),
    }),
  ),
});
export type ReceiptResult = typeof ReceiptResult.Type;

/**
 * The last line, which no reader sees: a fingerprint of the rest. Once somebody
 * edits the comment, the two no longer match.
 */
const MARK = /\n\[threadlines-receipt\]: # \(([0-9a-f]{16})\)\s*$/;

/** A body without what a host may do to its spacing and escapes. */
const plain = (body: string) =>
  body
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/[\\\u200b]/g, "")
    .replace(/\s+/g, " ")
    .trim();

const fingerprint = (body: string) =>
  createHash("sha256").update(plain(body)).digest("hex").slice(0, 16);

export function receiptResultOf(run: OrchestrationVerificationRun, commit: string): ReceiptResult {
  return {
    runId: run.runId,
    commit,
    checks: verificationChecksOf(run).map((check) => ({
      name: check.scriptName,
      result:
        check.status === "passed" ? "passed" : check.timedOut === true ? "timed_out" : "failed",
      durationMs: check.durationMs ?? null,
    })),
  };
}

/** A script's name as plain text in a table cell: no markup, no links, nobody mentioned. */
function escapeCell(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/([\\`*_{}[\]()|~>])/g, "\\$1")
    .replace(/([@#!])(?=\w)/g, "$1\u200b")
    .replace(/:\/\//g, ":\u200b//")
    .replace(/\bwww\./gi, (www) => `${www.slice(0, 3)}\u200b.`)
    .replace(/\bGH-(?=\d)/gi, "$&\u200b");
}

function formatTime(durationMs: number | null): string {
  if (durationMs === null) return "";
  const seconds = Math.round(durationMs / 1000);
  if (seconds < 1) return "under 1s";
  if (seconds < 60) return `${seconds}s`;
  const rest = seconds % 60;
  return rest === 0 ? `${Math.floor(seconds / 60)}m` : `${Math.floor(seconds / 60)}m ${rest}s`;
}

function verdict({ checks }: ReceiptResult): string {
  const failed = checks.filter((check) => check.result !== "passed").length;
  const total = checks.length;
  if (failed === 0) return total === 1 ? "check passed" : `${total} checks passed`;
  return total === 1 ? "check failed" : `${failed} of ${total} checks failed`;
}

const RESULT_LABEL = {
  passed: "Passed",
  failed: "**Failed**",
  timed_out: "**Timed out**",
} as const;

const COMPUTER_LABEL: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "a Mac",
  win32: "a Windows PC",
  linux: "a Linux computer",
};

export function renderReceiptComment(input: {
  readonly result: ReceiptResult;
  /** The pull request has newer commits that nobody checked. */
  readonly outdated: boolean;
  readonly platform: NodeJS.Platform;
}): string {
  const { result, outdated } = input;
  const commit = `\`${result.commit.slice(0, 7)}\``;
  const text = [
    `### Receipt: ${outdated ? "out of date" : verdict(result)}`,
    "",
    outdated
      ? `This pull request has newer commits. These results are for ${commit}.`
      : `Checked commit ${commit}.`,
    "",
    "| Check | Result | Time |",
    "| --- | --- | --- |",
    ...result.checks.map(
      (check) =>
        `| ${escapeCell(check.name)} | ${RESULT_LABEL[check.result]} | ${formatTime(check.durationMs)} |`,
    ),
    "",
    `Run by Threadlines on ${COMPUTER_LABEL[input.platform] ?? "a computer"}, not reported by the agent.`,
  ].join("\n");
  return `${text}\n\n[threadlines-receipt]: # (${fingerprint(text)})`;
}

/** Whether a comment is one of these, whichever computer wrote it, and nobody edited it. */
export function isReceiptComment(body: string): boolean {
  const mark = MARK.exec(body);
  return mark !== null && fingerprint(body.slice(0, mark.index)) === mark[1];
}

/** Whether two bodies say the same, however a host spaced or escaped them. */
export function sameReceiptComment(left: string, right: string): boolean {
  return plain(left) === plain(right);
}
