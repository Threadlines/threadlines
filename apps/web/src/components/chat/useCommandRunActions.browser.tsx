import "../../index.css";

import {
  CommandRequestId,
  CommandRunId,
  type CommandRunStartInput,
  type CommandRunStartResult,
  type EnvironmentApi,
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  type OrchestrationCommandRequest,
  type OrchestrationCommandRun,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import { page } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "~/environmentApi";
import { writePrimaryEnvironmentDescriptor } from "~/environments/primary/context";
import { resetTestPage } from "~/lib/testPage.browser-harness";
import { TransportRequestLostError } from "~/rpc/transportError";
import { toastManager } from "../ui/toast";
import type { ThreadTerminalGroup } from "../../types";
import { CommandRequestRow, CommandRunActionsContext } from "./CommandRuns";
import {
  resetPendingCommandRunRevealsForTests,
  useCommandRunActions,
} from "./useCommandRunActions";

const ENV_ID = EnvironmentId.make("env-phone");
const THREAD_ID = ThreadId.make("thread-phone");
const OTHER_THREAD_ID = ThreadId.make("thread-other");
const REQUEST_ID = CommandRequestId.make("request-phone");

const DESCRIPTOR: ExecutionEnvironmentDescriptor = {
  environmentId: ENV_ID,
  label: "Windows PC",
  platform: { os: "windows", arch: "x64" },
  serverVersion: "1.0.0",
  capabilities: {
    repositoryIdentity: true,
    commandRuns: true,
    followsInsertedCommands: true,
    terminalTabLists: true,
  },
};

const REQUEST: OrchestrationCommandRequest = {
  requestId: REQUEST_ID,
  turnId: TurnId.make("turn-1"),
  participantId: null,
  command: "gh auth login --web",
  reason: "Sign in to GitHub in the terminal.",
  dialect: "powershell",
  dismissedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function makeRun(
  runId: CommandRunId,
  terminalId: string,
  status: OrchestrationCommandRun["status"] = "waiting",
): OrchestrationCommandRun {
  return {
    runId,
    terminalId,
    mode: "insert",
    dialect: "powershell",
    command: REQUEST.command,
    source: { kind: "request", requestId: REQUEST_ID },
    turnId: TurnId.make("turn-1"),
    participantId: null,
    cwd: "C:\\repo",
    autoSend: true,
    status,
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
  };
}

function Harness(props: {
  readonly threadId?: ThreadId;
  readonly runs: ReadonlyArray<OrchestrationCommandRun>;
  readonly requests?: ReadonlyArray<OrchestrationCommandRequest>;
  readonly terminalIds?: ReadonlyArray<string>;
  readonly terminalGroups?: ReadonlyArray<ThreadTerminalGroup>;
  readonly measureTerminalCols?: () => Promise<number | null>;
  readonly focusTerminal: (terminalId: string) => void;
}) {
  const actions = useCommandRunActions({
    environmentId: ENV_ID,
    threadId: props.threadId ?? THREAD_ID,
    runs: props.runs,
    cwd: "C:\\repo",
    projectCwd: "C:\\repo",
    worktreePath: null,
    terminalIds: props.terminalIds ?? ["default"],
    terminalGroups: props.terminalGroups ?? [],
    measureTerminalCols: props.measureTerminalCols ?? (() => Promise.resolve(63)),
    focusTerminal: props.focusTerminal,
    agentLabel: () => "Codex",
  });
  return (
    <CommandRunActionsContext value={actions}>
      {(props.requests ?? [REQUEST]).map((request) => (
        <CommandRequestRow key={request.requestId} request={request} />
      ))}
    </CommandRunActionsContext>
  );
}

function installApi(
  start: (input: CommandRunStartInput) => Promise<CommandRunStartResult | undefined>,
) {
  writePrimaryEnvironmentDescriptor(DESCRIPTOR);
  __setEnvironmentApiOverrideForTests(ENV_ID, {
    commandRuns: {
      start,
      sendOutput: vi.fn(),
    },
  } as unknown as EnvironmentApi);
}

describe("useCommandRunActions", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    resetPendingCommandRunRevealsForTests();
    __resetEnvironmentApiOverridesForTests();
    writePrimaryEnvironmentDescriptor(null);
    await resetTestPage();
  });

  it.each([
    {
      name: "the drawer's width, for a new tab and an open one",
      props: {},
      sent: { cols: 63, colsFitTerminalIds: ["default"] },
    },
    {
      name: "which open tabs have the drawer to themselves",
      props: {
        terminalIds: ["left", "right", "alone"],
        terminalGroups: [
          { id: "split", terminalIds: ["left", "right"] },
          { id: "single", terminalIds: ["alone"] },
        ],
      },
      sent: { cols: 63, colsFitTerminalIds: ["alone"] },
    },
    {
      name: "the default width when the drawer can't be measured",
      props: { measureTerminalCols: () => Promise.reject(new Error("chunk failed")) },
      sent: { cols: 120, colsFitTerminalIds: undefined },
    },
  ])("sends $name", async ({ props, sent }) => {
    const start = vi.fn(async (input: CommandRunStartInput) => ({ terminalId: input.terminalId }));
    installApi(start);
    const screen = await render(<Harness runs={[]} focusTerminal={vi.fn()} {...props} />);
    try {
      await page.getByRole("button", { name: "Put in terminal" }).click();
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
      const { cols, colsFitTerminalIds } = start.mock.calls[0]![0];
      expect({ cols, colsFitTerminalIds }).toEqual(sent);
    } finally {
      await screen.unmount();
    }
  });

  it("puts a command in once until the server answers, and another one alongside it", async () => {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => void (answer = resolve));
    const start = vi.fn(async (input: CommandRunStartInput) => {
      await answered;
      return { terminalId: input.terminalId };
    });
    installApi(start);
    let measured!: () => void;
    const width = new Promise<number>((resolve) => void (measured = () => resolve(63)));
    const focusTerminal = vi.fn();
    const other = { ...REQUEST, requestId: CommandRequestId.make("other"), command: "gh pr list" };
    const chat = (requests: ReadonlyArray<OrchestrationCommandRequest>) => (
      <Harness
        runs={[]}
        requests={requests}
        focusTerminal={focusTerminal}
        measureTerminalCols={() => width}
      />
    );
    const screen = await render(chat([REQUEST, other]));
    try {
      const buttons = page.getByRole("button", { name: "Put in terminal" });
      // Taps the first card, whose button then goes away, and taps it again
      // once the chat has scrolled it out and back.
      const scrollAwayAndBack = async () => {
        await screen.rerender(chat([]));
        await screen.rerender(chat([REQUEST, other]));
        await expect.poll(() => buttons.elements()).toHaveLength(2);
      };
      const tapFirst = async () => {
        await buttons.nth(0).click();
        await expect.poll(() => buttons.elements()).toHaveLength(1);
      };
      // Before the width is known, and while the server has yet to answer.
      await tapFirst();
      await scrollAwayAndBack();
      await tapFirst();
      await buttons.click();
      measured();
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2));
      await scrollAwayAndBack();
      await tapFirst();
      answer();
      await vi.waitFor(() => expect(focusTerminal).toHaveBeenCalledTimes(2));
      expect(start.mock.calls.map(([input]) => input.command)).toEqual([
        REQUEST.command,
        other.command,
      ]);
    } finally {
      await screen.unmount();
    }
  });

  it("opens the terminal as soon as the started run streams in, without double-focusing on RPC resolution", async () => {
    let resolveStart!: (value: CommandRunStartResult) => void;
    let startedRunId: CommandRunId | null = null;
    installApi((input) => {
      startedRunId = input.runId;
      return new Promise<CommandRunStartResult>((resolve) => {
        resolveStart = resolve;
      });
    });

    const focusTerminal = vi.fn();
    const screen = await render(<Harness runs={[]} focusTerminal={focusTerminal} />);
    try {
      await page.getByRole("button", { name: "Put in terminal" }).click();
      await vi.waitFor(() => {
        expect(startedRunId).not.toBeNull();
      });

      await screen.rerender(
        <Harness
          runs={[makeRun(startedRunId!, "terminal-reused", "starting")]}
          focusTerminal={focusTerminal}
        />,
      );
      await vi.waitFor(() => {
        expect(focusTerminal).toHaveBeenCalledTimes(1);
        expect(focusTerminal).toHaveBeenCalledWith("terminal-reused");
      });

      resolveStart({ terminalId: "terminal-reused" });
      await Promise.resolve();
      await Promise.resolve();
      expect(focusTerminal).toHaveBeenCalledTimes(1);
    } finally {
      await screen.unmount();
    }
  });

  it("still opens the terminal when the RPC drops on a mobile reconnect and the run arrives over the stream", async () => {
    let rejectStart!: (error: unknown) => void;
    let startedRunId: CommandRunId | null = null;
    installApi((input) => {
      startedRunId = input.runId;
      return new Promise<CommandRunStartResult>((_resolve, reject) => {
        rejectStart = reject;
      });
    });
    const toastSpy = vi.spyOn(toastManager, "add");

    const focusTerminal = vi.fn();
    const screen = await render(<Harness runs={[]} focusTerminal={focusTerminal} />);
    try {
      await page.getByRole("button", { name: "Put in terminal" }).click();
      await vi.waitFor(() => {
        expect(startedRunId).not.toBeNull();
      });

      rejectStart(new TransportRequestLostError());
      await vi.waitFor(() => {
        expect(toastSpy).toHaveBeenCalledTimes(1);
      });
      expect(focusTerminal).not.toHaveBeenCalled();

      // Reconnected stream delivers the run that actually started on the server.
      await screen.rerender(
        <Harness
          runs={[makeRun(startedRunId!, "terminal-1", "waiting")]}
          focusTerminal={focusTerminal}
        />,
      );
      await vi.waitFor(() => {
        expect(focusTerminal).toHaveBeenCalledTimes(1);
        expect(focusTerminal).toHaveBeenCalledWith("terminal-1");
      });
    } finally {
      await screen.unmount();
    }
  });

  it("suppresses the error toast if the run already arrived before a lost-socket rejection", async () => {
    let rejectStart!: (error: unknown) => void;
    let startedRunId: CommandRunId | null = null;
    installApi((input) => {
      startedRunId = input.runId;
      return new Promise<CommandRunStartResult>((_resolve, reject) => {
        rejectStart = reject;
      });
    });
    const toastSpy = vi.spyOn(toastManager, "add");

    const focusTerminal = vi.fn();
    const screen = await render(<Harness runs={[]} focusTerminal={focusTerminal} />);
    try {
      await page.getByRole("button", { name: "Put in terminal" }).click();
      await vi.waitFor(() => {
        expect(startedRunId).not.toBeNull();
      });

      await screen.rerender(
        <Harness
          runs={[makeRun(startedRunId!, "terminal-1", "waiting")]}
          focusTerminal={focusTerminal}
        />,
      );
      await vi.waitFor(() => {
        expect(focusTerminal).toHaveBeenCalledWith("terminal-1");
      });

      rejectStart(new TransportRequestLostError());
      await Promise.resolve();
      await Promise.resolve();
      expect(toastSpy).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("does not open the terminal on a different thread if the user navigated away before the RPC resolved", async () => {
    let resolveStart!: (value: CommandRunStartResult) => void;
    installApi(
      () =>
        new Promise<CommandRunStartResult>((resolve) => {
          resolveStart = resolve;
        }),
    );

    const focusTerminal = vi.fn();
    const screen = await render(
      <Harness threadId={THREAD_ID} runs={[]} focusTerminal={focusTerminal} />,
    );
    try {
      await page.getByRole("button", { name: "Put in terminal" }).click();
      await screen.rerender(
        <Harness threadId={OTHER_THREAD_ID} runs={[]} focusTerminal={focusTerminal} />,
      );

      resolveStart({ terminalId: "terminal-old-thread" });
      await Promise.resolve();
      await Promise.resolve();
      expect(focusTerminal).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });
});
