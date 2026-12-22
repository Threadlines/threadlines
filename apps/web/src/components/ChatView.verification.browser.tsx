import {
  CheckpointRef,
  EventId,
  MessageId,
  ORCHESTRATION_WS_METHODS,
  ThreadId,
  TurnId,
  VerificationRunId,
  WS_METHODS,
  type CheckReceipt,
  type OrchestrationReadModel,
} from "@threadlines/contracts";
import { page } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { buildChecksRequest } from "~/projectScripts";
import {
  createSnapshotForTargetUser,
  DEFAULT_VIEWPORT,
  isoAt,
  LOCAL_ENVIRONMENT_ID,
  mountChatView,
  registerChatViewSuiteHooks,
  rpcHarness,
  SECOND_PROJECT_ID,
  THREAD_ID,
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
              {
                id: "lint",
                name: "Lint",
                command: "pnpm lint",
                icon: "lint",
                runOnWorktreeCreate: false,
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
      await page.getByText("Check after edits").click();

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

  it("sets up checks: drafts for an agent, or tries the found commands and turns them on with the install step", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: MessageId.make("msg-user-checks-setup"),
        targetText: "Set up checks",
      }),
      configureFixture: (fixture) => {
        withPrimaryCapabilities(fixture, { checkReceipts: true, projectChecks: true });
        fixture.serverConfig = {
          ...fixture.serverConfig,
          settings: { ...fixture.serverConfig.settings, defaultThreadEnvMode: "worktree" },
        };
      },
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
        .toMatchTextContent(/^Help me turn on checks.*npm run typecheck.*npm test/);
      expect(dispatchedCommands()).toEqual([]);

      // After a failed try it asks about that, in the folder where it failed.
      await openDialog();
      await page.getByRole("button", { name: "Try it" }).click();
      await vi.waitFor(() => expect(trials()).toHaveLength(1));
      rpcHarness.emitStreamValue(WS_METHODS.projectChecksTry, {
        outcome: "could_not_start",
        durationMs: 40,
        outputTail: "exec: corepack: not found",
        uncommittedChanges: false,
      });
      await page.getByRole("button", { name: "Ask an agent to fix it" }).click();
      const composer = page.getByTestId("composer-editor");
      await expect.element(composer).toMatchTextContent(/npm run typecheck/);
      await expect.element(composer).toMatchTextContent(/corepack: not found/);
      await expect.element(page.getByText("Current checkout")).toBeInTheDocument();
      expect(dispatchedCommands()).toEqual([]);

      const finish = (outcome: "passed" | "failed", durationMs: number) =>
        rpcHarness.emitStreamValue(WS_METHODS.projectChecksTry, {
          outcome,
          durationMs,
          outputTail: "cart.test.ts",
          uncommittedChanges: false,
        });
      await openDialog();
      await page.getByRole("checkbox", { name: /npm test/ }).click();
      await page.getByText("in each new worktree").click();
      await page.getByRole("button", { name: "Try 2 commands" }).click();
      await vi.waitFor(() => expect(trials()).toMatchObject([{ command: "npm run typecheck" }]));
      await page.getByRole("button", { name: "Stop" }).click();
      await vi.waitFor(() => expect(trials()).toEqual([]));

      // One after the other. What finished stays when another fails or a second try is stopped.
      await page.getByRole("button", { name: "Try 2 commands" }).click();
      await vi.waitFor(() => expect(trials()).toMatchObject([{ command: "npm run typecheck" }]));
      finish("passed", 1_900);
      await vi.waitFor(() => expect(trials()).toMatchObject([{ command: "npm test" }]));
      finish("failed", 3_000);
      await expect
        .element(page.getByText("1 of 2 didn't pass. Untick it to turn on the rest."))
        .toBeInTheDocument();
      await page.getByRole("button", { name: "Try again" }).click();
      await vi.waitFor(() => expect(trials()).toMatchObject([{ command: "npm test" }]));
      await page.getByRole("button", { name: "Stop" }).click();
      await expect.element(page.getByText(/^1 of 2 didn't pass/)).toBeInTheDocument();
      await page.getByRole("button", { name: "Try again" }).click();
      await vi.waitFor(() => expect(trials()).toMatchObject([{ command: "npm test" }]));
      finish("passed", 4_100);
      await expect.element(page.getByText("Both passed in 6.0s. Not on yet.")).toBeInTheDocument();
      await page.getByRole("checkbox", { name: /npm test/ }).click();
      await expect.element(page.getByText("Passed in 1.9s. Not on yet.")).toBeInTheDocument();
      await page.getByRole("checkbox", { name: /npm test/ }).click();
      expect(dispatchedCommands()).toEqual([]);

      await page.getByRole("button", { name: "Turn on 2 checks" }).click();
      await vi.waitFor(() =>
        expect(dispatchedCommands()).toMatchObject([
          {
            type: "project.meta.update",
            scripts: [
              { command: "npm run typecheck", verifyOnTurnEnd: true, verifyTimeoutSeconds: 120 },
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

  it("renders an exhausted verification failure card and dispatches Ask to fix, Run again, and Pause", async () => {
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
        .element(page.getByText("Check failed after 2 retries", { exact: true }))
        .toBeInTheDocument();
      await expect
        .element(page.getByText("Exit code 1. Threadlines ran this itself.", { exact: true }))
        .toBeInTheDocument();

      const outputEl = document.querySelector<HTMLElement>('[data-verification-output="true"]');
      expect(outputEl?.textContent).toContain("AssertionError: expected 2 to be 3");

      wsRequests.length = 0;
      await page.getByRole("button", { name: "Run again" }).click();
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
      await page.getByRole("button", { name: "Ask Codex to fix" }).click();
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
      // The header that folds the card, the check's own row, then the two choices.
      expect(
        Array.from(cards[0]!.querySelectorAll("button"), (button) => button.textContent).slice(2),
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
      await expect.element(page.getByText("Running", { exact: true }).first()).toBeInTheDocument();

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
        .element(page.getByText("Automatic checks are paused for this thread."))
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

  const CHECKED_RUN = {
    runId: VerificationRunId.make("vrun-several"),
    turnId: VERIFY_TURN_ID,
    rootTurnId: VERIFY_TURN_ID,
    scriptId: "types",
    scriptName: "Type check, Unit tests",
    command: "pnpm typecheck && pnpm test",
    trigger: "auto" as const,
    status: "passed" as const,
    attempt: 0,
    maxRetries: 2,
    startedAt: VERIFY_STARTED_AT,
    finishedAt: VERIFY_FINISHED_AT,
    durationMs: 17_200,
    exitCode: 0,
    timedOut: false,
    code: { tree: "tree-1", headCommit: "a41f9c2d00000000000000000000000000000000" },
    checks: [
      {
        scriptId: "types",
        scriptName: "Type check",
        command: "pnpm typecheck",
        status: "passed" as const,
        durationMs: 11_000,
        exitCode: 0,
        outputTail: "Found 0 errors in 212 files.",
      },
      {
        scriptId: "tests",
        scriptName: "Unit tests",
        command: "pnpm test",
        status: "passed" as const,
        durationMs: 6_200,
        exitCode: 0,
        outputTail: "48 passed (48)",
      },
    ],
  };
  const receipt = (overrides: Partial<CheckReceipt> = {}): CheckReceipt => ({
    threadId: THREAD_ID,
    runId: CHECKED_RUN.runId,
    code: "same",
    changed: null,
    commit: CHECKED_RUN.code.headCommit,
    pullRequest: {
      number: 214,
      url: "https://github.com/acme/shop/pull/214",
      match: "exact",
      differing: null,
      comment: null,
      writing: false,
      problem: null,
    },
    ...overrides,
  });

  it("adds a run's results to the pull request, and says so once the code changed", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      configureFixture: (fixture) => withPrimaryCapabilities(fixture, { checkReceipts: true }),
      snapshot: withVerifyProjectAndTurn(
        createSnapshotForTargetUser({
          targetMessageId: MessageId.make("msg-user-verify-receipt"),
          targetText: "Fix the cart",
        }),
        { paused: false, runs: [CHECKED_RUN] },
      ),
    });
    const send = (value: CheckReceipt) =>
      rpcHarness.emitStreamValue(WS_METHODS.checkReceiptsSubscribe, value);

    try {
      await waitForServerConfigToApply();
      const card = page.getByRole("region", { name: "Receipt" });
      await expect.element(card.getByText("2 checks passed", { exact: true })).toBeInTheDocument();
      await vi.waitFor(() =>
        expect(wsRequests).toContainEqual(
          expect.objectContaining({
            _tag: WS_METHODS.checkReceiptsSubscribe,
            threadId: THREAD_ID,
          }),
        ),
      );
      expect(document.querySelectorAll("[data-verification-output]")).toHaveLength(0);
      await card.getByRole("button", { name: /Unit tests/ }).click();
      await expect.element(card.getByText("48 passed (48)")).toBeInTheDocument();

      send(receipt());
      await expect.element(card.getByText("a41f9c2", { exact: true })).toBeInTheDocument();
      await card.getByRole("button", { name: "Add to PR #214" }).click();
      await vi.waitFor(() =>
        expect(wsRequests).toContainEqual(
          expect.objectContaining({
            _tag: WS_METHODS.checkReceiptsAddToPullRequest,
            threadId: THREAD_ID,
            runId: "vrun-several",
            pullRequestUrl: "https://github.com/acme/shop/pull/214",
          }),
        ),
      );

      const commentUrl = "https://github.com/acme/shop/pull/214#issuecomment-1";
      send(
        receipt({
          code: "changed",
          changed: { paths: ["cart/totals.ts", "cart/cart.tsx"], count: 2 },
          pullRequest: {
            ...receipt().pullRequest!,
            comment: { url: commentUrl, runId: CHECKED_RUN.runId, outdated: false },
          },
        }),
      );
      await expect
        .element(card.getByText("Code changed since", { exact: true }))
        .toBeInTheDocument();
      expect(document.querySelector('[data-receipt-note="code"]')?.textContent).toBe(
        "2 files changed after this ran: cart/totals.ts, cart/cart.tsx.",
      );
      await expect
        .element(card.getByRole("link", { name: "View on PR #214" }))
        .toHaveAttribute("href", commentUrl);
    } finally {
      await mounted.cleanup();
    }
  });

  /** The snapshot with commands the agent ran in the checked turn. */
  const withCommands = (
    snapshot: OrchestrationReadModel,
    commands: ReadonlyArray<{
      readonly command: string;
      readonly exitCode?: number;
      readonly output?: string;
    }>,
  ): OrchestrationReadModel => ({
    ...snapshot,
    threads: snapshot.threads.map((thread, index) =>
      index === 0
        ? {
            ...thread,
            activities: commands.map(({ command, exitCode = 0, output = "" }, position) => ({
              id: EventId.make(`activity-check-${position}`),
              tone: "tool" as const,
              kind: "tool.completed" as const,
              summary: "Command run",
              payload: {
                itemType: "command_execution",
                status: exitCode === 0 ? "completed" : "failed",
                data: {
                  item: {
                    type: "commandExecution",
                    id: `check-${position}`,
                    command,
                    exitCode,
                    aggregatedOutput: output,
                  },
                },
              },
              turnId: VERIFY_TURN_ID,
              sequence: position + 1,
              createdAt: VERIFY_TURN_AT,
            })),
          }
        : thread,
    ),
  });
  const AGENT_COMMANDS = [
    { command: "npx tsc --noEmit" },
    { command: "cd apps/web && npx vitest run cart 2>&1 | tail -3", output: "Duration  1.2s" },
    { command: "npm run lint", exitCode: 1, output: "cart.ts\n  4:7  error  unused" },
  ];

  it("lists what the agent ran itself on the receipt, and saves one as a check", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      configureFixture: (fixture) =>
        withPrimaryCapabilities(fixture, { checkReceipts: true, projectChecks: true }),
      snapshot: withCommands(
        withVerifyProjectAndTurn(
          createSnapshotForTargetUser({
            targetMessageId: MessageId.make("msg-user-verify-agent"),
            targetText: "Fix the cart",
          }),
          { paused: false, runs: [CHECKED_RUN] },
        ),
        AGENT_COMMANDS,
      ),
      resolveRpc: (body) =>
        body._tag === WS_METHODS.projectChecksInspect
          ? {
              suggestions: [{ name: "Typecheck", command: "npm run typecheck", icon: "build" }],
              installCommand: null,
            }
          : undefined,
    });

    try {
      await waitForServerConfigToApply();
      const card = page.getByRole("region", { name: "Receipt" });
      const line = card.getByRole("button", { name: /also ran 3 checks/ });
      await expect.element(line.getByText("1 failed", { exact: true })).toBeInTheDocument();
      expect(document.querySelectorAll("[data-agent-check]")).toHaveLength(0);
      await line.click();
      expect(
        [...document.querySelectorAll("[data-agent-check]")].map((row) =>
          row.getAttribute("data-agent-check-verdict"),
        ),
      ).toEqual(["passed", "unconfirmed", "failed"]);

      await card.getByRole("button", { name: /npx vitest run cart/ }).click();
      await expect.element(card.getByText("Duration 1.2s")).toBeInTheDocument();
      await card.getByRole("button", { name: "Save as a check" }).click();

      const dialog = page.getByRole("dialog", { name: "Add checks" });
      await expect
        .element(dialog.getByRole("textbox", { name: "Command" }))
        .toHaveValue("cd apps/web && npx vitest run cart");
      await dialog.getByRole("button", { name: "Try it" }).click();
      await vi.waitFor(() =>
        expect(
          [...rpcHarness.activeStreams].find((body) => body._tag === WS_METHODS.projectChecksTry),
        ).toMatchObject({ command: "cd apps/web && npx vitest run cart" }),
      );
      rpcHarness.emitStreamValue(WS_METHODS.projectChecksTry, {
        outcome: "passed",
        durationMs: 2_000,
        outputTail: null,
        uncommittedChanges: false,
      });
      await dialog.getByRole("button", { name: "Turn on", exact: true }).click();
      await vi.waitFor(() =>
        expect(
          dispatchedCommands().findLast((command) => command.type === "project.meta.update"),
        ).toMatchObject({
          scripts: [
            { id: "verify", verifyOnTurnEnd: true },
            { id: "lint" },
            {
              name: "Test",
              command: "cd apps/web && npx vitest run cart",
              verifyOnTurnEnd: true,
            },
          ],
        }),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("offers to turn on what the agent suggests, in a thread that asked for checks", async () => {
    const base = withVerifyProjectAndTurn(
      createSnapshotForTargetUser({
        targetMessageId: MessageId.make("msg-user-verify-suggests"),
        targetText: "All five",
      }),
      { paused: false, runs: [] },
      { includeScript: false },
    );
    const [thread] = base.threads as [OrchestrationReadModel["threads"][number]];
    const asked = thread.messages.find((message) => message.role === "user")!.id;
    const otherThreadId = ThreadId.make("thread-other-project");
    const read = {
      suggestions: [{ name: "Typecheck", command: "npm run typecheck", icon: "build" }],
      installCommand: null,
    };
    let finishReading: ((result: typeof read) => void) | null = null;
    let slowRead: Promise<typeof read> | null = new Promise((resolve) => {
      finishReading = resolve;
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      configureFixture: (fixture) =>
        withPrimaryCapabilities(fixture, { checkReceipts: true, projectChecks: true }),
      snapshot: {
        ...base,
        projects: [
          ...base.projects,
          { ...base.projects[0]!, id: SECOND_PROJECT_ID, workspaceRoot: "/repo/other" },
        ],
        threads: [
          {
            ...thread,
            worktreePath: "/repo/worktrees/flows",
            checkpoints: [
              {
                turnId: VERIFY_TURN_ID,
                checkpointTurnCount: 1,
                checkpointRef: CheckpointRef.make("refs/checkpoints/flows"),
                status: "ready",
                files: [{ path: "flows.test.ts", kind: "added", additions: 40, deletions: 0 }],
                assistantMessageId: ASSISTANT_MSG_ID,
                completedAt: VERIFY_TURN_AT,
              },
            ],
            messages: thread.messages.map((message) =>
              message.id === asked
                ? { ...message, text: buildChecksRequest({ found: [], on: [] }) }
                : message.id === ASSISTANT_MSG_ID
                  ? { ...message, text: "They take 4s.\n\n```sh\nnpm test -- flows\n```" }
                  : message,
            ),
          },
          {
            ...thread,
            id: otherThreadId,
            projectId: SECOND_PROJECT_ID,
            messages: [{ ...thread.messages[0]!, text: "Another project" }],
          },
        ],
      },
      resolveRpc: (body) =>
        body._tag === WS_METHODS.projectChecksInspect ? (slowRead ?? read) : undefined,
    });
    const trials = () =>
      [...rpcHarness.activeStreams].filter((body) => body._tag === WS_METHODS.projectChecksTry);
    const finish = (outcome: "passed" | "failed") =>
      rpcHarness.emitStreamValue(WS_METHODS.projectChecksTry, {
        outcome,
        durationMs: 4_000,
        outputTail: "No test files found",
        uncommittedChanges: false,
      });

    try {
      await waitForServerConfigToApply();
      const card = page.getByRole("region", { name: "Checks to turn on" });
      await expect.element(card.getByText("npm test -- flows")).toBeInTheDocument();
      await expect.element(card.getByText(/merge the branch and run git pull/)).toBeInTheDocument();
      await card.getByRole("button", { name: "Turn on" }).click();

      // Closed before it has read the project, the window starts nothing.
      await expect.element(page.getByText("Looking for commands...")).toBeInTheDocument();
      // Until then it doesn't know what else to try, or to tell an agent about.
      for (const name of ["Try it", "Ask an agent instead"]) {
        await expect.element(page.getByRole("button", { name })).toBeDisabled();
      }
      const close = page.getByRole("dialog").getByRole("button", { name: "Close" }).element();
      (close as HTMLElement).click();
      finishReading!(read);
      slowRead = null;
      await expect.element(page.getByText("Pick commands to run after")).not.toBeInTheDocument();
      expect(wsRequests.filter((body) => body._tag === WS_METHODS.projectChecksTry)).toEqual([]);

      // The window opens with it running, and says why it can fail there.
      await card.getByRole("button", { name: "Turn on" }).click();
      await vi.waitFor(() => expect(trials()).toMatchObject([{ command: "npm test -- flows" }]));
      finish("failed");
      const dialog = page.getByRole("dialog", { name: "Set up checks" });
      await expect
        .element(dialog.getByText(/merge the branch and run git pull/))
        .toBeInTheDocument();

      // It closes with its thread. It never tries the command in another project.
      const openThread = (threadId: ThreadId) =>
        mounted.router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: LOCAL_ENVIRONMENT_ID, threadId },
        });
      wsRequests.length = 0;
      await openThread(otherThreadId);
      await expect.element(page.getByText("Another project")).toBeInTheDocument();
      await expect.element(dialog).not.toBeInTheDocument();
      await openThread(THREAD_ID);
      await expect.element(card).toBeInTheDocument();
      await expect.element(dialog).not.toBeInTheDocument();
      expect(wsRequests.filter((body) => body._tag === WS_METHODS.projectChecksTry)).toEqual([]);

      await card.getByRole("button", { name: "Turn on" }).click();
      await vi.waitFor(() => expect(trials()).toHaveLength(1));
      finish("passed");
      wsRequests.length = 0;
      await dialog.getByRole("button", { name: "Turn on", exact: true }).click();
      await vi.waitFor(() =>
        expect(dispatchedCommands()).toMatchObject([
          {
            type: "project.meta.update",
            scripts: [{ name: "Test", command: "npm test -- flows", verifyOnTurnEnd: true }],
          },
        ]),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  const mountWithoutReceipt = (options?: { readonly includeScript?: boolean }) =>
    mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: withCommands(
        withVerifyProjectAndTurn(
          createSnapshotForTargetUser({
            targetMessageId: MessageId.make("msg-user-verify-alone"),
            targetText: "Do the types still check?",
          }),
          {
            paused: false,
            runs: [{ ...CHECKED_RUN, status: "skipped", skipReason: "no_edits", checks: [] }],
          },
          options,
        ),
        AGENT_COMMANDS.slice(0, 1),
      ),
    });

  it("gives what the agent ran a card of its own on a turn without a receipt", async () => {
    const mounted = await mountWithoutReceipt();
    try {
      await waitForServerConfigToApply();
      const card = page.getByRole("region", { name: "Checks the agent ran" });
      await card.getByRole("button", { name: /ran 1 check/ }).click();
      await expect.element(card.getByText("npx tsc --noEmit")).toBeInTheDocument();
      expect(page.getByRole("region", { name: "Receipt" }).query()).toBeNull();
      // This computer can't keep more than one check.
      expect(card.getByRole("button", { name: "Save as a check" }).query()).toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });

  it("holds that card back until it is known whether a receipt is coming", async () => {
    const snapshot = withCommands(
      withVerifyProjectAndTurn(
        createSnapshotForTargetUser({
          targetMessageId: MessageId.make("msg-user-verify-waits"),
          targetText: "Fix the cart",
        }),
        { paused: false, runs: [] },
      ),
      AGENT_COMMANDS.slice(0, 1),
    );
    const mounted = await mountChatView({ viewport: DEFAULT_VIEWPORT, snapshot });
    try {
      await waitForServerConfigToApply();
      await expect.element(page.getByText("Updated the parser and tests.")).toBeInTheDocument();
      expect(document.querySelector("[data-agent-checks]")).toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });

  it("leaves what the agent ran out of a project without checks", async () => {
    const mounted = await mountWithoutReceipt({ includeScript: false });
    try {
      await waitForServerConfigToApply();
      await expect.element(page.getByText("Updated the parser and tests.")).toBeInTheDocument();
      expect(document.querySelector("[data-agent-checks]")).toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });

  it("turns several actions on as checks, keeping every quick switch", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      configureFixture: (fixture) => withPrimaryCapabilities(fixture, { checkReceipts: true }),
      snapshot: withVerifyProjectAndTurn(
        createSnapshotForTargetUser({
          targetMessageId: MessageId.make("msg-user-verify-list"),
          targetText: "Set up checks",
        }),
        { paused: false, runs: [] },
      ),
      resolveRpc: (body) =>
        // The project's own update never comes back, so only the dialog knows.
        body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? { sequence: 1 } : undefined,
    });
    const lastChecks = () =>
      (
        dispatchedCommands().findLast((command) => command.type === "project.meta.update")
          ?.scripts as Array<Record<string, unknown>> | undefined
      )?.map(({ id, verifyOnTurnEnd, verifyMaxRetries }) => ({
        id,
        verifyOnTurnEnd,
        verifyMaxRetries,
      }));

    try {
      await waitForServerConfigToApply();
      await page.getByRole("button", { name: "Script actions" }).click();
      await page.getByRole("menuitem", { name: "Checks after edits" }).click();
      await page.getByRole("switch", { name: "Lint" }).click();
      await page.getByRole("switch", { name: "Test" }).click();
      await vi.waitFor(() =>
        expect(lastChecks()).toEqual([
          // Off, with its settings kept for the next time.
          { id: "verify", verifyOnTurnEnd: false, verifyMaxRetries: 2 },
          { id: "lint", verifyOnTurnEnd: true, verifyMaxRetries: 2 },
        ]),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("adds a found command as one more check, leaving the others on", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      configureFixture: (fixture) =>
        withPrimaryCapabilities(fixture, { checkReceipts: true, projectChecks: true }),
      snapshot: withVerifyProjectAndTurn(
        createSnapshotForTargetUser({
          targetMessageId: MessageId.make("msg-user-verify-add"),
          targetText: "Add a check",
        }),
        { paused: false, runs: [] },
      ),
      resolveRpc: (body) =>
        body._tag === WS_METHODS.projectChecksInspect
          ? {
              suggestions: [
                { name: "Typecheck", command: "npm run typecheck", icon: "build" },
                { name: "Test", command: "pnpm test", icon: "test" },
              ],
              installCommand: null,
            }
          : undefined,
    });

    try {
      await waitForServerConfigToApply();
      await page.getByRole("button", { name: "Script actions" }).click();
      await expect
        .element(page.getByRole("menuitem", { name: "Checks after edits" }))
        .toBeInTheDocument();
      expect(page.getByRole("menuitem", { name: "Set up checks" }).query()).toBeNull();
      await page.getByRole("menuitem", { name: "Checks after edits" }).click();
      await page.getByRole("button", { name: "Add checks" }).click();

      const dialog = page.getByRole("dialog", { name: "Add checks" });
      await expect.element(dialog.getByText("npm run typecheck")).toBeInTheDocument();
      // It is a check already.
      expect(dialog.getByText("pnpm test", { exact: true }).query()).toBeNull();
      await dialog.getByRole("button", { name: "Try it" }).click();
      await vi.waitFor(() =>
        expect(
          [...rpcHarness.activeStreams].filter((body) => body._tag === WS_METHODS.projectChecksTry),
        ).toHaveLength(1),
      );
      rpcHarness.emitStreamValue(WS_METHODS.projectChecksTry, {
        outcome: "passed",
        durationMs: 9_000,
        outputTail: null,
        uncommittedChanges: false,
      });
      await dialog.getByRole("button", { name: "Turn on", exact: true }).click();
      await vi.waitFor(() =>
        expect(
          dispatchedCommands().findLast((command) => command.type === "project.meta.update"),
        ).toMatchObject({
          scripts: [
            { id: "verify", verifyOnTurnEnd: true },
            { id: "lint" },
            { command: "npm run typecheck", verifyOnTurnEnd: true, verifyMaxRetries: 2 },
          ],
        }),
      );
    } finally {
      await mounted.cleanup();
    }
  });
});
