import * as NodeFs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import {
  type ChatAttachment,
  CHECKPOINT_FILES_ACTIVITY_ID_PREFIX,
  type OrchestrationThread,
  ProviderDriverKind,
  TextGenerationError,
  ThreadId,
  TurnId,
  ThreadParticipantId,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import type { ProjectionSnapshotQueryShape } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { PersistenceSqlError } from "../../persistence/Errors.ts";
import {
  hasRecap,
  makeThreadContextSeedBuilder,
  type ThreadHandoffSummarize,
} from "./ThreadContextSeedBuilder.ts";

const THREAD_ID = ThreadId.make("thread-1");
const CODEX = ProviderDriverKind.make("codex");
const CLAUDE = ProviderDriverKind.make("claudeAgent");
const unusedProjectionQueryMethod = () => Effect.die("unused projection snapshot query method");

interface FakeMessage {
  readonly turnId?: TurnId;
  readonly participantId?: ThreadParticipantId;
  readonly id?: string | undefined;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly createdAt: string;
}

interface FakeActivity {
  readonly tone: string;
  readonly summary: string;
  readonly createdAt: string;
}

function fakeThread(messages: FakeMessage[], activities: FakeActivity[]): OrchestrationThread {
  return { messages, activities } as unknown as OrchestrationThread;
}

function fakeSnapshotQuery(thread: OrchestrationThread | null): ProjectionSnapshotQueryShape {
  return {
    getProjectCatalog: unusedProjectionQueryMethod,
    getCommandReadModel: unusedProjectionQueryMethod,
    getSnapshot: unusedProjectionQueryMethod,
    listRunningWorkflowRuns: () => Effect.succeed([]),
    listArchivedThreadsLiveState: () => Effect.succeed([]),
    getShellSnapshot: unusedProjectionQueryMethod,
    getArchivedShellSnapshot: unusedProjectionQueryMethod,
    getSnapshotSequence: unusedProjectionQueryMethod,
    getCounts: unusedProjectionQueryMethod,
    getActiveProjectByWorkspaceRoot: unusedProjectionQueryMethod,
    isProjectPhoneAlertsMuted: () => Effect.succeed(false),
    listProjectShells: () => Effect.die("unused"),
    getProjectShellById: unusedProjectionQueryMethod,
    getThreadCheckpointContext: unusedProjectionQueryMethod,
    getFullThreadDiffContext: unusedProjectionQueryMethod,
    listThreadDiffStatBaselines: unusedProjectionQueryMethod,
    listThreadTurnOverlapsSince: unusedProjectionQueryMethod,
    listThreadIdsWithOpenAgentRequests: unusedProjectionQueryMethod,
    listClaimedSettingsChanges: unusedProjectionQueryMethod,
    listSecretRequests: unusedProjectionQueryMethod,
    listThreadShells: () => Effect.succeed([]),
    getThreadShellById: unusedProjectionQueryMethod,
    getTurnActivities: () => Effect.succeed([]),
    getThreadMessage: () => Effect.succeed(Option.none()),
    hasAssistantMessageForTurn: () => Effect.succeed(false),
    getThreadIngestionContext: () => Effect.succeed(Option.none()),
    listThreadsWithMove: () => Effect.succeed([]),
    isThreadWorkspacePathInUse: () => Effect.succeed(false),
    getThreadDetailById: () =>
      Effect.succeed(thread === null ? Option.none() : Option.some(thread)),
  };
}

function failingSnapshotQuery(): ProjectionSnapshotQueryShape {
  return {
    getProjectCatalog: unusedProjectionQueryMethod,
    getCommandReadModel: unusedProjectionQueryMethod,
    getSnapshot: unusedProjectionQueryMethod,
    listRunningWorkflowRuns: () => Effect.succeed([]),
    listArchivedThreadsLiveState: () => Effect.succeed([]),
    getShellSnapshot: unusedProjectionQueryMethod,
    getArchivedShellSnapshot: unusedProjectionQueryMethod,
    getSnapshotSequence: unusedProjectionQueryMethod,
    getCounts: unusedProjectionQueryMethod,
    getActiveProjectByWorkspaceRoot: unusedProjectionQueryMethod,
    isProjectPhoneAlertsMuted: () => Effect.succeed(false),
    listProjectShells: () => Effect.die("unused"),
    getProjectShellById: unusedProjectionQueryMethod,
    getThreadCheckpointContext: unusedProjectionQueryMethod,
    getFullThreadDiffContext: unusedProjectionQueryMethod,
    listThreadDiffStatBaselines: unusedProjectionQueryMethod,
    listThreadTurnOverlapsSince: unusedProjectionQueryMethod,
    listThreadIdsWithOpenAgentRequests: unusedProjectionQueryMethod,
    listClaimedSettingsChanges: unusedProjectionQueryMethod,
    listSecretRequests: unusedProjectionQueryMethod,
    listThreadShells: () => Effect.succeed([]),
    getThreadShellById: unusedProjectionQueryMethod,
    getTurnActivities: () => Effect.succeed([]),
    getThreadMessage: () => Effect.succeed(Option.none()),
    hasAssistantMessageForTurn: () => Effect.succeed(false),
    getThreadIngestionContext: () => Effect.succeed(Option.none()),
    listThreadsWithMove: () => Effect.succeed([]),
    isThreadWorkspacePathInUse: () => Effect.succeed(false),
    getThreadDetailById: () =>
      Effect.fail(
        new PersistenceSqlError({
          operation: "test.getThreadDetailById",
          detail: "read model unavailable",
        }),
      ),
  };
}

function build(input: {
  readonly thread: OrchestrationThread | null;
  readonly cwd?: string;
  readonly summarize?: ThreadHandoffSummarize;
  readonly attachmentsDir?: string;
  readonly maxAttachments?: number;
  readonly budget?: { maxChars: number; recencyWindow: number };
  readonly excludeMessageId?: string;
  readonly alsoExcludeMessageIds?: ReadonlyArray<string>;
  readonly snapshotQuery?: ProjectionSnapshotQueryShape;
}) {
  const builder = makeThreadContextSeedBuilder({
    snapshotQuery: input.snapshotQuery ?? fakeSnapshotQuery(input.thread),
    ...(input.summarize ? { summarize: input.summarize } : {}),
    ...(input.attachmentsDir !== undefined ? { attachmentsDir: input.attachmentsDir } : {}),
  });
  return Effect.runPromise(
    builder.build({
      threadId: THREAD_ID,
      fromProvider: CODEX,
      toProvider: CLAUDE,
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.budget ? { budget: input.budget } : {}),
      ...(input.maxAttachments !== undefined ? { maxAttachments: input.maxAttachments } : {}),
      ...(input.excludeMessageId ? { excludeMessageId: input.excludeMessageId } : {}),
      ...(input.alsoExcludeMessageIds
        ? { alsoExcludeMessageIds: input.alsoExcludeMessageIds }
        : {}),
    }),
  );
}

