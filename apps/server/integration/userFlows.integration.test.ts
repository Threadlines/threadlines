/**
 * The flows a user would miss most, each followed from what they do to what they
 * are left with: real orchestration, SQLite and git, with a scripted agent.
 * Refusing a command is the `command-declined` scenario in ./replay.
 */
// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_TERMINAL_ID,
  EventId,
  MessageId,
  type OrchestrationThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { describe } from "vite-plus/test";

import { deriveServerPaths } from "../src/config.ts";
import {
  makeOrchestrationIntegrationHarness,
  type OrchestrationIntegrationHarness,
} from "./OrchestrationEngineHarness.integration.ts";
import type { TestTurnResponse } from "./TestProviderAdapter.integration.ts";

const AT = "2026-12-01T09:00:00.000Z";
const PROJECT = ProjectId.make("project-flows");
const THREAD = ThreadId.make("thread-flows");
const MODEL = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" };

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** What the agent answers one message with, and what it does to files on the way. */
const agentReply = (
  text: string,
  mutateWorkspace?: TestTurnResponse["mutateWorkspace"],
): TestTurnResponse => {
  const event = (type: string, rest: object) => ({
    type,
    eventId: EventId.make(`${type}:${text}`),
    provider: ProviderDriverKind.make("codex"),
    createdAt: AT,
    threadId: THREAD,
    turnId: "turn",
    ...rest,
  });
  return {
    events: [
      event("turn.started", {}),
      event("message.delta", { itemId: `reply:${text}`, delta: text }),
      event("turn.completed", { status: "completed" }),
    ],
    ...(mutateWorkspace !== undefined ? { mutateWorkspace } : {}),
  };
};

const createProject = (harness: OrchestrationIntegrationHarness) =>
  harness.engine.dispatch({
    type: "project.create",
    commandId: CommandId.make("create-project"),
    projectId: PROJECT,
    title: "Flows",
    workspaceRoot: harness.workspaceDir,
    defaultModelSelection: MODEL,
    createdAt: AT,
  });

const createThread = (harness: OrchestrationIntegrationHarness, threadId: ThreadId) =>
  harness.engine.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId: PROJECT,
    title: "A thread",
    modelSelection: MODEL,
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    runtimeMode: "full-access",
    branch: null,
    worktreePath: null,
    createdAt: AT,
  });

const userMessage = (threadId: ThreadId, text: string) => ({
  type: "thread.turn.start" as const,
  commandId: CommandId.make(`send:${threadId}:${text}`),
  threadId,
  message: {
    messageId: MessageId.make(`message:${threadId}:${text}`),
    role: "user" as const,
    text,
    attachments: [],
  },
  interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
  runtimeMode: "full-access" as const,
  createdAt: AT,
});

const conversation = (thread: OrchestrationThread) =>
  thread.messages.map((message) => `${message.role}: ${message.text}`);

/** Waits until the agent's answer is in the thread and its turn is over. */
const waitForAnswer = (
  harness: OrchestrationIntegrationHarness,
  threadId: ThreadId,
  answer: string,
) =>
  harness.waitForThread(
    threadId,
    (thread) =>
      thread.messages.some(
        (message) =>
          message.text === answer &&
          !message.streaming &&
          message.turnId === thread.latestTurn?.turnId,
      ) &&
      thread.latestTurn?.state === "completed" &&
      thread.session?.status === "ready",
    10_000,
  );

/** Sends a message to an agent not running yet, and waits for its answer. */
const ask = (
  harness: OrchestrationIntegrationHarness,
  threadId: ThreadId,
  question: string,
  answer: string,
) =>
  Effect.gen(function* () {
    yield* harness.adapterHarness!.queueTurnResponseForNextSession(agentReply(answer));
    yield* harness.engine.dispatch(userMessage(threadId, question));
    return yield* waitForAnswer(harness, threadId, answer);
  });

const eventually = (what: string, check: () => boolean) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 500; attempt += 1) {
      if (check()) return;
      yield* Effect.sleep(20);
    }
    return yield* Effect.die(new Error(`Still waiting until ${what}.`));
  });

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** The terminal flow runs `/bin/sh`. */
const itLiveSkipOnWindows = process.platform === "win32" ? it.live.skip : it.live;

let appsOpened = 0;

/**
 * Opens the app for one test, and closes it however the test ends. Each app names
 * its turns its own way: the server remembers in memory which turns still owe a
 * snapshot, and one closed before its turn's was taken leaves that behind.
 */
const openApp = (options?: Parameters<typeof makeOrchestrationIntegrationHarness>[0]) =>
  Effect.acquireRelease(
    makeOrchestrationIntegrationHarness({ turnIdPrefix: `app-${++appsOpened}-turn`, ...options }),
    (harness) => harness.dispose,
  );

