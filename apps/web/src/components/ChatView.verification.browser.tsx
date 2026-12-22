import {
  MessageId,
  ORCHESTRATION_WS_METHODS,
  TurnId,
  VerificationRunId,
  WS_METHODS,
  type OrchestrationReadModel,
} from "@threadlines/contracts";
import { page } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createSnapshotForTargetUser,
  DEFAULT_VIEWPORT,
  isoAt,
  mountChatView,
  registerChatViewSuiteHooks,
  rpcHarness,
  waitForServerConfigToApply,
  withPrimaryCapabilities,
  wsRequests,
} from "./ChatView.browser-harness";

vi.mock("../lib/gitStatusState", () => ({
  getGitStatusSnapshot: () => ({ data: null, error: null, cause: null, isPending: false }),
  GIT_STATUS_STALE_MESSAGE: "Source control status isn't updating.",
  useGitStatus: () => ({ data: null, error: null, cause: null, isPending: false }),
  useGitStatuses: () => new Map(),
  rebuildGitStatusSubscription: () => undefined,
  refreshGitStatus: () => Promise.resolve(null),
  refreshLocalGitStatus: () => Promise.resolve(null),
  resetGitStatusStateForTests: () => undefined,
}));

const VERIFY_TURN_AT = isoAt(200);
const VERIFY_STARTED_AT = isoAt(201);
const VERIFY_FINISHED_AT = isoAt(205);
const VERIFY_TURN_ID = TurnId.make("turn-verify-1");
const ASSISTANT_MSG_ID = MessageId.make("msg-assistant-verify-1");

function withVerifyProjectAndTurn(
  snapshot: OrchestrationReadModel,
  verification: NonNullable<OrchestrationReadModel["threads"][number]["verification"]>,
  options?: { readonly includeScript?: boolean },
): OrchestrationReadModel {
  return {
    ...snapshot,
    projects: snapshot.projects.map((project, index) =>
      index === 0 && options?.includeScript !== false
        ? {
            ...project,
            scripts: [
              {
                id: "verify",
                name: "Test",
                command: "pnpm test",
                icon: "test",
                runOnWorktreeCreate: false,
                verifyOnTurnEnd: true,
                verifyMaxRetries: 2,
                verifyTimeoutSeconds: 120,
              },
            ],
          }
        : project,
    ),
    threads: snapshot.threads.map((thread, index) =>
      index === 0
        ? {
            ...thread,
            latestTurn: {
              turnId: VERIFY_TURN_ID,
              state: "completed",
              requestedAt: VERIFY_TURN_AT,
              startedAt: VERIFY_TURN_AT,
              completedAt: VERIFY_TURN_AT,
              assistantMessageId: ASSISTANT_MSG_ID,
            },
            messages: [
              ...thread.messages,
              {
                id: ASSISTANT_MSG_ID,
                role: "assistant",
                text: "Updated the parser and tests.",
                turnId: VERIFY_TURN_ID,
                streaming: false,
                createdAt: VERIFY_TURN_AT,
                updatedAt: VERIFY_TURN_AT,
              },
            ],
            verification,
          }
        : thread,
    ),
  };
}

function dispatchedCommands() {
  return wsRequests
    .filter((req) => req._tag === ORCHESTRATION_WS_METHODS.dispatchCommand)
    .map((req) => req as unknown as Record<string, unknown>);
}