describe("hasRecap", () => {
  const createdAt = "2026-01-01T00:00:00Z";
  const message = { id: "earlier", role: "user" as const, text: "Hi", createdAt };
  const current = { ...message, id: "current" };
  const picture = { id: "picture", type: "image", name: "image.png" };
  const step = { id: "step", kind: "tool.completed", tone: "tool", summary: "Edited", createdAt };
  const plan = {
    id: "plan",
    turnId: null,
    planMarkdown: "# Plan",
    implementedAt: null,
    dismissedAt: null,
    createdAt,
    updatedAt: createdAt,
  };
  const chat = (parts: object) =>
    ({
      messages: [current],
      activities: [],
      proposedPlans: [],
      latestTurn: null,
      ...parts,
    }) as unknown as OrchestrationThread;

  // Each row: a chat about to send the message "current".
  it.each([
    { holds: "nothing else", parts: {}, expected: false },
    { holds: "an earlier message", parts: { messages: [message, current] }, expected: true },
    {
      holds: "a picture without words",
      parts: { messages: [{ ...message, text: "", attachments: [picture] }, current] },
      expected: true,
    },
    {
      holds: "a message left empty",
      parts: { messages: [{ ...message, text: "", attachments: [] }, current] },
      expected: false,
    },
    {
      holds: "a message still waiting",
      parts: { messages: [message, current], queuedFollowUps: [{ messageId: "earlier" }] },
      expected: false,
    },
    { holds: "a finished step", parts: { activities: [step] }, expected: true },
    {
      holds: "a step's passing output",
      parts: { activities: [{ ...step, kind: "tool.progress" }] },
      expected: false,
    },
    {
      holds: "a notice of the app",
      parts: { activities: [{ ...step, kind: "setup-script.finished", tone: "info" }] },
      expected: false,
    },
    {
      holds: "a step the recap leaves out",
      parts: { activities: [{ ...step, summary: "Run manage_task" }] },
      expected: false,
    },
    { holds: "a plan awaiting a decision", parts: { proposedPlans: [plan] }, expected: true },
    {
      holds: "a plan already dismissed",
      parts: { proposedPlans: [{ ...plan, dismissedAt: createdAt }] },
      expected: false,
    },
  ])("is $expected for a chat with $holds", ({ parts, expected }) => {
    expect(hasRecap(chat(parts), "current")).toBe(expected);
  });
});

