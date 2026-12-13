/** Exercise the shared editor with real DOM input and a controllable host connection. */
import "@fontsource-variable/schibsted-grotesk/index.css";
import "@fontsource-variable/cascadia-mono/index.css";
import "../../index.css";
import {
  AgentPageId,
  AgentPageVersionId,
  ApprovalRequestId,
  EnvironmentId,
  ThreadId,
  type ThreadInputDraft,
  type ThreadInputEdit,
  type ThreadInputEditResult,
  type ThreadInputSnapshot,
} from "@threadlines/contracts";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";

import { resetTestPage } from "~/lib/testPage.browser-harness";
import type { WsRpcClient } from "~/rpc/wsRpcClient";
import type { PendingUserInput } from "~/session-logic";
import { ComposerLiveInputs, LiveInputForm, LiveInputProvider } from "./LiveInputForm";

const host = vi.hoisted(() => ({
  read: vi.fn(),
  listeners: new Set<() => void>(),
  dispatch: vi.fn(async (_command: unknown) => {}),
}));
vi.mock("~/environments/runtime", () => ({
  readEnvironmentConnection: host.read,
  subscribeEnvironmentConnections: (listener: () => void) => {
    host.listeners.add(listener);
    return () => host.listeners.delete(listener);
  },
}));

const environmentId = EnvironmentId.make("host");
const threadId = ThreadId.make("thread");
const versionId = AgentPageVersionId.make("version");
const request: PendingUserInput = {
  requestId: ApprovalRequestId.make("request"),
  createdAt: "2026-12-13T15:00:00.000Z",
  liveInput: { page: { pageId: AgentPageId.make("page"), versionId } },
  questions: [
    {
      id: "title",
      header: "Title",
      question: "What should I call the report?",
      options: [],
      multiSelect: false,
    },
    {
      id: "extras",
      header: "Extras",
      question: "Which details should I include?",
      multiSelect: true,
      options: ["Photos", "Costs"].map((label) => ({ label, description: label })),
    },
  ],
};

function snapshot(revision = 0, text = "Garden", changes: Partial<ThreadInputDraft> = {}) {
  return {
    state: "open" as const,
    draft: {
      revision,
      accessId: "allowed",
      sending: false,
      fields: [
        { questionId: "title", revision, value: { text } },
        { questionId: "extras", revision: 0, value: { choices: ["Photos"] } },
      ],
      ...changes,
    },
  };
}

function connect() {
  let draft: ThreadInputDraft = snapshot().draft;
  const unsubscribe = vi.fn();
  const subscribe = vi.fn<WsRpcClient["threadInput"]["subscribe"]>(() => unsubscribe);
  const edit = vi.fn(async ({ field }: ThreadInputEdit): Promise<ThreadInputEditResult> => {
    draft = {
      ...draft,
      revision: draft.revision + 1,
      fields: draft.fields.map((entry) =>
        entry.questionId === field.questionId ? { ...field, revision: field.revision + 1 } : entry,
      ),
    };
    return { saved: true, current: { state: "open", draft } };
  });
  host.read.mockReturnValue({
    client: { threadInput: { subscribe, edit, submit: host.dispatch } },
  });
  for (const listener of host.listeners) listener();
  function publish(next: ThreadInputSnapshot = snapshot()) {
    if (next.state === "open") draft = next.draft;
    subscribe.mock.calls.at(-1)![1](next);
  }
  return { subscribe, unsubscribe, edit, publish };
}

function editor(
  active: PendingUserInput | null = request,
  { withComposer = false, currentThread = threadId, shown = true, detailLoaded = true } = {},
) {
  return (
    <LiveInputProvider
      environmentId={environmentId}
      threadId={currentThread}
      requests={active ? [active] : []}
      shown={shown}
      detailLoaded={detailLoaded}
    >
      <div className="mx-3.5">
        <LiveInputForm pageVersionId={versionId} />
        {withComposer && <ComposerLiveInputs compact={false} />}
        <LiveInputForm pageVersionId={AgentPageVersionId.make("different-version")} />
      </div>
    </LiveInputProvider>
  );
}
const button = (name: string) => page.getByRole("button", { name, exact: true });
const title = () => page.getByRole("textbox", { name: "Answer for Title" });

async function waitForProductionStyles() {
  await vi.waitFor(() => {
    expect(
      getComputedStyle(document.documentElement).getPropertyValue("--background").trim(),
    ).not.toBe("");
  });
  await document.fonts.ready;
}

