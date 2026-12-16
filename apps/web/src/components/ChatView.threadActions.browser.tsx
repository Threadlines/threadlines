/** End-to-end browser coverage for user-confirmed thread actions above the composer. */
import "@fontsource-variable/schibsted-grotesk/index.css";
import "@fontsource-variable/cascadia-mono/index.css";
import { scopeThreadRef } from "@threadlines/client-runtime";
import {
  EventId,
  MessageId,
  ORCHESTRATION_WS_METHODS,
  OrchestrationDispatchCommandError,
  type OrchestrationReadModel,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@threadlines/contracts/settings";
import { THREAD_ACTION_REQUESTED } from "@threadlines/shared/threadActionRequest";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";

import { APP_VERSION } from "../branding";
import { CLIENT_SETTINGS_STORAGE_KEY } from "../clientPersistenceStorage";
import { useComposerDraftStore } from "../composerDraftStore";
import { __setEnvironmentApiOverrideForTests, readEnvironmentApi } from "../environmentApi";
import { useTerminalStateStore } from "../terminalStateStore";
import {
  addThreadToSnapshot,
  createSnapshotForTargetUser,
  DEFAULT_VIEWPORT,
  isoAt,
  LOCAL_ENVIRONMENT_ID,
  mountChatView,
  NOW_ISO,
  registerChatViewSuiteHooks,
  rpcHarness,
  setSidebarThreadWork,
  type TestFixture,
  THREAD_ID,
  THREAD_REF,
  THREAD_TITLE,
  waitForComposerEditor,
  waitForURL,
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

const activityId = EventId.make("archive-preview-1");
const turnId = TurnId.make("request-turn");
const other = ThreadId.make("11111111-2222-4333-8444-555555555555");
const child = ThreadId.make("11111111-2222-4333-8444-666666666666");
const card = () => page.getByTestId("thread-action-request");
const action = (name: string) => page.getByRole("button", { name, exact: true });
const dispatches = () =>
  wsRequests.filter(
    (r) =>
      r._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
      (r.type === "thread.action.respond" ||
        r.type === "thread.archive" ||
        r.type === "thread.delete" ||
        r.type === "thread.unarchive" ||
        r.type === "thread.turn.start"),
  );

function snapshotFor(
  mode:
    | "self"
    | "other"
    | "restore"
    | "delete-self"
    | "delete-other"
    | "delete-archived"
    | "archive-family",
): OrchestrationReadModel {
  const self = mode === "self" || mode === "delete-self" || mode === "archive-family";
  const deleting = mode.startsWith("delete-");
  const verb = deleting ? "delete" : mode === "restore" ? "restore" : "archive";
  const base = createSnapshotForTargetUser({
    targetMessageId: MessageId.make("archive-question"),
    targetText: `Please ${verb} ${self ? "this" : "the project notes"} thread.`,
  });
  const targets =
    mode === "other" || mode === "delete-other" ? addThreadToSnapshot(base, other) : base;
  const snapshot =
    mode === "delete-other" || mode === "archive-family"
      ? addThreadToSnapshot(targets, child)
      : targets;
  const source = snapshot.threads[0]!;
  const question = {
    ...source.messages.find((message) => message.id === "archive-question")!,
    turnId,
  };
  const completedAt = isoAt(22);
  const reply = {
    ...source.messages.at(-1)!,
    turnId,
    text: "You can review the request here.",
    createdAt: isoAt(21),
    updatedAt: completedAt,
  };
  return {
    ...snapshot,
    threads: [
      {
        ...source,
        latestTurn: {
          state: "completed",
          turnId,
          requestedAt: question.createdAt,
          startedAt: isoAt(19),
          completedAt,
          assistantMessageId: reply.id,
        },
        messages: [question, reply],
        activities: [
          {
            id: activityId,
            kind: THREAD_ACTION_REQUESTED,
            turnId,
            createdAt: isoAt(20),
            tone: "info",
            summary: deleting ? "Requested deletion" : `Requested ${verb}`,
            payload: {
              action: mode === "restore" ? "unarchive" : verb,
              targetThreadId: self ? THREAD_ID : other,
              targetTitle: self ? THREAD_TITLE : "Project notes",
              ...(mode === "delete-archived" || mode === "restore"
                ? { targetArchivedAt: isoAt(18), targetAmbiguous: true as const }
                : {}),
              projectTitle: "Project",
              children:
                mode === "restore" || mode === "delete-other"
                  ? [{ threadId: child, title: "Report" }]
                  : mode === "delete-archived"
                    ? [{ threadId: child, title: "Report", archived: true }]
                    : mode === "archive-family"
                      ? [
                          { threadId: child, title: "Report" },
                          {
                            threadId: ThreadId.make("11111111-2222-4333-8444-777777777777"),
                            title: "Old notes",
                            archived: true,
                          },
                        ]
                      : [],
              guard: "fixture",
            },
          },
        ],
      },
      ...snapshot.threads.slice(1).map((thread) => ({
        ...thread,
        title: thread.id === child ? "Report" : "Project notes",
        branch: thread.id === other ? "feat/project-notes" : thread.branch,
        ...(thread.id === child
          ? { parentThreadId: self ? THREAD_ID : other, attachedToParent: true }
          : {}),
        latestTurn: {
          state: "completed" as const,
          turnId: TurnId.make("last-target-turn"),
          requestedAt: NOW_ISO,
          startedAt: NOW_ISO,
          completedAt,
          assistantMessageId: MessageId.make("last-target-answer"),
        },
      })),
    ],
  };
}

function sameRelease(fixture: TestFixture) {
  fixture.serverConfig = {
    ...fixture.serverConfig,
    environment: { ...fixture.serverConfig.environment, serverVersion: APP_VERSION },
  };
}

function confirmArchive(confirmThreadArchive: boolean) {
  localStorage.setItem(
    CLIENT_SETTINGS_STORAGE_KEY,
    JSON.stringify({
      ...DEFAULT_CLIENT_SETTINGS,
      confirmThreadArchive,
      confirmThreadDelete: false,
    }),
  );
}

describe("ChatView thread action requests", () => {
  registerChatViewSuiteHooks();

  it("keeps Cancel focused when the second click lands after the delete dialog opens", async () => {
    confirmArchive(false);
    await using _mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: snapshotFor("delete-self"),
      configureFixture: sameRelease,
    });
    await waitForComposerEditor();
    await expect.element(action("Delete this thread")).toBeVisible();

    // Send both clicks to the same point, even after the dialog covers the button.
    const session = cdp();
    const rect = action("Delete this thread").element().getBoundingClientRect();
    const point = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    const click = async (clickCount: number) => {
      await session.send("Input.dispatchMouseEvent", {
        ...point,
        type: "mousePressed",
        button: "left",
        buttons: 1,
        clickCount,
      });
      await session.send("Input.dispatchMouseEvent", {
        ...point,
        type: "mouseReleased",
        button: "left",
        buttons: 0,
        clickCount,
      });
    };
    await session.send("Input.dispatchMouseEvent", { ...point, type: "mouseMoved" });
    await click(1);
    await expect.element(action("Cancel")).toHaveFocus();
    await click(2);
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
    await expect.element(action("Cancel")).toHaveFocus();
    expect(dispatches()).toEqual([]);
  });

  it("requires a second confirmation for self-deletion even with manual prompts off", async () => {
    confirmArchive(false);
    await using mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: snapshotFor("delete-self"),
      configureFixture: sameRelease,
    });
    const initial = mounted.router.state.location.pathname;
    await waitForComposerEditor();
    await expect.element(card()).toBeVisible();
    await expect.element(card()).not.toMatchTextContent(THREAD_ID);
    await action("Delete this thread").dblClick();
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog).toMatchTextContent(THREAD_TITLE);
    await expect.element(dialog).toMatchTextContent("This cannot be undone");
    await expect.element(action("Cancel")).toHaveFocus();
    await action("Cancel").click();
    expect(dispatches()).toEqual([]);
    expect(mounted.router.state.location.pathname).toBe(initial);

    await action("Delete this thread").click();
    const approve = action("Delete permanently").element() as HTMLButtonElement;
    approve.click();
    approve.click();
    await vi.waitFor(() => expect(dispatches()).toHaveLength(1));
    expect(dispatches()[0]).toMatchObject({
      type: "thread.action.respond",
      action: "delete",
      activityId,
      sourceThreadId: THREAD_ID,
      threadId: THREAD_ID,
    });
    await waitForURL(
      mounted.router,
      (path) => path.startsWith("/draft/"),
      "Deleting the current thread should open a draft in its project.",
    );
    await expect
      .element(page.getByTestId("draft-screen-notice"))
      .toMatchTextContent(`“${THREAD_TITLE}” was deleted.`);
  });

  it("shows readable context and child details for cross-thread delete without raw UUIDs", async () => {
    confirmArchive(false);
    await using mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: snapshotFor("delete-other"),
      configureFixture: sameRelease,
    });
    const initial = mounted.router.state.location.pathname;
    await expect.element(card()).toMatchTextContent("Project notes");
    await expect.element(card()).toMatchTextContent("feat/project-notes");
    await expect.element(card()).toMatchTextContent("Keep and separate 1 child thread");
    await expect.element(card()).not.toMatchTextContent(other);

    await action("Delete thread").click();
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog).toMatchTextContent("Worktrees are kept");
    await dialog.getByText("Keep and separate 1 child thread").click();
    await expect.element(dialog).toMatchTextContent("Report");
    await expect.element(dialog).not.toMatchTextContent(child);

    await action("Delete permanently").click();
    await expect.element(card()).not.toBeInTheDocument();
    expect(dispatches()).toHaveLength(1);
    expect(dispatches()[0]).toMatchObject({
      type: "thread.action.respond",
      action: "delete",
      activityId,
      sourceThreadId: THREAD_ID,
      threadId: other,
    });
    expect(mounted.router.state.location.pathname).toBe(initial);
  });

  it("honors Confirm archive, names child blockers on self-archive, and leaves after confirming", async () => {
    confirmArchive(true);
    await using mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: snapshotFor("archive-family"),
      configureFixture: sameRelease,
    });
    const initial = mounted.router.state.location.pathname;
    const childRef = scopeThreadRef(LOCAL_ENVIRONMENT_ID, child);
    const drafts = useComposerDraftStore.getState();

    await expect.element(card()).toMatchTextContent("Also archive 1 child thread");
    await expect.element(card()).toMatchTextContent("Keep archived and separate 1 child thread");

    // An unsent draft on an attached child names that child rather than blaming the current thread.
    drafts.setPrompt(childRef, "Unsent child draft");
    await expect
      .element(card())
      .toMatchTextContent("Send or clear the unsent draft in “Report” before archiving.");
    await expect.element(action("Archive this thread")).toBeDisabled();
    drafts.setPrompt(childRef, "");
    await expect.element(action("Archive this thread")).toBeEnabled();

    await action("Archive this thread").click();
    const dialog = page.getByRole("alertdialog");
    await dialog.getByText("Keep archived and separate 1 child thread").click();
    await expect.element(dialog).toMatchTextContent("Old notes (archived)");
    await action("Confirm archive").click();
    await vi.waitFor(() => expect(dispatches()).toHaveLength(1));
    expect(dispatches()[0]).toMatchObject({
      type: "thread.action.respond",
      action: "archive",
      activityId,
      sourceThreadId: THREAD_ID,
      threadId: THREAD_ID,
    });
    await vi.waitFor(() => expect(mounted.router.state.location.pathname).not.toBe(initial));
  });

  it("distinguishes ambiguous archived threads on phone width even with a busy terminal here", async () => {
    confirmArchive(true);
    const terminals = useTerminalStateStore.getState();
    terminals.ensureTerminal(THREAD_REF, "dev");
    terminals.setTerminalActivity(THREAD_REF, "dev", true);

    await using mounted = await mountChatView({
      viewport: { ...DEFAULT_VIEWPORT, name: "phone", width: 360, height: 740 },
      snapshot: snapshotFor("restore"),
      configureFixture: sameRelease,
    });
    await expect.element(card()).toBeVisible();
    await expect.element(card()).toMatchTextContent("Project notes (archived)");
    await expect.element(card()).toMatchTextContent(/Archived /);
    await expect.element(card()).toMatchTextContent(`#${other.slice(0, 8)}`);
    await page.getByText("Also restore 1 child thread").click();
    await expect.element(card()).toMatchTextContent("Report");
    const area = card().element();
    expect(area.scrollWidth).toBeLessThanOrEqual(area.clientWidth);

    await action("Restore thread").click();
    await expect.element(card()).not.toBeInTheDocument();
    expect(dispatches()).toHaveLength(1);
    expect(dispatches()[0]).toMatchObject({
      type: "thread.action.respond",
      action: "unarchive",
      activityId,
      sourceThreadId: THREAD_ID,
      threadId: other,
    });
    expect(mounted.router.state.location.pathname).toContain(THREAD_ID);
  });

  it("shows archived timestamp and short id when deleting an ambiguous archived thread", async () => {
    confirmArchive(false);
    await using _mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: snapshotFor("delete-archived"),
      configureFixture: sameRelease,
    });
    await expect.element(card()).toMatchTextContent("Project notes (archived)");
    await expect.element(card()).toMatchTextContent(/Archived /);
    await expect.element(card()).toMatchTextContent(`#${other.slice(0, 8)}`);
    await action("Delete thread").click();
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog).toMatchTextContent(/Archived /);
    await expect.element(dialog).toMatchTextContent(`#${other.slice(0, 8)}`);
  });

  it("keeps the card visible with an explanation when the target has a draft or busy terminal", async () => {
    confirmArchive(false);
    await using _mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: snapshotFor("delete-other"),
      configureFixture: sameRelease,
    });
    const targetRef = scopeThreadRef(LOCAL_ENVIRONMENT_ID, other);
    const drafts = useComposerDraftStore.getState();
    const terminals = useTerminalStateStore.getState();

    // Typing in the current thread does not block deleting another thread.
    drafts.setPrompt(THREAD_REF, "Working in this thread.");
    await expect.element(action("Delete thread")).toBeEnabled();
    drafts.setPrompt(THREAD_REF, "");

    // Open the confirmation dialog, then make the target terminal busy: dialog closes and card explains why.
    await action("Delete thread").click();
    await expect.element(action("Delete permanently")).toBeVisible();
    terminals.ensureTerminal(targetRef, "build");
    terminals.setTerminalActivity(targetRef, "build", true);
    await expect.element(action("Delete permanently")).not.toBeInTheDocument();
    await expect.element(card()).toMatchTextContent(/running terminals/);
    await expect.element(action("Delete thread")).toBeDisabled();
    await expect.element(action("Not now")).toBeEnabled();

    // Clearing the terminal and adding a draft on the target shows the draft blocker.
    terminals.setTerminalActivity(targetRef, "build", false);
    drafts.setPrompt(targetRef, "Unsent target draft");
    await expect.element(card()).toMatchTextContent(/unsent draft/);
    await expect.element(action("Delete thread")).toBeDisabled();

    // Clearing the draft re-enables the action, and Not now still dismisses cleanly.
    drafts.setPrompt(targetRef, "");
    await expect.element(action("Delete thread")).toBeEnabled();
    await action("Not now").click();
    await expect.element(card()).not.toBeInTheDocument();
    expect(dispatches().map((r) => r.action)).toEqual(["dismiss"]);
  });

  it("switches to dismiss-only when the target disappears and withdraws if the target starts working", async () => {
    const snapshot = snapshotFor("delete-other");
    await using _mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      configureFixture: sameRelease,
    });
    await action("Delete thread").click();
    await expect.element(action("Delete permanently")).toBeVisible();

    setSidebarThreadWork(LOCAL_ENVIRONMENT_ID, other, "working");
    await expect.element(action("Delete permanently")).not.toBeInTheDocument();
    await expect.element(card()).not.toBeInTheDocument();

    rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeShell, {
      kind: "thread-removed",
      sequence: snapshot.snapshotSequence + 1,
      threadId: other,
    });
    await expect.element(action("Dismiss request")).toBeVisible();
    await action("Dismiss request").click();
    await expect.element(action("Dismiss request")).not.toBeInTheDocument();
    expect(dispatches().map((r) => r.action)).toEqual(["dismiss"]);
  });

  it("allows retrying after a transient error without locking out the card", async () => {
    confirmArchive(false);
    await using mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: snapshotFor("other"),
      configureFixture: sameRelease,
    });
    const api = readEnvironmentApi(LOCAL_ENVIRONMENT_ID)!;
    let shouldFail = true;
    __setEnvironmentApiOverrideForTests(LOCAL_ENVIRONMENT_ID, {
      ...api,
      orchestration: {
        ...api.orchestration,
        dispatchCommand: async (command) => {
          if (command.type === "thread.action.respond" && shouldFail) {
            shouldFail = false;
            throw new OrchestrationDispatchCommandError({
              message:
                "Finish or close running terminals in the affected thread before continuing.",
            });
          }
          return api.orchestration.dispatchCommand(command);
        },
      },
    });

    await action("Archive thread").click();
    await expect.element(card()).toMatchTextContent(/running terminals/);
    await expect.element(action("Archive thread")).toBeEnabled();

    await action("Archive thread").click();
    await expect.element(card()).not.toBeInTheDocument();
    expect(dispatches()).toHaveLength(1);
    expect(dispatches()[0]).toMatchObject({
      type: "thread.action.respond",
      action: "archive",
      threadId: other,
    });
    expect(mounted.router.state.location.pathname).toContain(THREAD_ID);
  });
});