describe("ThreadContextSeedBuilder", () => {
  it("keeps turn IDs only for the receiving agent's replies", async () => {
    const turnId = TurnId.make("own");
    const seed = await build({
      thread: fakeThread(
        [
          { role: "user", text: "change the popup", createdAt: "2026-01-01T00:00:00Z", turnId },
          { role: "assistant", text: "done", createdAt: "2026-01-01T00:00:01Z", turnId },
          {
            role: "assistant",
            text: "reviewed",
            createdAt: "2026-01-01T00:00:02Z",
            turnId: TurnId.make("other"),
            participantId: ThreadParticipantId.make(crypto.randomUUID()),
          },
        ],
        [],
      ),
    });
    expect(Option.getOrThrow(seed).entries.map((entry) => entry.turnId)).toEqual([
      undefined,
      turnId,
      undefined,
    ]);
  });

  it("interleaves messages and tool activities oldest-first", async () => {
    const thread = fakeThread(
      [
        { role: "user", text: "add login", createdAt: "2026-01-01T00:00:00Z" },
        { role: "assistant", text: "done", createdAt: "2026-01-01T00:00:03Z" },
      ],
      [{ tone: "tool", summary: "Edited Login.tsx", createdAt: "2026-01-01T00:00:02Z" }],
    );
    const seed = await build({ thread, cwd: "/tmp/ws" });
    expect(Option.isSome(seed)).toBe(true);
    const value = Option.getOrThrow(seed);
    expect(value.fromProvider).toBe("codex");
    expect(value.entries.map((entry) => entry.text)).toEqual([
      "add login",
      "Edited Login.tsx",
      "done",
    ]);
    expect(value.entries[1]?.kind).toBe("tool");
    expect(value.workspacePointer).toContain("/tmp/ws");
    expect(value.olderSummary).toBeUndefined();
  });

  it("skips non-tool activities and empty text", async () => {
    const thread = fakeThread(
      [
        { role: "assistant", text: "  ", createdAt: "2026-01-01T00:00:01Z" },
        { role: "user", text: "real message", createdAt: "2026-01-01T00:00:00Z" },
      ],
      [
        { tone: "thinking", summary: "pondering", createdAt: "2026-01-01T00:00:02Z" },
        { tone: "error", summary: "tests failed", createdAt: "2026-01-01T00:00:03Z" },
      ],
    );
    const seed = await build({ thread });
    const value = Option.getOrThrow(seed);
    expect(value.entries).toHaveLength(1);
    expect(value.entries[0]?.text).toBe("real message");
  });

  it("returns None when there is no transcript and no workspace pointer", async () => {
    const seed = await build({ thread: fakeThread([], []) });
    expect(Option.isNone(seed)).toBe(true);
  });

  it("excludes the current user message from a handoff seed", async () => {
    const thread = fakeThread(
      [
        {
          id: "old-message",
          role: "user",
          text: "previous context",
          createdAt: "2026-01-01T00:00:00Z",
        },
        {
          id: "current-message",
          role: "user",
          text: "switch providers now",
          createdAt: "2026-01-01T00:00:01Z",
        },
        // Added while that turn ran: a retry sends both.
        {
          id: "sent-along",
          role: "user",
          text: "and keep the tests",
          createdAt: "2026-01-01T00:00:02Z",
        },
      ],
      [],
    );
    const seed = await build({
      thread,
      excludeMessageId: "current-message",
      alsoExcludeMessageIds: ["sent-along"],
    });
    const value = Option.getOrThrow(seed);
    expect(value.entries.map((entry) => entry.text)).toEqual(["previous context"]);
  });

  it("holds only messages an agent was given: never a queued or not-sent message", async () => {
    const thread = {
      ...fakeThread(
        [
          { id: "ran", role: "user", text: "passed on, ran", createdAt: "2026-01-01T00:00:00Z" },
          // A room hand-off that ran, later cancelled with its agent: it was given.
          {
            id: "hand-off",
            role: "user",
            text: "hand-off that ran",
            requestOutcome: "cancelled",
            createdAt: "2026-01-01T00:00:01Z",
          } as FakeMessage,
          { id: "queued", role: "user", text: "still waiting", createdAt: "2026-01-01T00:00:02Z" },
          {
            id: "refused",
            role: "user",
            text: "refused at its ceiling",
            notSent: true,
            createdAt: "2026-01-01T00:00:03Z",
          } as FakeMessage,
          // An outside agent's message whose turn never ran.
          {
            id: "outside-refused",
            role: "user",
            text: "outside, never ran",
            fromOutside: { connectionId: "connection-1", name: "Claude Code" },
            notSent: true,
            createdAt: "2026-01-01T00:00:03.5Z",
          } as FakeMessage,
          { id: "current", role: "user", text: "switch now", createdAt: "2026-01-01T00:00:04Z" },
        ],
        [],
      ),
      queuedFollowUps: [{ messageId: "queued" }],
    } as unknown as OrchestrationThread;
    const seed = await build({ thread, excludeMessageId: "current" });
    expect(Option.getOrThrow(seed).entries.map((entry) => entry.text)).toEqual([
      "passed on, ran",
      "hand-off that ran",
    ]);
  });

  it("returns a workspace-only seed when the thread detail read fails", async () => {
    const seed = await build({
      thread: null,
      cwd: "/tmp/ws",
      snapshotQuery: failingSnapshotQuery(),
    });
    expect(Option.isSome(seed)).toBe(true);
    const value = Option.getOrThrow(seed);
    expect(value.entries).toEqual([]);
    expect(value.workspacePointer).toContain("/tmp/ws");
  });

  it("falls back to a truncation marker for over-budget history without a summarizer", async () => {
    const messages: FakeMessage[] = Array.from({ length: 8 }, (_, i) => ({
      role: "user" as const,
      text: `message number ${i} ${"x".repeat(60)}`,
      createdAt: `2026-01-01T00:00:0${i}Z`,
    }));
    const seed = await build({
      thread: fakeThread(messages, []),
      budget: { maxChars: 120, recencyWindow: 2 },
    });
    const value = Option.getOrThrow(seed);
    expect(value.olderSummary).toMatch(/earlier messages? omitted/);
    // recency floor keeps the most recent entries verbatim
    expect(value.entries.at(-1)?.text).toContain("message number 7");
  });

  it("uses the injected summarizer for the older prefix", async () => {
    const messages: FakeMessage[] = Array.from({ length: 8 }, (_, i) => ({
      role: "user" as const,
      text: `message number ${i} ${"x".repeat(60)}`,
      createdAt: `2026-01-01T00:00:0${i}Z`,
    }));
    const summarize: ThreadHandoffSummarize = () => Effect.succeed("COMPACTED PREFIX");
    const seed = await build({
      thread: fakeThread(messages, []),
      budget: { maxChars: 120, recencyWindow: 2 },
      summarize,
    });
    expect(Option.getOrThrow(seed).olderSummary).toBe("COMPACTED PREFIX");
  });

  it("falls back to a truncation marker when the summarizer fails", async () => {
    const messages: FakeMessage[] = Array.from({ length: 8 }, (_, i) => ({
      role: "user" as const,
      text: `message number ${i} ${"x".repeat(60)}`,
      createdAt: `2026-01-01T00:00:0${i}Z`,
    }));
    const summarize: ThreadHandoffSummarize = () =>
      Effect.fail(
        new TextGenerationError({ operation: "handoffSummary", detail: "model timeout" }),
      );
    const seed = await build({
      thread: fakeThread(messages, []),
      budget: { maxChars: 120, recencyWindow: 2 },
      summarize,
    });
    expect(Option.getOrThrow(seed).olderSummary).toMatch(/earlier messages? omitted/);
  });

  it("carries available attachments, deduplicates tool work with paths and outputs, and captures moved origin", async () => {
    const dir = await NodeFs.mkdtemp(path.join(os.tmpdir(), "seed-attachments-"));
    try {
      const existingImg: ChatAttachment = {
        type: "image",
        id: "thread-1-00000000-0000-4000-8000-000000000001",
        name: "image.png",
        mimeType: "image/png",
        sizeBytes: 128,
      };
      const missingImg: ChatAttachment = {
        type: "image",
        id: "thread-1-00000000-0000-4000-8000-000000000002",
        name: "missing.png",
        mimeType: "image/png",
        sizeBytes: 128,
      };
      await NodeFs.writeFile(path.join(dir, `${existingImg.id}.png`), Buffer.from("png-bytes"));

      const thread = {
        movedFrom: {
          environmentId: "env-win",
          label: "DESKTOP-PSHNIVI",
          threadId: "win-thread-1",
          movedAt: "2026-12-02T22:00:12.000Z",
        },
        messages: [
          {
            id: "msg-1",
            role: "user",
            text: "put into terminal seems broken",
            attachments: [existingImg, missingImg],
            imported: true,
            sentFrom: { kind: "computer", os: "Windows", place: "here" },
            createdAt: "2026-12-02T21:46:46.000Z",
          },
        ],
        activities: [
          {
            id: "a-1",
            tone: "tool",
            kind: "tool.updated",
            summary: "Read file",
            payload: {
              itemType: "dynamic_tool_call",
              toolCallId: "call-read-1",
              status: "inProgress",
              detail:
                "/C:/Users/Will-Work/.threadlines/worktrees/threadlines/df812b1b83aeb00b/apps/server/src/terminal/Layers/Manager.ts",
            },
            createdAt: "2026-12-02T21:47:01.000Z",
          },
          {
            id: "a-2",
            tone: "tool",
            kind: "tool.completed",
            summary: "Read file",
            payload: {
              itemType: "dynamic_tool_call",
              toolCallId: "call-read-1",
              status: "completed",
              detail:
                "/C:/Users/Will-Work/.threadlines/worktrees/threadlines/df812b1b83aeb00b/apps/server/src/terminal/Layers/Manager.ts",
            },
            createdAt: "2026-12-02T21:47:02.000Z",
          },
          {
            id: "a-3",
            tone: "tool",
            kind: "tool.completed",
            summary: "Read file",
            payload: {
              itemType: "dynamic_tool_call",
              toolCallId: "call-read-2",
              status: "completed",
              detail:
                "/C:/Users/Will-Work/.threadlines/worktrees/threadlines/df812b1b83aeb00b/apps/server/src/terminal/Layers/Manager.ts",
            },
            createdAt: "2026-12-02T21:47:03.000Z",
          },
          {
            id: "a-4",
            tone: "tool",
            kind: "tool.completed",
            summary: "Changed files",
            payload: {
              itemType: "file_change",
              toolCallId: "call-edit-1",
              status: "completed",
              detail:
                "/C:/Users/Will-Work/.threadlines/userdata/providers/antigravity/abc/antigravity-acp/brain/38b216cf/scratch/test-ps-bisect.mjs",
            },
            createdAt: "2026-12-02T21:59:09.000Z",
          },
          {
            id: "a-5",
            tone: "tool",
            kind: "tool.output.updated",
            summary: "Command output",
            payload: {
              itemType: "command_execution",
              toolCallId: "call-cmd-1",
              status: "inProgress",
              detail: "streaming chunk",
            },
            createdAt: "2026-12-02T21:59:11.000Z",
          },
          {
            id: "a-6",
            tone: "tool",
            kind: "tool.completed",
            summary: "Ran command",
            payload: {
              itemType: "command_execution",
              toolCallId: "call-cmd-1",
              status: "completed",
              detail: "node test-ps-bisect.mjs",
              data: {
                command: "node test-ps-bisect.mjs",
                rawOutput: { exit_code: 0 },
                content: [
                  {
                    type: "content",
                    content: {
                      type: "text",
                      text: "Created At: 2026-12-02T16:59:04-05:00\nCompleted At: 2026-12-02T16:59:17-05:00\nCommand exited with code 0.\n\nCommand output:\nA: -Chord + $global:__tl_ins => OK",
                    },
                  },
                ],
              },
            },
            createdAt: "2026-12-02T21:59:17.000Z",
          },
        ],
      } as unknown as OrchestrationThread;

      const seed = Option.getOrThrow(
        await build({ thread, attachmentsDir: dir, cwd: "/Users/will/worktree" }),
      );
      expect(seed.movedFrom).toEqual({ label: "DESKTOP-PSHNIVI", sourceOs: "Windows" });
      expect(seed.interruptedTurn).toBe(true);
      expect(seed.attachments).toEqual([existingImg]);
      expect(seed.omittedAttachmentCount).toBe(1);
      expect(seed.entries[0]?.text).toContain("[Attached: image.png, missing.png (unavailable)]");
      const toolTexts = seed.entries
        .filter((entry) => entry.kind === "tool")
        .map((entry) => entry.text);
      expect(toolTexts).toEqual([
        "Read file: apps/server/src/terminal/Layers/Manager.ts (x2)",
        "Edited scratch/test-ps-bisect.mjs (outside repo; not in moved checkout)",
        "Ran `node test-ps-bisect.mjs` -> A: -Chord + $global:__tl_ins => OK",
      ]);
    } finally {
      await NodeFs.rm(dir, { recursive: true, force: true });
    }
  });

  it("tells the next agent which steps were declined, however the last agent reported them", async () => {
    let second = 0;
    const activity = (kind: string, payload: object, summary = "Command") => ({
      tone: kind.startsWith("approval") ? "approval" : "tool",
      kind,
      summary,
      payload,
      createdAt: `2026-12-27T08:24:${String((second += 1)).padStart(2, "0")}.000Z`,
    });
    const command = (toolCallId: string, text: string, status: string, data: object = {}) =>
      activity("tool.completed", {
        itemType: "command_execution",
        toolCallId,
        status,
        detail: text,
        data: { command: text, ...data },
      });
    const asked = (requestId: string, toolCallId: string) =>
      activity("approval.requested", { requestId, toolCallId });
    const answered = (requestId: string, decision: string) =>
      activity("approval.resolved", { requestId, decision });
    const thread = fakeThread(
      [{ role: "user", text: "Clean up", createdAt: "2026-12-27T08:24:00.000Z" }],
      [
        // OpenCode and Codex mark the step itself.
        command("call-1", "rm README.md", "declined", { exitCode: -1, output: "rejected by user" }),
        // Claude and ACP agents only say it failed.
        asked("ask-2", "call-2"),
        answered("ask-2", "decline"),
        command("call-2", "rm notes.txt", "failed", { output: "User declined tool execution." }),
        asked("ask-3", "call-3"),
        answered("ask-3", "cancel"),
        activity(
          "tool.completed",
          {
            itemType: "file_change",
            toolCallId: "call-3",
            status: "failed",
            detail: "src/cart.js",
          },
          "File change",
        ),
        // Asked twice and allowed in the end, it ran.
        asked("ask-4a", "call-4"),
        answered("ask-4a", "decline"),
        asked("ask-4b", "call-4"),
        answered("ask-4b", "accept"),
        command("call-4", "npm test", "completed", { exitCode: 0 }),
        // Its result says it ran, whatever the last answer was.
        asked("ask-5", "call-5"),
        answered("ask-5", "decline"),
        command("call-5", "npm run lint", "completed", { exitCode: 0 }),
      ],
    );

    const seed = Option.getOrThrow(await build({ thread }));

    expect(seed.entries.filter(({ kind }) => kind === "tool").map(({ text }) => text)).toEqual([
      "Was not allowed to run `rm README.md` (declined)",
      "Was not allowed to run `rm notes.txt` (declined)",
      "Was not allowed to edit src/cart.js (declined)",
      "Ran `npm test`",
      "Ran `npm run lint`",
    ]);
  });

  it("includes waiting proposed plans and ignores post-reply checkpoint file changes for interruptedTurn", async () => {
    const thread = {
      messages: [
        { id: "m1", role: "user", text: "plan the fix", createdAt: "2026-01-01T00:00:00Z" },
        {
          id: "m2",
          role: "assistant",
          text: "Here is the plan.",
          createdAt: "2026-01-01T00:00:02Z",
        },
      ],
      activities: [
        {
          id: `${CHECKPOINT_FILES_ACTIVITY_ID_PREFIX}turn-1`,
          tone: "tool",
          kind: "tool.completed",
          summary: "Changed files",
          payload: {
            itemType: "file_change",
            data: { files: [{ path: "apps/server/src/foo.ts" }] },
          },
          createdAt: "2026-01-01T00:00:03Z",
        },
      ],
      proposedPlans: [
        {
          id: "plan-1",
          turnId: null,
          planMarkdown: "# Plan\n1. Update Manager.ts",
          implementedAt: null,
          implementationThreadId: null,
          dismissedAt: null,
          createdAt: "2026-01-01T00:00:02.500Z",
          updatedAt: "2026-01-01T00:00:02.500Z",
        },
      ],
      latestTurn: null,
    } as unknown as OrchestrationThread;

    const seed = Option.getOrThrow(await build({ thread }));
    expect(seed.interruptedTurn).toBeUndefined();
    expect(
      seed.entries.some((entry) => entry.text.includes("Proposed plan (awaiting decision)")),
    ).toBe(true);
    expect(seed.entries.some((entry) => entry.text === "Edited apps/server/src/foo.ts")).toBe(true);
  });

  it("keeps the newest attachments when over maxAttachments and marks older ones omitted", async () => {
    const makeImg = (index: number): ChatAttachment => ({
      type: "image",
      id: `thread-1-00000000-0000-4000-8000-00000000000${index}`,
      name: `img-${index}.png`,
      mimeType: "image/png",
      sizeBytes: 64,
    });
    const thread = fakeThread(
      [
        {
          id: "m1",
          role: "user",
          text: "first",
          attachments: [makeImg(1), makeImg(2)],
          createdAt: "2026-01-01T00:00:00Z",
        } as FakeMessage,
        {
          id: "m2",
          role: "user",
          text: "second",
          attachments: [makeImg(3)],
          createdAt: "2026-01-01T00:00:01Z",
        } as FakeMessage,
      ],
      [],
    );
    const seed = Option.getOrThrow(await build({ thread, maxAttachments: 2 }));
    expect(seed.attachments?.map((attachment) => attachment.name)).toEqual([
      "img-2.png",
      "img-3.png",
    ]);
    expect(seed.omittedAttachmentCount).toBe(1);
    expect(seed.entries[0]?.text).toContain("img-1.png (not re-attached), img-2.png");
  });

  it("reads Codex item exitCode and aggregatedOutput, keeps turn-1 screenshots past text budget, and never lets tools evict the user message", async () => {
    const turnOneImage: ChatAttachment = {
      type: "image",
      id: "thread-1-00000000-0000-4000-8000-000000000099",
      name: "turn1.png",
      mimeType: "image/png",
      sizeBytes: 64,
    };
    const longPrompt = `investigate ${"a".repeat(320)}`;
    const tools = Array.from({ length: 15 }, (_, index) => ({
      id: `t-${index}`,
      tone: "tool",
      kind: "tool.completed",
      summary: "Ran command",
      payload: {
        itemType: "command_execution",
        toolCallId: `cmd-${index}`,
        status: "failed",
        data: {
          item: {
            command: `pnpm test-${index}`,
            exitCode: 2,
            aggregatedOutput: `boom-${index}`,
          },
        },
      },
      createdAt: `2026-01-01T00:01:${String(index).padStart(2, "0")}Z`,
    }));

    // Case 1: Large user message followed by 15 failed Codex commands under a tight budget.
    const tightSeed = Option.getOrThrow(
      await build({
        thread: fakeThread(
          [
            {
              id: "u1",
              role: "user",
              text: longPrompt,
              attachments: [turnOneImage],
              createdAt: "2026-01-01T00:00:00Z",
            } as FakeMessage,
          ],
          tools,
        ),
        budget: { maxChars: 480, recencyWindow: 2 },
      }),
    );
    expect(
      tightSeed.entries.some(
        (entry) => entry.role === "user" && entry.text.includes("investigate"),
      ),
    ).toBe(true);
    const lastTool = tightSeed.entries.findLast((entry) => entry.kind === "tool");
    expect(lastTool?.text).toContain("pnpm test-14");
    expect(lastTool?.text).toContain("(exit 2)");
    expect(lastTool?.text).toContain("boom-14");

    // Case 2: Turn-1 screenshot still carries even when later messages push turn 1 into `older`.
    const longChatSeed = Option.getOrThrow(
      await build({
        thread: fakeThread(
          [
            {
              id: "m1",
              role: "user",
              text: `first ${"x".repeat(120)}`,
              attachments: [turnOneImage],
              createdAt: "2026-01-01T00:00:00Z",
            } as FakeMessage,
            {
              id: "m2",
              role: "assistant",
              text: `reply ${"y".repeat(120)}`,
              createdAt: "2026-01-01T00:00:01Z",
            },
            {
              id: "m3",
              role: "user",
              text: `latest ${"z".repeat(120)}`,
              createdAt: "2026-01-01T00:00:02Z",
            },
          ],
          [],
        ),
        budget: { maxChars: 180, recencyWindow: 1 },
      }),
    );
    expect(longChatSeed.olderSummary).toBeDefined();
    expect(longChatSeed.attachments).toEqual([turnOneImage]);
  });

  it("strips legacy attachment-only bootstrap text so the seed lists attachments cleanly", async () => {
    const dir = await NodeFs.mkdtemp(path.join(os.tmpdir(), "seed-legacy-att-"));
    try {
      const img: ChatAttachment = {
        type: "image",
        id: "thread-1-00000000-0000-4000-8000-000000000088",
        name: "legacy.png",
        mimeType: "image/png",
        sizeBytes: 64,
      };
      await NodeFs.writeFile(path.join(dir, `${img.id}.png`), Buffer.from("png"));
      const seed = Option.getOrThrow(
        await build({
          thread: fakeThread(
            [
              {
                id: "m1",
                role: "user",
                text: "[User attached one or more files without additional text. Respond using the conversation context and the attached file(s).]",
                attachments: [img],
                createdAt: "2026-01-01T00:00:00Z",
              } as FakeMessage,
            ],
            [],
          ),
          attachmentsDir: dir,
        }),
      );
      expect(seed.entries[0]?.text).toBe("[Attached: legacy.png]");
    } finally {
      await NodeFs.rm(dir, { recursive: true, force: true });
    }
  });
});