describe("LiveInputForm", () => {
  beforeEach(() => {
    host.dispatch.mockClear();
  });
  afterEach(async () => {
    await resetTestPage();
    expect(host.listeners.size).toBe(0);
    vi.restoreAllMocks();
  });

  it("shares one stream across a matching page and composer and only sends on explicit activation", async () => {
    const server = connect();
    const { liveInput: _unused, ...ordinary } = request;
    const screen = await render(editor(ordinary, { withComposer: true }));
    expect(server.subscribe).not.toHaveBeenCalled();
    await screen.rerender(editor(request, { withComposer: true }));
    server.publish();
    await page.getByText("Answer the page questions here").click();
    await screen.rerender(editor({ ...request }, { withComposer: true }));
    expect(server.subscribe).toHaveBeenCalledOnce();
    expect(server.subscribe.mock.calls[0]![0]).toEqual({ threadId, requestId: request.requestId });
    await expect.element(title().nth(1)).toHaveValue("Garden");
    expect(title().elements()).toHaveLength(2);
    await title().first().fill("  Trees");
    await userEvent.keyboard("{Enter}and flowers  ");
    await expect.element(title().nth(1)).toHaveValue("  Trees\nand flowers  ");
    await button("Costs").nth(1).click();
    await expect.element(button("Costs").first()).toHaveAttribute("aria-pressed", "true");
    expect(host.dispatch).not.toHaveBeenCalled();
    await button("Send").first().click();
    expect(host.dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "thread.user-input.respond",
        threadId,
        requestId: request.requestId,
        inputVersion: { accessId: "allowed", revision: server.edit.mock.calls.length },
        answers: { title: "Trees\nand flowers", extras: ["Photos", "Costs"] },
      }),
    );
    await expect.element(button("Send").nth(1)).toBeDisabled();
    server.publish({ state: "closed" });
    await expect.element(title().first()).not.toBeInTheDocument();
  });

  it.each([
    { input: "pointer", text: "Forest" },
    { input: "Space", text: "Forest" },
    { input: "pointer", text: "" },
  ])(
    "requires a new press during a held $input Send when the new answer is '$text'",
    async ({ input, text }) => {
      const server = connect();
      await render(editor());
      server.publish();
      await expect.element(button("Send")).toBeEnabled();
      const send = button("Send").element() as HTMLButtonElement;
      send.focus();
      if (input === "pointer")
        send.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      else await userEvent.keyboard("{Space>}");
      server.publish(snapshot(1, text));
      // A blank replacement disables Send before release, so a click may never arrive.
      await expect.element(page.getByText("The draft changed")).toBeVisible();
      if (input === "pointer") send.click();
      else await userEvent.keyboard("{/Space}");
      await expect.element(title()).toHaveValue(text);
      expect(host.dispatch).not.toHaveBeenCalled();
      expect(server.edit).not.toHaveBeenCalled();
      if (text) {
        await button("Send").click();
        expect(host.dispatch).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            answers: { title: text, extras: "Photos" },
          }),
        );
        server.publish({ state: "closed" });
      } else {
        await expect.element(button("Send")).toBeDisabled();
      }
    },
  );

  it("syncs offscreen changes and restores drafts without an extra confirmation", async () => {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(360, 650);
    const server = connect();
    const longRequest = {
      ...request,
      questions: [
        ...request.questions,
        ...["Footer", "Notes"].map((header) => ({
          id: header,
          header,
          question: `What should I include in ${header}?`,
          options: [],
          multiSelect: false,
        })),
      ],
    };
    const longDraft = (revision: number, text: string) =>
      snapshot(revision, text, {
        fields: [
          ...snapshot(revision, text).draft.fields,
          ...["Footer", "Notes"].map((questionId) => ({
            questionId,
            revision: 0,
            value: { text: "None" },
          })),
        ],
      });
    const { container } = await render(editor(longRequest));
    await waitForProductionStyles();
    server.publish(longDraft(0, "Garden"));
    await expect.element(title()).toHaveValue("Garden");
    const panel = container.querySelector<HTMLElement>("[data-live-input-form]")!;
    const scrollToEnd = () => {
      panel.scrollTop = panel.scrollHeight;
    };
    scrollToEnd();
    await expect.element(button("Send")).toBeEnabled();
    expect(title().element().getBoundingClientRect().bottom).toBeLessThan(
      panel.getBoundingClientRect().top,
    );
    server.publish(longDraft(1, "Orchard"));
    await expect.element(title()).toHaveValue("Orchard");
    await expect.element(button("Send")).toBeEnabled();
    await expect.element(button("Review answer")).not.toBeInTheDocument();
    expect(host.dispatch).not.toHaveBeenCalled();
    expect(server.edit).not.toHaveBeenCalled();
    server.subscribe.mock.calls[0]![2]!.onResubscribe?.();
    await expect.element(title()).not.toBeInTheDocument();
    server.publish(longDraft(2, "Trees"));
    await expect.element(title()).toHaveValue("Trees");
    await expect.element(button("Send")).toBeEnabled();
    await expect.element(button("Review answer")).not.toBeInTheDocument();
    scrollToEnd();
    await expect.element(button("Send")).toBeEnabled();
    expect(host.dispatch).not.toHaveBeenCalled();
    await button("Send").click();
    expect(host.dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        inputVersion: { accessId: "allowed", revision: 2 },
        answers: { title: "Trees", extras: "Photos", Footer: "None", Notes: "None" },
      }),
    );
    server.publish({ state: "closed" });
  });

  it("explains why a queued move blocks Send and restores it on cancellation", async () => {
    const server = connect();
    await render(editor());
    server.publish();
    await expect.element(button("Send")).toBeEnabled();
    server.publish(snapshot(0, "Garden", { moveQueued: true }));
    await expect.element(page.getByText("Cancel the move to send")).toBeVisible();
    await expect.element(title()).toHaveValue("Garden");
    await expect.element(button("Send")).toBeDisabled();
    await expect.element(button("Close without answering")).toBeEnabled();
    server.publish();
    await expect.element(button("Send")).toBeEnabled();
    expect(host.dispatch).not.toHaveBeenCalled();
  });

  it("can retry an unconfirmed dismissal while a move waits", async () => {
    const server = connect();
    await render(editor());
    server.publish(snapshot(0, "Garden", { moveQueued: true }));
    host.dispatch.mockRejectedValueOnce(new Error("Lost receipt"));
    await button("Close without answering").click();
    await expect.element(page.getByRole("alert")).toMatchTextContent("try closing it again");
    await expect.element(button("Send")).toBeDisabled();
    await button("Close without answering").click();
    expect(host.dispatch).toHaveBeenCalledTimes(2);
    expect(host.dispatch.mock.calls[1]).toEqual(host.dispatch.mock.calls[0]);
    server.publish({ state: "closed" });
  });

  it("shows uncertain delivery without resending or adding a confirmation", async () => {
    const server = connect();
    await render(editor());
    server.publish(snapshot(2, "Garden", { interrupted: true }));
    await expect.element(page.getByRole("alert")).toMatchTextContent("confirm delivery");
    await expect.element(button("Send")).toBeEnabled();
    expect(host.dispatch).not.toHaveBeenCalled();
    expect(server.edit).not.toHaveBeenCalled();
    await button("Send").click();
    expect(host.dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ answers: { title: "Garden", extras: "Photos" } }),
    );
    server.publish({ state: "closed" });
  });

  it("disconnects on hide, rejects stale streams and never restores drafts after revocation", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const first = connect();
    await render(editor());
    first.publish();
    await expect.element(title()).toHaveValue("Garden");
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(first.unsubscribe).toHaveBeenCalledOnce();
    first.publish(snapshot(3, "Stale"));
    await expect.element(title()).not.toBeInTheDocument();
    const replacement = connect();
    expect(replacement.subscribe).not.toHaveBeenCalled();
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    replacement.publish(snapshot(2, "Fresh"));
    await expect.element(title()).toHaveValue("Fresh");
    const next = connect();
    expect(replacement.unsubscribe).toHaveBeenCalledOnce();
    next.publish(snapshot(3, "New connection"));
    replacement.publish({ state: "unavailable" });
    await expect.element(title()).toHaveValue("New connection");
    const callbacks = next.subscribe.mock.calls[0]![2]!;
    callbacks.onRetry?.(new Error("offline"), 1);
    await expect.element(page.getByText("Waiting to reconnect")).toBeVisible();
    callbacks.onResubscribe?.();
    await expect.element(button("Send")).not.toBeInTheDocument();
    next.publish(snapshot(4, "After reconnect"));
    next.edit.mockRejectedValueOnce(new Error("Unconfirmed"));
    await title().fill("Only mine");
    await expect.element(button("Retry save")).toBeVisible();
    next.publish({ state: "unavailable" });
    await expect.element(page.getByText("Settings → Connections")).toBeVisible();
    await expect.element(title()).not.toBeInTheDocument();
    next.publish(snapshot(4, "After reconnect", { accessId: "new-grant" }));
    await expect.element(title()).toHaveValue("After reconnect");
    await expect.element(button("Retry save")).not.toBeInTheDocument();
    expect(host.dispatch).not.toHaveBeenCalled();
  });

  it("uses the first accepted edit and keeps both views ready for a deliberate new edit", async () => {
    const server = connect();
    const newer = snapshot(1, "Phone");
    server.edit.mockResolvedValueOnce({ saved: false, current: newer });
    await render(editor(request, { withComposer: true }));
    server.publish();
    await page.getByText("Answer the page questions here").click();
    await title().first().fill("Desktop");
    await expect.element(title().first()).toHaveValue("Phone");
    await expect.element(title().nth(1)).toHaveValue("Phone");
    await expect.element(page.getByText("Another edit arrived first").first()).toBeVisible();
    expect(server.edit).toHaveBeenCalledOnce();
    server.publish(newer);
    await title().nth(1).fill("Updated");
    expect(server.edit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        field: { questionId: "title", revision: 1, value: { text: "Updated" } },
      }),
    );
    await expect.element(title().first()).toHaveValue("Updated");
    expect(host.dispatch).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "recovers unsaved work across a thread switch when host advanced is %s",
    async (advanced) => {
      const server = connect();
      server.edit.mockRejectedValueOnce(new Error("Lost edit"));
      const screen = await render(editor());
      server.publish();
      await title().fill("Unsaved");
      await expect.element(button("Retry save")).toBeVisible();
      await screen.rerender(editor(request, { shown: false }));
      await expect.element(title()).not.toBeInTheDocument();
      expect(server.unsubscribe).toHaveBeenCalledOnce();
      server.publish(snapshot(2, "Stale"));
      await screen.rerender(editor(null, { currentThread: ThreadId.make("elsewhere") }));
      await screen.rerender(editor(null, { detailLoaded: false }));
      expect(server.unsubscribe).toHaveBeenCalledOnce();
      await screen.rerender(editor());
      await expect.element(title()).not.toBeInTheDocument();
      server.publish(advanced ? snapshot(1, "Another answer") : snapshot());
      await expect.element(title()).toHaveValue(advanced ? "Another answer" : "Unsaved");
      expect(server.edit).toHaveBeenCalledOnce();
      if (advanced) {
        await expect.element(page.getByText("Another edit arrived first")).toBeVisible();
        await expect.element(button("Retry save")).not.toBeInTheDocument();
      } else {
        await expect.element(button("Send")).toBeDisabled();
        await button("Retry save").click();
        await expect.element(button("Send")).toBeEnabled();
        expect(server.edit).toHaveBeenCalledTimes(2);
      }
      expect(host.dispatch).not.toHaveBeenCalled();
    },
  );

  it("forgets an unconfirmed edit after returning to a thread where that request closed", async () => {
    const server = connect();
    server.edit.mockRejectedValueOnce(new Error("Lost edit"));
    const screen = await render(editor());
    server.publish();
    await title().fill("Only on this device");
    await expect.element(button("Retry save")).toBeVisible();
    await screen.rerender(editor(null, { currentThread: ThreadId.make("elsewhere") }));
    await screen.rerender(editor(null));
    await screen.rerender(editor());
    server.publish();
    await expect.element(title()).toHaveValue("Garden");
    await expect.element(button("Retry save")).not.toBeInTheDocument();
    expect(server.edit).toHaveBeenCalledOnce();
    expect(host.dispatch).not.toHaveBeenCalled();
  });

  it("retains only the 32 most recently paused unconfirmed requests", async () => {
    const server = connect();
    server.edit.mockRejectedValue(new Error("Lost edit"));
    const threads = Array.from({ length: 33 }, (_, i) => ThreadId.make(`paused-${i}`));
    const screen = await render(editor(null));
    for (const currentThread of threads) {
      await screen.rerender(editor(request, { currentThread }));
      server.publish();
      await title().fill(`Unsaved ${currentThread}`);
      await expect.element(button("Retry save")).toBeVisible();
    }

    // Leave the final thread too. An active editor doesn't count as a paused request.
    await screen.rerender(editor(null));
    expect(server.unsubscribe).toHaveBeenCalledTimes(threads.length);
    await screen.rerender(editor(request, { currentThread: threads[0]! }));
    server.publish();
    await expect.element(title()).toHaveValue("Garden");
    await screen.rerender(editor(request, { currentThread: threads[1]! }));
    await expect.element(title()).not.toBeInTheDocument();
    server.publish();
    await expect.element(title()).toHaveValue("Unsaved paused-1");
    expect(server.edit).toHaveBeenCalledTimes(threads.length);
    expect(host.dispatch).not.toHaveBeenCalled();
    for (const currentThread of threads) await screen.rerender(editor(null, { currentThread }));
  });

  it("keeps a standalone editor focused and subscribed when another request joins or leaves", async () => {
    const server = connect();
    const first = { ...request, liveInput: {} };
    const second = { ...request, requestId: ApprovalRequestId.make("second") };
    function composer(requests: PendingUserInput[], compact = false) {
      return (
        <LiveInputProvider
          environmentId={environmentId}
          threadId={threadId}
          requests={requests}
          shown
          detailLoaded
        >
          <ComposerLiveInputs compact={compact} />
        </LiveInputProvider>
      );
    }
    const screen = await render(composer([first]));
    server.publish();
    await title().fill("From the desktop");
    await expect.element(button("Send")).toBeEnabled();
    const field = title().element();
    expect(document.activeElement).toBe(field);
    await screen.rerender(composer([second, first]));
    expect(server.subscribe).toHaveBeenCalledTimes(2);
    server.publish(snapshot(2, "From the phone"));
    await userEvent.keyboard("!");
    expect(field.isConnected).toBe(true);
    expect(document.activeElement).toBe(field);
    await expect.element(title()).toBeVisible();
    await expect.element(title()).toHaveValue("From the desktop!");
    expect(server.edit).toHaveBeenLastCalledWith(
      expect.objectContaining({ requestId: first.requestId }),
    );
    await screen.rerender(composer([{ ...first }, { ...second }]));
    expect(server.unsubscribe).not.toHaveBeenCalled();
    await screen.rerender(composer([first]));
    expect(server.unsubscribe).toHaveBeenCalledOnce();
    server.publish(snapshot(3, "Stale"));
    await expect.element(title()).toHaveValue("From the desktop!");
    // A regular prompt also asks the shared editor to take less space.
    await screen.rerender(composer([first], true));
    await userEvent.keyboard("?");
    expect(document.activeElement).toBe(field);
    await expect.element(title()).toHaveValue("From the desktop!?");
    const summary = page.getByText("Shared questions · Title");
    await summary.click();
    await expect.element(title()).not.toBeInTheDocument();
    await summary.click();
    await expect.element(title()).toHaveValue("From the desktop!?");
    expect(server.subscribe).toHaveBeenCalledTimes(2);
    expect(server.edit).toHaveBeenCalledTimes(3);
    expect(host.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    { theme: "dark", width: 360 },
    { theme: "light", width: 860 },
  ])(
    "fits the $theme $width px view and only permits closing a replaced page",
    async ({ theme, width }) => {
      const { innerWidth, innerHeight } = window;
      const root = document.documentElement;
      const wasDark = root.classList.contains("dark");
      onTestFinished(() => {
        root.classList.toggle("dark", wasDark);
        return page.viewport(innerWidth, innerHeight);
      });
      await page.viewport(width, 960);
      root.classList.toggle("dark", theme === "dark");
      const server = connect();
      const { container } = await render(editor());
      server.publish();
      await waitForProductionStyles();
      await expect.element(button("Send")).toBeEnabled();
      const panel = container.querySelector<HTMLElement>("[data-live-input-form]")!;
      expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
      await page.screenshot({
        element: panel,
        path: `__screenshots__/live-input-${theme}-${width}.png`,
      });
      server.publish(snapshot(1, "Garden", { superseded: true }));
      await expect.element(page.getByText("This page has been replaced")).toBeVisible();
      await expect.element(title()).toBeDisabled();
      await expect.element(button("Send")).toBeDisabled();
      await button("Close without answering").click();
      expect(host.dispatch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          answers: {},
          unanswered: { title: "dismissed", extras: "dismissed" },
          inputVersion: { accessId: "allowed", revision: 1 },
        }),
      );
      server.publish({ state: "closed" });
    },
  );
});