describe("user flows", () => {
  it.live("a thread in a new worktree leaves the project folder as the user left it", () =>
    Effect.gen(function* () {
      const app = yield* openApp({ realGit: true });
      yield* createProject(app);
      const inProject = (file: string) => path.join(app.workspaceDir, file);
      fs.writeFileSync(inProject("README.md"), "v1\nan edit the user has not committed\n");
      fs.writeFileSync(inProject("notes.txt"), "a file git does not know yet\n");
      const projectState = () => ({
        branch: git(app.workspaceDir, "branch", "--show-current"),
        commit: git(app.workspaceDir, "rev-parse", "HEAD"),
        status: git(app.workspaceDir, "status", "--porcelain"),
        readme: fs.readFileSync(inProject("README.md"), "utf8"),
        notes: fs.readFileSync(inProject("notes.txt"), "utf8"),
      });
      const before = projectState();

      yield* app.adapterHarness!.queueTurnResponseForNextSession(
        agentReply("Edited.", ({ cwd }) =>
          Effect.sync(() => {
            fs.writeFileSync(path.join(cwd, "README.md"), "v2 from the agent\n");
            fs.writeFileSync(path.join(cwd, "agent.txt"), "a file the agent made\n");
          }),
        ),
      );
      yield* app.bootstrap!.runTurnStart({
        ...userMessage(THREAD, "Edit the readme"),
        bootstrap: {
          createThread: {
            projectId: PROJECT,
            title: "Edit the readme",
            modelSelection: MODEL,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt: AT,
          },
          prepareWorktree: { projectCwd: app.workspaceDir, baseBranch: "main" },
        },
      });
      const thread = yield* waitForAnswer(app, THREAD, "Edited.");

      assert.deepEqual(projectState(), before);
      assert.isFalse(
        fs.existsSync(inProject("agent.txt")),
        "the agent's file is not in the project",
      );

      const worktree = thread.worktreePath;
      if (worktree === null) return assert.fail("the thread has no worktree of its own");
      assert.equal(
        fs.readFileSync(path.join(worktree, "README.md"), "utf8"),
        "v2 from the agent\n",
      );
      assert.isTrue(fs.existsSync(path.join(worktree, "agent.txt")));
      assert.equal(git(worktree, "rev-parse", "HEAD"), before.commit);
      const branch = git(worktree, "branch", "--show-current");
      assert.notEqual(branch, before.branch);
      assert.include(git(app.workspaceDir, "worktree", "list"), `[${branch}]`);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("undoing renames brings the old names back and loses nothing changed since", () =>
    Effect.gen(function* () {
      const app = yield* openApp({ realGit: true });
      yield* createProject(app);
      yield* createThread(app, THREAD);
      const inProject = (file: string) => path.join(app.workspaceDir, file);
      const files = () =>
        Object.fromEntries(
          fs
            .readdirSync(app.workspaceDir)
            .filter((file) => file !== ".git")
            .map((file) => [file, fs.readFileSync(inProject(file), "utf8")]),
        );
      fs.writeFileSync(inProject("README.md"), "one\ntwo\nthree\n");
      fs.writeFileSync(inProject("Notes.txt"), "not in git yet\n");
      fs.writeFileSync(inProject("todo.txt"), "water the beans\n");
      fs.writeFileSync(inProject("plan.txt"), "sow the kale\n");
      const before = files();

      yield* app.adapterHarness!.queueTurnResponseForNextSession(
        agentReply("Renamed.", ({ cwd }) =>
          Effect.sync(() => {
            fs.renameSync(path.join(cwd, "README.md"), path.join(cwd, "GUIDE.md"));
            fs.appendFileSync(path.join(cwd, "GUIDE.md"), "four\n");
            // One and the same file to macOS and Windows.
            fs.renameSync(path.join(cwd, "Notes.txt"), path.join(cwd, "notes.txt"));
            fs.renameSync(path.join(cwd, "todo.txt"), path.join(cwd, "done.txt"));
            fs.renameSync(path.join(cwd, "plan.txt"), path.join(cwd, "plan-2.txt"));
          }),
        ),
      );
      yield* app.engine.dispatch(userMessage(THREAD, "Rename the files"));
      const waitForTurns = (count: number) =>
        app.waitForThread(
          THREAD,
          (thread) => thread.checkpoints.length === count && thread.session?.status === "ready",
          10_000,
        );
      yield* waitForTurns(1);
      fs.appendFileSync(inProject("plan-2.txt"), "a line from the user\n");
      yield* app.adapterHarness!.queueTurnResponse(
        THREAD,
        agentReply("Renamed again.", ({ cwd }) =>
          Effect.sync(() => {
            fs.renameSync(path.join(cwd, "done.txt"), path.join(cwd, "archive.txt"));
            fs.renameSync(path.join(cwd, "plan-2.txt"), path.join(cwd, "plan-3.txt"));
          }),
        ),
      );
      yield* app.engine.dispatch(userMessage(THREAD, "Archive it"));
      yield* waitForTurns(2);
      assert.deepEqual(Object.keys(files()).toSorted(), [
        "GUIDE.md",
        "archive.txt",
        "notes.txt",
        "plan-3.txt",
      ]);
      // The user has since given another file one of the old names.
      fs.writeFileSync(inProject("todo.txt"), "pick the tomatoes\n");

      yield* app.engine.dispatch({
        type: "thread.checkpoint.revert",
        commandId: CommandId.make("undo"),
        threadId: THREAD,
        turnCount: 0,
        createdAt: AT,
      });
      yield* app.waitForThread(THREAD, (thread) => thread.checkpoints.length === 0, 10_000);
      assert.deepEqual(files(), {
        ...before,
        "todo.txt": "pick the tomatoes\n",
        "archive.txt": "water the beans\n",
        "plan-3.txt": "sow the kale\na line from the user\n",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("quitting mid-turn keeps the agent's edits apart from the user's since", () =>
    Effect.gen(function* () {
      const app = yield* openApp();
      const inProject = (file: string) => path.join(app.workspaceDir, file);
      const write = (file: string, text: string) =>
        Effect.sync(() => fs.writeFileSync(inProject(file), text));
      const files = () =>
        Object.fromEntries(
          ["README.md", "agent.txt", "agent-2.txt", "user.txt"].map((file) => [
            file,
            fs.existsSync(inProject(file)) ? fs.readFileSync(inProject(file), "utf8") : null,
          ]),
        );
      yield* createProject(app);
      yield* createThread(app, THREAD);
      yield* app.adapterHarness!.queueTurnResponseForNextSession(
        agentReply("Half done.", () =>
          Effect.all([write("README.md", "agent\n"), write("agent.txt", "agent\n")]).pipe(
            Effect.andThen(Effect.never),
          ),
        ),
      );
      yield* app.engine.dispatch(userMessage(THREAD, "Edit the readme"));
      yield* app.waitForThread(THREAD, (thread) => thread.session?.activeTurnId != null);
      yield* eventually("the agent has edited its files", () => files()["agent.txt"] !== null);
      yield* app.dispose;
      yield* write("README.md", "user\n");
      yield* write("user.txt", "user\n");

      const reopened = yield* openApp({
        rootDir: app.rootDir,
        serverSettings: { continueAfterRestart: false },
      });
      yield* reopened.adapterHarness!.queueTurnResponseForNextSession(
        agentReply("Done.", () =>
          Effect.all([write("README.md", "user\nagent\n"), write("agent-2.txt", "agent\n")]),
        ),
      );
      yield* reopened.engine.dispatch(userMessage(THREAD, "Go on"));
      const thread = yield* reopened.waitForThread(
        THREAD,
        (entry) => entry.latestTurn?.state === "completed" && entry.checkpoints.length === 2,
      );
      assert.deepEqual(
        thread.checkpoints.map((turn) => turn.files.map((file) => file.path)),
        [["agent.txt"], ["agent-2.txt", "README.md"]],
      );

      // The scripted agent doesn't know its turn from before, so it can't forget it.
      yield* reopened.engine.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make("stop-before-undo"),
        threadId: THREAD,
        createdAt: AT,
      });
      yield* reopened.waitForThread(THREAD, (entry) => entry.session?.status === "stopped");
      yield* reopened.engine.dispatch({
        type: "thread.checkpoint.revert",
        commandId: CommandId.make("undo-both"),
        threadId: THREAD,
        turnCount: 0,
        createdAt: AT,
      });
      yield* reopened.waitForThread(THREAD, (entry) => entry.checkpoints.length === 0);
      assert.deepEqual(files(), {
        "README.md": "user\n",
        "agent.txt": null,
        "agent-2.txt": null,
        "user.txt": "user\n",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("quitting and reopening the app keeps the conversation and the agent's session", () =>
    Effect.gen(function* () {
      const app = yield* openApp();
      yield* createProject(app);
      yield* createThread(app, THREAD);
      yield* ask(app, THREAD, "What is the plan?", "Three steps.");
      const [session] = yield* app.adapterHarness!.adapter.listSessions();
      assert.isDefined(session?.resumeCursor);
      yield* app.dispose;

      const reopened = yield* openApp({ rootDir: app.rootDir });
      const saved = yield* reopened.waitForThread(THREAD, () => true, 1_000);
      assert.deepEqual(conversation(saved), ["user: What is the plan?", "assistant: Three steps."]);

      const continued = yield* ask(reopened, THREAD, "Start with step one.", "Step one is done.");
      assert.deepEqual(conversation(continued), [
        "user: What is the plan?",
        "assistant: Three steps.",
        "user: Start with step one.",
        "assistant: Step one is done.",
      ]);
      assert.deepEqual(
        reopened.adapterHarness!.getStartInputs().map((input) => input.resumeCursor),
        [session?.resumeCursor],
        "the agent picks up the session it had, not a new one",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("updating the app keeps the threads an old version saved", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const rootDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "old-app-" });
      const { dbPath } = yield* deriveServerPaths(rootDir, undefined);
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      const oldDatabase = new DatabaseSync(dbPath);
      oldDatabase.exec(
        fs
          .readFileSync(path.join(import.meta.dirname, "fixtures/v0.1.0-database.sql"), "utf8")
          .replaceAll("{{ROOT}}", rootDir),
      );
      oldDatabase.close();

      const app = yield* openApp({ rootDir });
      const { projects, threads } = yield* app.snapshotQuery.getSnapshot();
      assert.deepEqual(
        projects.map((project) => project.title),
        ["Garden planner"],
      );
      assert.deepEqual(
        threads
          .map((thread) => ({
            title: thread.title,
            archived: thread.archivedAt !== null,
            conversation: conversation(thread),
          }))
          .toSorted((left, right) => right.title.localeCompare(left.title)),
        [
          {
            title: "Plan the spring beds",
            archived: false,
            conversation: [
              "user: Which beds get the most sun?",
              "assistant: The two beds along the south wall.",
              "user: Put tomatoes there.",
              "assistant: Done. Tomatoes go along the south wall.",
            ],
          },
          {
            title: "Old seed list",
            archived: true,
            conversation: ["user: List last year's seeds.", "assistant: Beans, kale and squash."],
          },
        ],
      );

      const beds = ThreadId.make("thread-beds");
      const continued = yield* ask(app, beds, "And the basil?", "Next to the tomatoes.");
      assert.equal(continued.messages.length, 6);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  itLiveSkipOnWindows(
    "deleting a thread stops its agent, closes its terminal and erases what it printed",
    () =>
      Effect.gen(function* () {
        const app = yield* openApp({ realTerminals: true });
        const { terminalLogsDir } = yield* deriveServerPaths(app.rootDir, undefined);
        const terminals = app.terminals!;
        const other = ThreadId.make("thread-other");
        yield* createProject(app);

        /** An agent at rest, and a shell that has printed `<name>-42`. */
        const startWork = (threadId: ThreadId, name: string) =>
          Effect.gen(function* () {
            yield* createThread(app, threadId);
            yield* ask(app, threadId, "Hello", `Hello from ${name}.`);
            const terminal = { threadId, terminalId: DEFAULT_TERMINAL_ID };
            yield* terminals.open({ ...terminal, cwd: app.workspaceDir, cols: 80, rows: 24 });
            yield* terminals.write({ ...terminal, data: `echo ${name}-$((40 + 2))\n` });
            yield* eventually(`${name}'s output is saved`, () =>
              savedOutput().includes(`${name}-42`),
            );
            const shell = (yield* terminals.listShells).find(
              (entry) => entry.threadId === threadId,
            );
            return shell!.pid;
          });
        const savedOutput = () =>
          fs
            .readdirSync(terminalLogsDir)
            .map((file) => {
              try {
                return fs.readFileSync(path.join(terminalLogsDir, file), "utf8");
              } catch {
                return ""; // Erased since the folder was listed.
              }
            })
            .join("\n");
        const deletedShell = yield* startWork(THREAD, "deleted");
        const otherShell = yield* startWork(other, "other");
        assert.isTrue(isRunning(deletedShell) && isRunning(otherShell));

        yield* app.engine.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("delete-thread"),
          threadId: THREAD,
        });

        yield* eventually(
          "the deleted thread's agent stops",
          () => !app.adapterHarness!.listActiveSessionIds().includes(THREAD),
        );
        yield* eventually("its shell ends", () => !isRunning(deletedShell));
        yield* eventually("its output is erased", () => !savedOutput().includes("deleted-42"));
        const { threads } = yield* app.snapshotQuery.getShellSnapshot();
        assert.deepEqual(
          threads.map((thread) => thread.id),
          [other],
          "it is gone from the thread list",
        );

        assert.deepEqual(app.adapterHarness!.listActiveSessionIds(), [other]);
        assert.isTrue(isRunning(otherShell), "the other thread's shell still runs");
        assert.include(savedOutput(), "other-42");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
