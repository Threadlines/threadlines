/** A proposed session action must use the app's request, never the composer. */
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
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { APP_VERSION } from "../branding";
import { CLIENT_SETTINGS_STORAGE_KEY } from "../clientPersistenceStorage";
import { useComposerDraftStore } from "../composerDraftStore";
import { __setEnvironmentApiOverrideForTests, readEnvironmentApi } from "../environmentApi";
import { useTerminalStateStore } from "../terminalStateStore";
import {
  addThreadToSnapshot,
  createSnapshotForTargetUser,
  createSnapshotWithPendingUserInput,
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
  toShellSnapshot,
  waitForComposerEditor,
  waitForLayout,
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
const card = () => page.getByTestId("session-action-request");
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

/** A completed turn, with exactly the activity and reply the server records. */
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
    targetText: `Please ${verb} ${self ? "this" : "the project notes"} session.`,
  });
  const targets =
    mode === "other" || mode === "delete-other" ? addThreadToSnapshot(base, other) : base;
  const snapshot = mode === "delete-other" ? addThreadToSnapshot(targets, child) : targets;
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
              ...(mode === "delete-archived" ? { targetArchivedAt: isoAt(18) } : {}),
              projectTitle: "Project",
              children:
                mode === "restore" || mode === "delete-other"
                  ? [{ threadId: child, title: "Report" }]
                  : mode === "delete-archived" || mode === "archive-family"
                    ? [{ threadId: child, title: "Report", archived: true }]
                    : [],
              guard: "fixture",
            },
          },
        ],
      },
      ...snapshot.threads.slice(1).map((thread) => ({
        ...thread,
        title: thread.id === child ? "Report" : "Project notes",
        ...(thread.id === child ? { parentThreadId: other, attachedToParent: true } : {}),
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

/** The chat and server are built together in this local preview. */
function sameRelease(fixture: TestFixture) {
  fixture.serverConfig = {
    ...fixture.serverConfig,
    environment: { ...fixture.serverConfig.environment, serverVersion: APP_VERSION },
  };
}

/** Disable the optional sidebar deletion prompt. Requests still require confirmation. */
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

async function capture(name: string, dark: boolean) {
  await document.fonts.ready;
  const classes = document.documentElement.classList;
  const wasDark = classes.contains("dark");
  try {
    classes.toggle("dark", dark);
    await waitForLayout();
    for (const animation of document.getAnimations()) {
      if (animation instanceof CSSTransition) animation.finish();
    }
    await page.screenshot({ path: `__screenshots__/${name}.png` });
  } finally {
    classes.toggle("dark", wasDark);
  }
}

describe("ChatView session requests", () => {
  registerChatViewSuiteHooks();

  it("requires a separate confirmation for self-deletion even with manual prompts off", async () => {
    confirmArchive(false);
    await using mounted = await mountChatView({
      viewport: { ...DEFAULT_VIEWPORT, name: "widescreen", width: 1440, height: 900 },
      snapshot: snapshotFor("delete-self"),
      configureFixture: sameRelease,
    });
    const initial = mounted.router.state.location.pathname;
    await waitForComposerEditor();
    await expect.element(card()).toBeVisible();
    await action("Delete this session").dblClick();
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog).toMatchTextContent(THREAD_TITLE);
    await expect.element(dialog).toMatchTextContent(THREAD_ID);
    await expect.element(dialog).toMatchTextContent("This cannot be undone");
    await expect.element(action("Cancel")).toHaveFocus();
    await action("Cancel").click();
    expect(dispatches()).toEqual([]);
    expect(mounted.router.state.location.pathname).toBe(initial);
    await action("Delete this session").click();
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
      "Deleting the current session should open a draft in its project.",
    );
    await expect
      .element(page.getByTestId("draft-screen-notice"))
      .toMatchTextContent(`“${THREAD_TITLE}” was deleted.`);
  });

  it.each(["delete-other", "delete-archived"] as const)(
    "names the exact target and keeps its children and worktrees for %s",
    async (mode) => {
      confirmArchive(false);
      const archived = mode === "delete-archived";
      const viewport = archived
        ? { ...DEFAULT_VIEWPORT, name: "phone", width: 360, height: 740 }
        : { ...DEFAULT_VIEWPORT, name: "widescreen", width: 1440, height: 900 };
      await using mounted = await mountChatView({
        viewport,
        snapshot: snapshotFor(mode),
        configureFixture: sameRelease,
      });
      const initial = mounted.router.state.location.pathname;
      await expect
        .element(card())
        .toMatchTextContent(archived ? "Project notes (archived)" : "Project notes");
      await expect.element(card()).toMatchTextContent("Keep and separate 1 child session");
      expect(card().element().scrollWidth).toBeLessThanOrEqual(card().element().clientWidth);
      await capture(`${mode}-preview`, archived);
      await action("Delete session").click();
      expect(dispatches()).toEqual([]);
      const dialog = page.getByRole("alertdialog");
      await expect.element(dialog).toMatchTextContent(other);
      await expect.element(dialog).toMatchTextContent("Worktrees are kept");
      await expect.element(dialog).toMatchTextContent("This cannot be undone");
      await dialog.getByText("Keep and separate 1 child session").click();
      await expect.element(dialog).toMatchTextContent(archived ? "Report (archived)" : "Report");
      await expect.element(dialog).toMatchTextContent(child);
      await capture(`${mode}-confirm`, archived);
      const area = dialog.element();
      expect(area.scrollWidth).toBeLessThanOrEqual(area.clientWidth);
      expect(area.getBoundingClientRect().bottom).toBeLessThanOrEqual(window.innerHeight);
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
    },
  );

  it.each(["interrupted", "error", null] as const)(
    "allows review with a settled target and child whose last turn is %s",
    async (state) => {
      const base = snapshotFor("delete-other");
      const snapshot = {
        ...base,
        threads: base.threads.map((thread) =>
          thread.id === THREAD_ID
            ? thread
            : { ...thread, latestTurn: state ? { ...thread.latestTurn!, state } : null },
        ),
      };
      await using mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        configureFixture: sameRelease,
      });
      const initial = mounted.router.state.location.pathname;
      await expect.element(card()).toBeVisible();
      await action("Delete session").click();
      await expect.element(page.getByRole("alertdialog")).toMatchTextContent(other);
      await action("Cancel").click();
      expect(dispatches()).toEqual([]);
      expect(mounted.router.state.location.pathname).toBe(initial);
    },
  );

  it("withdraws a deletion confirmation on a child draft and dismisses without deleting", async () => {
    await using mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: snapshotFor("delete-other"),
    });
    const initial = mounted.router.state.location.pathname;
    await action("Delete session").click();
    await expect.element(action("Delete permanently")).toBeVisible();
    const drafts = useComposerDraftStore.getState();
    const target = scopeThreadRef(LOCAL_ENVIRONMENT_ID, child);
    drafts.setPrompt(target, "Keep this child draft.");
    await expect.element(card()).not.toBeInTheDocument();
    await expect.element(action("Delete permanently")).not.toBeInTheDocument();
    expect(drafts.getComposerDraft(target)?.prompt).toBe("Keep this child draft.");
    expect(dispatches()).toEqual([]);
    drafts.setPrompt(target, "");
    await expect.element(card()).toBeVisible();
    await expect.element(action("Delete permanently")).not.toBeInTheDocument();
    await action("Not now").click();
    await expect.element(card()).not.toBeInTheDocument();
    expect(dispatches().map((r) => r.action)).toEqual(["dismiss"]);
    expect(mounted.router.state.location.pathname).toBe(initial);
  });

  it("distinguishes an archived child that will stay archived and separate from its parent", async () => {
    confirmArchive(true);
    await using _mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: snapshotFor("archive-family"),
      configureFixture: sameRelease,
    });
    const effect = "Keep archived and separate 1 child session";
    await expect.element(card()).toMatchTextContent(effect);
    await expect.element(card()).not.toMatchTextContent("Also archive");
    await action("Archive this session").click();
    const dialog = page.getByRole("alertdialog");
    await dialog.getByText(effect).click();
    await expect.element(dialog).toMatchTextContent("Report (archived)");
    await expect.element(dialog).toMatchTextContent(child);
    await action("Cancel").click();
    expect(dispatches()).toEqual([]);
  });

  it("withdraws a pending deletion if the archived session reappears", async () => {
    const snapshot = snapshotFor("delete-archived");
    await using _mounted = await mountChatView({ viewport: DEFAULT_VIEWPORT, snapshot });
    await action("Delete session").click();
    await expect.element(action("Delete permanently")).toBeVisible();
    const target = toShellSnapshot(snapshotFor("other")).threads.find(
      (thread) => thread.id === other,
    )!;
    rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeShell, {
      kind: "thread-upserted",
      sequence: snapshot.snapshotSequence + 1,
      thread: target,
    });
    await expect.element(action("Delete permanently")).not.toBeInTheDocument();
    await expect.element(card()).not.toBeInTheDocument();
    await expect.element(action("Dismiss request")).toBeVisible();
    expect(dispatches()).toEqual([]);
  });

  it("allows only dismissal after a delete target disappears during confirmation", async () => {
    const snapshot = snapshotFor("delete-other");
    await using mounted = await mountChatView({
      viewport: { ...DEFAULT_VIEWPORT, name: "widescreen", width: 1440, height: 900 },
      snapshot,
      configureFixture: sameRelease,
    });
    const initial = mounted.router.state.location.pathname;
    await action("Delete session").click();
    await expect.element(action("Delete permanently")).toBeVisible();
    rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeShell, {
      kind: "thread-removed",
      sequence: snapshot.snapshotSequence + 1,
      threadId: other,
    });
    await expect.element(action("Delete permanently")).not.toBeInTheDocument();
    await expect.element(action("Delete session")).not.toBeInTheDocument();
    expect(dispatches()).toEqual([]);
    await expect.element(action("Dismiss request")).toBeVisible();
    await capture("stale-request-wide", false);
    await action("Dismiss request").click();
    await expect.element(action("Dismiss request")).not.toBeInTheDocument();
    expect(dispatches()).toHaveLength(1);
    expect(dispatches()[0]).toMatchObject({
      type: "thread.action.respond",
      action: "dismiss",
      activityId,
      sourceThreadId: THREAD_ID,
      threadId: other,
    });
    expect(mounted.router.state.location.pathname).toBe(initial);
  });

  it("hides stale dismissal during local work and after the source turn changes", async () => {
    const base = snapshotFor("other");
    const snapshot = {
      ...base,
      threads: base.threads.map((thread) =>
        thread.id === other ? { ...thread, title: "Renamed after the request" } : thread,
      ),
    };
    await using _mounted = await mountChatView({
      viewport: { ...DEFAULT_VIEWPORT, name: "phone", width: 360, height: 740 },
      snapshot,
      configureFixture: sameRelease,
    });
    const dismiss = action("Dismiss request");
    await expect.element(dismiss).toBeVisible();
    await expect.element(action("Archive session")).not.toBeInTheDocument();
    await capture("stale-request-phone", true);

    const drafts = useComposerDraftStore.getState();
    const priorDismiss = dismiss.element() as HTMLButtonElement;
    drafts.setPrompt(THREAD_REF, "Keep editing.");
    priorDismiss.click();
    await expect.element(dismiss).not.toBeInTheDocument();
    drafts.setPrompt(THREAD_REF, "");
    await expect.element(dismiss).toBeVisible();

    const target = scopeThreadRef(LOCAL_ENVIRONMENT_ID, other);
    const terminals = useTerminalStateStore.getState();
    terminals.ensureTerminal(target, "building");
    terminals.setTerminalActivity(target, "building", true);
    await expect.element(dismiss).not.toBeInTheDocument();
    terminals.setTerminalActivity(target, "building", false);
    await expect.element(dismiss).toBeVisible();

    const source = toShellSnapshot(snapshot).threads.find((thread) => thread.id === THREAD_ID)!;
    rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeShell, {
      kind: "thread-upserted",
      sequence: snapshot.snapshotSequence + 1,
      thread: {
        ...source,
        latestTurn: { ...source.latestTurn!, turnId: TurnId.make("new-source-turn") },
      },
    });
    await expect.element(dismiss).not.toBeInTheDocument();
    expect(dispatches()).toEqual([]);
  });

  it("rechecks the target terminal even when approval races the next render", async () => {
    await using _mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: snapshotFor("delete-other"),
    });
    const target = scopeThreadRef(LOCAL_ENVIRONMENT_ID, other);
    const terminals = useTerminalStateStore.getState();
    terminals.ensureTerminal(target, "building");
    await action("Delete session").click();
    await expect.element(action("Delete permanently")).toBeVisible();
    const approve = action("Delete permanently").element() as HTMLButtonElement;
    terminals.setTerminalActivity(target, "building", true);
    approve.click();
    await expect.element(card()).not.toBeInTheDocument();
    await expect.element(action("Delete permanently")).not.toBeInTheDocument();
    terminals.setTerminalActivity(target, "building", false);
    await expect.element(card()).toBeVisible();
    await expect.element(action("Delete permanently")).not.toBeInTheDocument();
    expect(dispatches()).toEqual([]);
  });

  it("waits for a separate confirmation and only leaves after self-archive succeeds", async () => {
    confirmArchive(true);
    await using mounted = await mountChatView({
      viewport: { ...DEFAULT_VIEWPORT, name: "widescreen", width: 1440, height: 900 },
      snapshot: snapshotFor("self"),
      configureFixture: sameRelease,
    });
    await expect.element(card()).toBeVisible();
    await expect.element(card()).toMatchTextContent(THREAD_TITLE);
    await expect.element(card()).toMatchTextContent(THREAD_ID);
    await expect.element(card()).toMatchTextContent("Project");
    await capture("archive-wide", false);
    const initial = mounted.router.state.location.pathname;
    await action("Archive this session").dblClick();
    expect(dispatches()).toEqual([]);
    await action("Cancel").click();
    expect(dispatches()).toEqual([]);
    await action("Archive this session").click();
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

  it("archives a named session once, stays in the source chat and refuses to consume a draft", async () => {
    confirmArchive(false);
    await using mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: snapshotFor("other"),
    });
    const initial = mounted.router.state.location.pathname;
    await expect.element(card()).toMatchTextContent(other);
    const drafts = useComposerDraftStore.getState();
    const target = scopeThreadRef(LOCAL_ENVIRONMENT_ID, other);
    drafts.setPrompt(target, "Draft in target");
    await expect.element(card()).not.toBeInTheDocument();
    expect(drafts.getComposerDraft(target)?.prompt).toBe("Draft in target");
    drafts.setPrompt(target, "");
    await expect.element(card()).toBeVisible();
    drafts.setPrompt(THREAD_REF, "Preserve this reply");
    await expect.element(card()).not.toBeInTheDocument();
    expect(dispatches()).toEqual([]);
    drafts.setPrompt(THREAD_REF, "");
    await expect.element(card()).toBeVisible();
    const approve = action("Archive session").element() as HTMLButtonElement;
    approve.click();
    approve.click();
    await expect.element(card()).not.toBeInTheDocument();
    expect(dispatches()).toHaveLength(1);
    expect(dispatches()[0]).toMatchObject({
      type: "thread.action.respond",
      action: "archive",
      activityId,
      sourceThreadId: THREAD_ID,
      threadId: other,
    });
    expect(mounted.router.state.location.pathname).toBe(initial);
  });

  it("identifies all affected children and restores through the same card on a phone", async () => {
    confirmArchive(true);
    await using mounted = await mountChatView({
      viewport: { ...DEFAULT_VIEWPORT, name: "phone", width: 360, height: 740 },
      snapshot: snapshotFor("restore"),
      configureFixture: sameRelease,
    });
    await expect.element(card()).toBeVisible();
    await page.getByText("Also restore 1 child session").click();
    await expect.element(card()).toMatchTextContent(child);
    await capture("restore-phone", true);
    const area = card().element();
    expect(area.scrollWidth).toBeLessThanOrEqual(area.clientWidth);
    await action("Restore session").click();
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

  it("retains an uncertain response without navigating or automatically retrying", async () => {
    confirmArchive(false);
    await using mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: snapshotFor("self"),
      resolveRpc: (body) =>
        body.type === "thread.action.respond" && body.action === "archive"
          ? Effect.fail(
              new OrchestrationDispatchCommandError({ message: "This session has changed." }),
            )
          : undefined,
    });
    const initial = mounted.router.state.location.pathname;
    await action("Archive this session").click();
    await expect
      .element(card())
      .toMatchTextContent(/Couldn't confirm this change\.|This session has changed\./);
    await expect.element(action("Archive this session")).toBeDisabled();
    expect(mounted.router.state.location.pathname).toBe(initial);
    await action("Not now").click();
    await expect.element(card()).not.toBeInTheDocument();
    expect(dispatches().map((r) => r.action)).toEqual(["archive", "dismiss"]);
    expect(mounted.router.state.location.pathname).toBe(initial);
  });

  it.each(["archive", "delete"] as const)(
    "explains a typed rejection and disables %s until a fresh request",
    async (operation) => {
      confirmArchive(false);
      const deleting = operation === "delete";
      const button = deleting ? "Delete this session" : "Archive this session";
      await using mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: snapshotFor(deleting ? "delete-self" : "self"),
      });
      const api = readEnvironmentApi(LOCAL_ENVIRONMENT_ID)!;
      const initial = mounted.router.state.location.pathname;
      __setEnvironmentApiOverrideForTests(LOCAL_ENVIRONMENT_ID, {
        ...api,
        orchestration: {
          ...api.orchestration,
          dispatchCommand: async (command) => {
            if (command.type === "thread.action.respond" && command.action === operation) {
              throw new OrchestrationDispatchCommandError({ message: "A child is still at work." });
            }
            return api.orchestration.dispatchCommand(command);
          },
        },
      });
      await action(button).click();
      if (deleting) await action("Delete permanently").click();
      await expect.element(card()).toMatchTextContent("A child is still at work.");
      await expect.element(action(button)).toBeDisabled();
      await action("Not now").click();
      await expect.element(card()).not.toBeInTheDocument();
      expect(dispatches().map((r) => r.action)).toEqual(["dismiss"]);
      expect(mounted.router.state.location.pathname).toBe(initial);
    },
  );

  it.each(["archive", "delete"] as const)(
    "withdraws the %s confirmation when the target begins another turn",
    async (operation) => {
      confirmArchive(true);
      const deleting = operation === "delete";
      const confirm = deleting ? "Delete permanently" : "Confirm archive";
      const snapshot = snapshotFor(deleting ? "delete-other" : "other");
      await using _mounted = await mountChatView({ viewport: DEFAULT_VIEWPORT, snapshot });
      await action(deleting ? "Delete session" : "Archive session").click();
      await expect.element(action(confirm)).toBeVisible();
      // Keep late detail loads consistent with the change to the sidebar.
      setSidebarThreadWork(LOCAL_ENVIRONMENT_ID, other, "working");
      await expect.element(action(confirm)).not.toBeInTheDocument();
      await expect.element(card()).not.toBeInTheDocument();
      await expect.element(action("Dismiss request")).not.toBeInTheDocument();
      expect(dispatches()).toEqual([]);
    },
  );

  it.each(["archive", "delete"] as const)(
    "closes the %s dialog if an attachment arrives and preserves the file",
    async (operation) => {
      confirmArchive(true);
      const deleting = operation === "delete";
      const confirm = deleting ? "Delete permanently" : "Confirm archive";
      await using _mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: snapshotFor(deleting ? "delete-self" : "self"),
      });
      await action(deleting ? "Delete this session" : "Archive this session").click();
      await expect.element(action(confirm)).toBeVisible();
      const file = new File(["png"], "report.png", { type: "image/png" });
      useComposerDraftStore.getState().addAttachments(THREAD_REF, [
        {
          type: "image",
          id: "keep-me",
          name: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
          previewUrl: "data:image/png;base64,iVBORw0KGgo=",
          file,
        },
      ]);
      await expect.element(card()).not.toBeInTheDocument();
      await expect.element(action(confirm)).not.toBeInTheDocument();
      expect(dispatches()).toEqual([]);
      expect(
        useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.attachments[0]?.name,
      ).toBe(file.name);
    },
  );

  it.each(["session rename", "project rename", "pin", "project lead"] as const)(
    "allows only dismissal of a self-delete request after a %s",
    async (change) => {
      const base = snapshotFor("delete-self");
      const snapshot = {
        ...base,
        projects: base.projects.map((project) => ({
          ...project,
          ...(change === "project rename" ? { title: "Renamed project" } : {}),
          ...(change === "project lead" ? { leadThreadId: THREAD_ID } : {}),
        })),
        threads: base.threads.map((thread) => ({
          ...thread,
          ...(change === "session rename" ? { title: "Renamed session" } : {}),
          ...(change === "pin" ? { pinnedAt: isoAt(23) } : {}),
        })),
      };
      await using _mounted = await mountChatView({ viewport: DEFAULT_VIEWPORT, snapshot });
      await expect.element(action("Dismiss request")).toBeVisible();
      await expect.element(action("Delete this session")).not.toBeInTheDocument();
      await action("Dismiss request").click();
      await expect.element(action("Dismiss request")).not.toBeInTheDocument();
      expect(dispatches().map((entry) => entry.action)).toEqual(["dismiss"]);
    },
  );

  it.each(["newer turn", "question", "running", "answered", "queued follow-up"] as const)(
    "hides an ineligible request with a %s",
    async (reason) => {
      const base = snapshotFor("self");
      const original = base.threads[0]!;
      const extra =
        reason === "question"
          ? createSnapshotWithPendingUserInput({ isBlocking: false }).threads[0]!.activities
          : reason === "answered"
            ? [
                {
                  ...original.activities[0]!,
                  id: EventId.make("answered"),
                  kind: "thread.action-answered",
                  payload: { activityId, action: "dismiss" },
                },
              ]
            : [];
      const snapshot = {
        ...base,
        threads: [
          {
            ...original,
            ...(reason === "queued follow-up"
              ? {
                  queuedFollowUps: [
                    {
                      messageId: MessageId.make("outstanding-message"),
                      text: "Please run the remaining tests",
                      attachments: [],
                      runtimeMode: "full-access" as const,
                      interactionMode: "default" as const,
                      createdAt: isoAt(23),
                    },
                  ],
                }
              : {}),
            latestTurn: {
              ...original.latestTurn!,
              ...(reason === "newer turn" ? { turnId: TurnId.make("next-turn") } : {}),
              ...(reason === "running" ? { state: "running" as const, completedAt: null } : {}),
            },
            activities: [...original.activities, ...extra],
          },
        ],
      };
      await using _mounted = await mountChatView({ viewport: DEFAULT_VIEWPORT, snapshot });
      await waitForComposerEditor();
      await waitForLayout();
      expect(document.querySelector('[data-testid="session-action-request"]')).toBeNull();
      await expect.element(action("Dismiss request")).not.toBeInTheDocument();
      expect(dispatches()).toEqual([]);
    },
  );
});