describe("ChatView (full app): project verification checks", () => {
  registerChatViewSuiteHooks();

  it("saves a project verification script with retries and timeout from the Add Action dialog", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: MessageId.make("msg-user-verify-add"),
        targetText: "Configure checks",
      }),
    });

    try {
      await waitForServerConfigToApply();
      await page.getByRole("button", { name: "Add action" }).click();

      await page.getByLabelText("Name").fill("Verify");
      await page.getByLabelText("Command").fill("pnpm test");
      await page.getByText("Verify after edits").click();

      await page.getByRole("button", { name: "3", exact: true }).click();
      await page.getByLabelText("Timeout (seconds)").fill("180");

      wsRequests.length = 0;
      await page.getByRole("button", { name: "Save action" }).click();

      await vi.waitFor(() => {
        const updateCmd = dispatchedCommands().find((cmd) => cmd.type === "project.meta.update");
        expect(updateCmd).toBeDefined();
        const scripts = updateCmd?.scripts as Array<Record<string, unknown>> | undefined;
        expect(scripts).toHaveLength(1);
        expect(scripts?.[0]).toMatchObject({
          name: "Verify",
          command: "pnpm test",
          verifyOnTurnEnd: true,
          verifyMaxRetries: 3,
          verifyTimeoutSeconds: 180,
        });
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("sets up checks: drafts for an agent, or tries a found command and saves it with the install step", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: MessageId.make("msg-user-checks-setup"),
        targetText: "Set up checks",
      }),
      configureFixture: (fixture) => withPrimaryCapabilities(fixture, { projectChecks: true }),
      resolveRpc: (body) =>
        body._tag === WS_METHODS.projectChecksInspect
          ? {
              suggestions: [
                { name: "Typecheck", command: "npm run typecheck", icon: "build" },
                { name: "Test", command: "npm test", icon: "test" },
              ],
              installCommand: "npm install",
            }
          : undefined,
    });
    const openDialog = async () => {
      await page.getByRole("button", { name: "Add action" }).click();
      await page.getByRole("menuitem", { name: "Set up checks" }).click();
      await expect.element(page.getByRole("dialog")).toBeInTheDocument();
    };
    const trials = () =>
      [...rpcHarness.activeStreams].filter((body) => body._tag === WS_METHODS.projectChecksTry);

    try {
      await waitForServerConfigToApply();
      wsRequests.length = 0;
      await openDialog();
      await page.getByRole("button", { name: "Ask an agent instead" }).click();
      await expect
        .element(page.getByTestId("composer-editor"))
        .toMatchTextContent(/^Set up a few tests/);
      expect(dispatchedCommands()).toEqual([]);

      await openDialog();
      await page.getByText("npm test", { exact: true }).click();
      await page.getByText("in each new worktree").click();
      await page.getByRole("button", { name: "Try it" }).click();
      await vi.waitFor(() => expect(trials()).toMatchObject([{ command: "npm test" }]));
      await page.getByRole("button", { name: "Stop" }).click();
      await vi.waitFor(() => expect(trials()).toEqual([]));

      await page.getByRole("button", { name: "Try it" }).click();
      await vi.waitFor(() => expect(trials()).toHaveLength(1));
      rpcHarness.emitStreamValue(WS_METHODS.projectChecksTry, {
        outcome: "passed",
        durationMs: 4_100,
        outputTail: "42 passed",
        uncommittedChanges: false,
      });
      await expect.element(page.getByText("Passed in 4.1s.")).toBeInTheDocument();
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await vi.waitFor(() =>
        expect(dispatchedCommands()).toMatchObject([
          {
            type: "project.meta.update",
            scripts: [
              { command: "npm test", verifyOnTurnEnd: true, verifyTimeoutSeconds: 120 },
              { command: "npm install", runOnWorktreeCreate: true },
            ],
          },
        ]),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("renders an exhausted verification failure card and dispatches Ask agent to fix, Re-run, and Pause", async () => {
    const base = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("msg-user-verify-fail"),
      targetText: "Fix parser",
    });
    const snapshot = withVerifyProjectAndTurn(base, {
      paused: false,
      runs: [
        {
          runId: VerificationRunId.make("vrun-fail-1"),
          turnId: VERIFY_TURN_ID,
          rootTurnId: VERIFY_TURN_ID,
          scriptId: "verify",
          scriptName: "Test",
          command: "pnpm test",
          trigger: "auto",
          status: "failed",
          attempt: 2,
          maxRetries: 2,
          startedAt: VERIFY_STARTED_AT,
          finishedAt: VERIFY_FINISHED_AT,
          durationMs: 4200,
          exitCode: 1,
          timedOut: false,
          outputTail: "FAIL src/parser.test.ts\nAssertionError: expected 2 to be 3",
          willRetry: false,
          exhaustedReason: "max_retries",
        },
      ],
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
    });

    try {
      await waitForServerConfigToApply();
      await expect
        .element(page.getByText("Checks failed after 2 retries", { exact: true }))
        .toBeInTheDocument();
      await expect
        .element(page.getByText("Exited with code 1.", { exact: true }))
        .toBeInTheDocument();

      const outputEl = document.querySelector<HTMLElement>('[data-verification-output="true"]');
      expect(outputEl?.textContent).toContain("AssertionError: expected 2 to be 3");

      wsRequests.length = 0;
      await page.getByRole("button", { name: "Re-run" }).click();
      await vi.waitFor(() => {
        expect(dispatchedCommands().some((cmd) => cmd.type === "thread.verification.run")).toBe(
          true,
        );
      });

      wsRequests.length = 0;
      await page.getByRole("button", { name: "Pause checks" }).click();
      await vi.waitFor(() => {
        const pauseCmd = dispatchedCommands().find(
          (cmd) => cmd.type === "thread.verification.pause.set",
        );
        expect(pauseCmd).toMatchObject({ paused: true });
      });

      wsRequests.length = 0;
      await page.getByRole("button", { name: "Ask agent to fix" }).click();
      await vi.waitFor(() => {
        const turnCmd = dispatchedCommands().find((cmd) => cmd.type === "thread.turn.start");
        expect(turnCmd).toBeDefined();
        const message = turnCmd?.message as { text?: string } | undefined;
        expect(message?.text).toContain("AssertionError: expected 2 to be 3");
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("offers only Undo and Keep, on one card, while a changed test waits for the user", async () => {
    const run = {
      turnId: VERIFY_TURN_ID,
      rootTurnId: VERIFY_TURN_ID,
      scriptId: "verify",
      scriptName: "Test",
      command: "pnpm test",
      trigger: "auto" as const,
      status: "failed" as const,
      maxRetries: 2,
      startedAt: VERIFY_STARTED_AT,
      finishedAt: VERIFY_FINISHED_AT,
      durationMs: 4200,
      willRetry: false,
    };
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: withVerifyProjectAndTurn(
        createSnapshotForTargetUser({
          targetMessageId: MessageId.make("msg-user-verify-tests"),
          targetText: "Fix parser",
        }),
        {
          paused: false,
          runs: [
            { ...run, runId: VerificationRunId.make("vrun-older"), attempt: 0, exitCode: 1 },
            {
              ...run,
              runId: VerificationRunId.make("vrun-tests"),
              attempt: 1,
              exitCode: 0,
              outputTail: "All tests passed",
              failureCause: "tests_changed",
              changedTests: [{ path: "src/parser.test.ts", turnId: VERIFY_TURN_ID }],
            },
          ],
        },
      ),
    });

    try {
      await waitForServerConfigToApply();
      await expect
        .element(page.getByText("Passed (agent changed a test)", { exact: true }))
        .toBeInTheDocument();
      const cards = document.querySelectorAll('[data-verification-card="true"]');
      expect(cards).toHaveLength(1);
      expect(cards[0]?.textContent).toContain("parser.test.ts");
      // The header that folds the card, then the two choices.
      expect(
        Array.from(cards[0]!.querySelectorAll("button"), (button) => button.textContent).slice(1),
      ).toEqual(["Undo test changes", "Keep them"]);

      wsRequests.length = 0;
      await page.getByRole("button", { name: "Undo test changes" }).click();
      await page.getByRole("button", { name: "Keep them" }).click();
      await vi.waitFor(() => {
        expect(dispatchedCommands()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: "thread.verification.run",
              undoTestsOfRunId: "vrun-tests",
            }),
            expect.objectContaining({
              type: "thread.verification.tests.keep",
              runId: "vrun-tests",
            }),
          ]),
        );
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("renders a running verification card with Stop button and paused notice when paused", async () => {
    const base = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("msg-user-verify-running"),
      targetText: "Run tests",
    });
    const snapshot = withVerifyProjectAndTurn(base, {
      paused: false,
      runs: [
        {
          runId: VerificationRunId.make("vrun-running-1"),
          turnId: VERIFY_TURN_ID,
          rootTurnId: VERIFY_TURN_ID,
          scriptId: "verify",
          scriptName: "Test",
          command: "pnpm test",
          trigger: "auto",
          status: "running",
          attempt: 0,
          maxRetries: 2,
          startedAt: VERIFY_STARTED_AT,
        },
      ],
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
    });

    try {
      await waitForServerConfigToApply();
      await expect
        .element(page.getByText("Verifying", { exact: true }).first())
        .toBeInTheDocument();

      wsRequests.length = 0;
      await page.getByRole("button", { name: "Stop", exact: true }).click();
      await vi.waitFor(() => {
        const cancelCmd = dispatchedCommands().find(
          (cmd) => cmd.type === "thread.verification.cancel",
        );
        expect(cancelCmd).toMatchObject({ reason: "cancelled" });
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows the paused verification notice and dispatches resume", async () => {
    const base = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("msg-user-verify-paused"),
      targetText: "Paused checks",
    });
    const snapshot = withVerifyProjectAndTurn(base, {
      paused: true,
      runs: [],
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
    });

    try {
      await waitForServerConfigToApply();
      await expect
        .element(page.getByText("Automatic verification checks are paused for this thread."))
        .toBeInTheDocument();

      wsRequests.length = 0;
      await page.getByRole("button", { name: "Resume checks" }).click();
      await vi.waitFor(() => {
        const resumeCmd = dispatchedCommands().find(
          (cmd) => cmd.type === "thread.verification.pause.set",
        );
        expect(resumeCmd).toMatchObject({ paused: false });
      });
    } finally {
      await mounted.cleanup();
    }
  });
});
