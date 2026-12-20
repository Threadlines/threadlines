import {
  CommandRequestId,
  CommandRunId,
  EnvironmentId,
  type OrchestrationCommandRun,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  consumePendingCommandRunReveal,
  requestCommandRunTerminalReveal,
  resetPendingCommandRunRevealsForTests,
  settleCommandRunTerminalReveal,
} from "./useCommandRunActions";

const ENV_ID = EnvironmentId.make("env-1");
const THREAD_ID = ThreadId.make("thread-1");
const OTHER_THREAD_ID = ThreadId.make("thread-2");

function makeRun(
  runId: string,
  overrides: Partial<OrchestrationCommandRun> = {},
): OrchestrationCommandRun {
  return {
    runId: CommandRunId.make(runId),
    terminalId: "terminal-1",
    mode: "insert",
    dialect: "powershell",
    command: "git status",
    source: { kind: "request", requestId: CommandRequestId.make("request-1") },
    turnId: TurnId.make("turn-1"),
    participantId: null,
    cwd: "C:\\repo",
    autoSend: true,
    status: "waiting",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: null,
    exitCode: null,
    error: null,
    hasOutput: false,
    heldReason: null,
    outputSentAt: null,
    outputMessageId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("command run terminal reveal", () => {
  afterEach(() => {
    resetPendingCommandRunRevealsForTests();
  });

  it("reveals the terminal once when a locally started run streams in", () => {
    const runId = CommandRunId.make("run-1");
    requestCommandRunTerminalReveal(ENV_ID, THREAD_ID, runId, 1_000);

    const run = makeRun("run-1", { terminalId: "terminal-picked", status: "starting" });
    expect(settleCommandRunTerminalReveal(ENV_ID, THREAD_ID, [run], 1_050)).toBe("terminal-picked");
    expect(settleCommandRunTerminalReveal(ENV_ID, THREAD_ID, [run], 1_100)).toBeNull();
    expect(consumePendingCommandRunReveal(ENV_ID, THREAD_ID, runId)).toBe(false);
  });

  it("does not reveal again after the RPC response already consumed the pending run", () => {
    const runId = CommandRunId.make("run-2");
    requestCommandRunTerminalReveal(ENV_ID, THREAD_ID, runId, 1_000);

    expect(consumePendingCommandRunReveal(ENV_ID, THREAD_ID, runId)).toBe(true);
    expect(
      settleCommandRunTerminalReveal(
        ENV_ID,
        THREAD_ID,
        [makeRun("run-2", { terminalId: "terminal-2", status: "waiting" })],
        1_100,
      ),
    ).toBeNull();
  });

  it("ignores runs started on other threads or other devices", () => {
    const runId = CommandRunId.make("run-local");
    requestCommandRunTerminalReveal(ENV_ID, THREAD_ID, runId, 1_000);

    expect(
      settleCommandRunTerminalReveal(
        ENV_ID,
        THREAD_ID,
        [makeRun("run-other-device", { terminalId: "terminal-other" })],
        1_050,
      ),
    ).toBeNull();
    expect(
      settleCommandRunTerminalReveal(
        ENV_ID,
        OTHER_THREAD_ID,
        [makeRun("run-local", { terminalId: "terminal-1" })],
        1_050,
      ),
    ).toBeNull();
  });

  it("clears failed or cancelled runs without revealing a terminal", () => {
    const failedRunId = CommandRunId.make("run-failed");
    const cancelledRunId = CommandRunId.make("run-cancelled");
    requestCommandRunTerminalReveal(ENV_ID, THREAD_ID, failedRunId, 1_000);
    requestCommandRunTerminalReveal(ENV_ID, THREAD_ID, cancelledRunId, 1_000);

    expect(
      settleCommandRunTerminalReveal(
        ENV_ID,
        THREAD_ID,
        [
          makeRun("run-failed", { status: "failed", error: "The terminal could not start." }),
          makeRun("run-cancelled", { status: "cancelled" }),
        ],
        1_050,
      ),
    ).toBeNull();
    expect(consumePendingCommandRunReveal(ENV_ID, THREAD_ID, failedRunId)).toBe(false);
    expect(consumePendingCommandRunReveal(ENV_ID, THREAD_ID, cancelledRunId)).toBe(false);
  });

  it("expires stale pending reveals after the TTL", () => {
    const runId = CommandRunId.make("run-expired");
    requestCommandRunTerminalReveal(ENV_ID, THREAD_ID, runId, 1_000);

    expect(
      settleCommandRunTerminalReveal(ENV_ID, THREAD_ID, [makeRun("run-expired")], 62_000),
    ).toBeNull();
  });
});
