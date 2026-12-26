import {
  PreviewAutomationResponseSchema,
  type DesktopBridge,
  type PreviewAutomationRequest,
  type PreviewAutomationResponse,
} from "@threadlines/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  createPreviewAutomationHandler as createHandler,
  sendPreviewAnswer,
} from "./previewAutomationHost";

/** The handler, for requests nobody cancels: those always get an answer. */
const createPreviewAutomationHandler = (...args: Parameters<typeof createHandler>) => {
  const handle = createHandler(...args);
  return async (pending: PreviewAutomationRequest) => {
    const response = await handle(pending);
    if (response === null) throw new Error("an uncancelled request must be answered");
    return response;
  };
};

const request = (
  operation: PreviewAutomationRequest["operation"],
  input: PreviewAutomationRequest["input"] = {},
): PreviewAutomationRequest => ({ requestId: "r1", agentId: "agent-1", operation, input });

const handlerFor = (
  bridge: Partial<DesktopBridge>,
  webContentsId: number | null = 42,
  navigate: (url: string) => Promise<void> = () => Promise.resolve(),
) =>
  createPreviewAutomationHandler(bridge as DesktopBridge, () => ({
    webContentsId,
    navigate,
    viewport: () => ({ width: 800, height: 600 }),
    setViewport: () => {},
    onAgentPoint: () => {},
    tabs: () => [],
    selectTab: () => {},
    onAgentActivity: () => {},
  }));

describe("createPreviewAutomationHandler", () => {
  it("drops a cancelled request that has not started, and never runs two at once", async () => {
    const clicked: string[] = [];
    let running = 0;
    let overlapped = false;
    let releaseFirst = () => {};
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const handle = createHandler(
      {
        previewClick: async (input: { target: string }) => {
          clicked.push(input.target);
          running += 1;
          if (running > 1) overlapped = true;
          if (input.target === "first") await firstGate;
          running -= 1;
          return { x: 1, y: 1 };
        },
        previewStatus: () =>
          Promise.resolve({ url: "http://x/", title: "X", loading: false, controlEpoch: 0 }),
      } as unknown as DesktopBridge,
      () => ({
        webContentsId: 42,
        navigate: () => Promise.resolve(),
        viewport: () => ({ width: 800, height: 600 }),
        setViewport: () => {},
        onAgentPoint: () => {},
        tabs: () => [],
        selectTab: () => {},
        onAgentActivity: () => {},
      }),
    );
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
    const firstCancel = new AbortController();
    const secondCancel = new AbortController();
    const first = handle(request("click", { target: "first" }), firstCancel.signal);
    const second = handle(request("click", { target: "second" }), secondCancel.signal);
    await flush();

    // Cancelled while still waiting its turn: it never reaches the page.
    secondCancel.abort();
    expect(await second).toBeNull();
    // Arriving after that, the next request still waits for the one running.
    const third = handle(request("click", { target: "third" }));
    await flush();
    expect(clicked).toEqual(["first"]);

    // Cancelled while running: it finishes, unannounced, before the next starts.
    firstCancel.abort();
    releaseFirst();
    expect(await first).toBeNull();
    expect((await third)?.error).toBeUndefined();
    expect(clicked).toEqual(["first", "third"]);
    expect(overlapped).toBe(false);
  });

  it("reports human takeover of the tab as an interrupted action", async () => {
    let controlEpoch = 0;
    let takeoverCount = 0;
    const handle = createPreviewAutomationHandler(
      {
        previewClick: () => {
          controlEpoch += 1;
          return Promise.resolve({ x: 10, y: 20 });
        },
        previewStatus: () =>
          Promise.resolve({ url: "http://x/", title: "X", loading: false, controlEpoch }) as never,
      } as unknown as DesktopBridge,
      () => ({
        webContentsId: 42,
        navigate: () => Promise.resolve(),
        viewport: () => ({ width: 800, height: 600 }),
        setViewport: () => {},
        onAgentPoint: () => {},
        tabs: () => [],
        selectTab: () => {},
        onAgentActivity: () => {},
        onUserTakeover: () => {
          takeoverCount += 1;
        },
      }),
    );

    const response = await handle(request("click", { target: { ref: "e1" } }));

    expect(response.error).toContain("user took control");
    expect(takeoverCount).toBe(1);
  });

  it("names the tabs and sign-in windows a click made the page open, and only those", async () => {
    // A link into a new tab leaves the agent's page where it was. Without the
    // tab named, the click reads as a miss and a retry opens a second one.
    const openedByPage = [{ id: "tab-earlier", url: "https://example.com/earlier" }];
    const popupsOpen: Array<{ id: number; url: string }> = [];
    const handle = createPreviewAutomationHandler(
      {
        previewClick: (input: { target: { ref: string } }) => {
          if (input.target.ref === "docs-link") {
            openedByPage.push({ id: "tab-docs", url: "https://example.com/docs" });
          }
          if (input.target.ref === "sign-in") {
            popupsOpen.push({ id: 31, url: "https://accounts.example.com/o/auth" });
          }
          return Promise.resolve({ x: 1, y: 1 });
        },
        previewStatus: () => Promise.resolve({ url: "http://x/", title: "X", loading: false }),
      } as unknown as DesktopBridge,
      () => ({
        tabId: "tab-agent",
        webContentsId: 42,
        navigate: () => Promise.resolve(),
        viewport: () => ({ width: 800, height: 600 }),
        setViewport: () => {},
        onAgentPoint: () => {},
        tabs: () => [],
        tabsOpenedByPage: () => openedByPage,
        windowsOpenedByPage: () => popupsOpen,
        selectTab: () => {},
        onAgentActivity: () => {},
      }),
    );

    const followed = await handle(request("click", { target: { ref: "docs-link" } }));
    expect(followed.result).toMatchObject({
      tabId: "tab-agent",
      url: "http://x/",
      openedTabs: [{ id: "tab-docs", url: "https://example.com/docs" }],
    });

    const plain = await handle(request("click", { target: { ref: "button" } }));
    expect(plain.result).toMatchObject({ tabId: "tab-agent" });
    expect(plain.result).not.toHaveProperty("openedTabs");
    expect(plain.result).not.toHaveProperty("openedWindows");

    // A sign-in pop-up is a window for the user, named so the agent knows to ask.
    const signIn = await handle(request("click", { target: { ref: "sign-in" } }));
    expect(signIn.result).toMatchObject({
      openedWindows: [{ url: "https://accounts.example.com/o/auth" }],
    });
    expect(signIn.result).not.toHaveProperty("openedTabs");
  });

  it("answers a script that returns nothing, and says so when an answer can't be sent", async () => {
    const encode = Schema.encodeUnknownSync(PreviewAutomationResponseSchema);
    const sent: unknown[] = [];
    // Sending encodes the answer first, as the connection does.
    const respond = async (response: PreviewAutomationResponse) => {
      sent.push(encode(response));
    };
    const handle = handlerFor({ previewEvaluate: () => Promise.resolve(undefined) as never });

    await sendPreviewAnswer(respond, await handle(request("evaluate", { expression: "go()" })));
    expect(sent).toEqual([{ requestId: "r1", result: { result: null } }]);

    await sendPreviewAnswer(respond, { requestId: "r2", result: { result: undefined } as never });
    expect(sent[1]).toEqual({
      requestId: "r2",
      error: expect.stringContaining("could not be sent back"),
    });
  });

  it("strips Electron's wrapper off a main-process failure", async () => {
    // Electron prefixes anything thrown across IPC, which buries the sentence
    // the agent actually needs under something that reads like a broken tool.
    const handle = handlerFor({
      previewClick: () => Promise.resolve({ x: 1, y: 1 }),
      previewType: () =>
        Promise.reject(
          new Error(
            "Error invoking remote method 'desktop:preview-type': Error: target is not editable",
          ),
        ),
    });

    const response = await handle(request("type", { target: { ref: 1 }, text: "hi" }));

    expect(response.error).toBe("target is not editable");
  });

  it("sends an agent's keys only while the page holds the keyboard", async () => {
    // Chromium delivers a page's keystrokes to whatever has focus in the
    // window, so keys sent outside the hand-off land in the app instead.
    const events: string[] = [];
    let holding = false;
    const handle = createPreviewAutomationHandler(
      {
        previewClick: async (input: { target: unknown }) => {
          events.push(`click ${JSON.stringify(input.target)} holding=${holding}`);
          return { x: 1, y: 1 };
        },
        previewType: async (input: { target?: unknown; text: string; controlEpoch?: number }) => {
          events.push(
            `type ${input.text} target=${"target" in input} epoch=${input.controlEpoch} holding=${holding}`,
          );
        },
        previewPress: async (input: { key: string; controlEpoch?: number }) => {
          events.push(`press ${input.key} epoch=${input.controlEpoch} holding=${holding}`);
        },
        previewStatus: () =>
          Promise.resolve({ url: "http://x/", title: "X", loading: false, controlEpoch: 3 }),
      } as unknown as DesktopBridge,
      () => ({
        webContentsId: 42,
        navigate: () => Promise.resolve(),
        viewport: () => ({ width: 800, height: 600 }),
        setViewport: () => {},
        onAgentPoint: () => {},
        tabs: () => [],
        selectTab: () => {},
        onAgentActivity: () => {},
        withKeyboard: async (send) => {
          holding = true;
          try {
            return await send();
          } finally {
            holding = false;
          }
        },
      }),
    );

    await handle(request("type", { target: { ref: "e1" }, text: "reviewer", submit: true }));
    await handle(request("press", { key: "Enter" }));

    // The keys carry the epoch from before the click, so the desktop stops
    // them if the user takes the page over in between.
    expect(events).toEqual([
      'click {"ref":"e1"} holding=false',
      "type reviewer target=false epoch=3 holding=true",
      "press Enter epoch=3 holding=true",
    ]);
  });

  it("names the user taking over as the reason an action failed", async () => {
    let epoch = 3;
    let takenOver = false;
    const handle = createPreviewAutomationHandler(
      {
        previewPress: async () => {
          epoch += 1;
          throw new Error("the user took control of this tab, so nothing was typed; try again");
        },
        previewStatus: () =>
          Promise.resolve({ url: "http://x/", title: "X", loading: false, controlEpoch: epoch }),
      } as unknown as DesktopBridge,
      () => ({
        webContentsId: 42,
        navigate: () => Promise.resolve(),
        viewport: () => ({ width: 800, height: 600 }),
        setViewport: () => {},
        onAgentPoint: () => {},
        tabs: () => [],
        selectTab: () => {},
        onAgentActivity: () => {},
        onUserTakeover: () => {
          takenOver = true;
        },
      }),
    );

    const response = await handle(request("press", { key: "Enter" }));

    expect(response.error).toContain("user took control");
    expect(takenOver).toBe(true);
  });

  it("reports unread dialogs once at the agent-response boundary without losing them on failed calls", async () => {
    const dialogs: Array<{
      seq: number;
      type: "alert" | "confirm" | "prompt" | "beforeunload";
      message: string;
      accepted: boolean;
    }> = [];
    let shouldFailEval = true;
    const handle = handlerFor({
      previewStatus: async () => ({
        webContentsId: 42,
        url: "http://localhost:3000",
        title: "App",
        loading: false,
        attached: true,
        controlEpoch: 0,
        console: [],
        networkFailures: [],
        ...(dialogs.length === 0 ? {} : { dialogs: [...dialogs] }),
      }),
      previewEvaluate: async () => {
        if (shouldFailEval) {
          dialogs.push({ seq: 1, type: "alert", message: "Before throw", accepted: true });
          throw new Error("boom");
        }
        dialogs.push({ seq: 2, type: "confirm", message: "Replace save?", accepted: false });
        return "ok";
      },
      previewSetDialogResponse: async () => {},
    });

    // A failed evaluate must not swallow the alert it triggered before throwing.
    const failed = await handle(request("evaluate", { expression: "boom()" }));
    expect(failed.error).toContain("boom");

    shouldFailEval = false;
    const succeeded = await handle(request("evaluate", { expression: "ok()" }));
    expect(succeeded.result).toEqual({
      result: "ok",
      dialogs: [
        { type: "alert", message: "Before throw", accepted: true },
        { type: "confirm", message: "Replace save?", accepted: false },
      ],
    });

    // Subsequent status reads do not re-emit already reported dialogs.
    const next = await handle(request("status"));
    expect(next.result).not.toHaveProperty("dialogs");
  });

  it("checks site approval and expectedUrl before navigating history back/forward", async () => {
    const events: string[] = [];
    let backUrl: string | null = "https://example.com/settings";
    const handle = createPreviewAutomationHandler(
      {
        previewStatus: async () => ({
          webContentsId: 42,
          url: "http://localhost:3000",
          title: "App",
          loading: false,
          attached: true,
          controlEpoch: 0,
          console: [],
          networkFailures: [],
        }),
        previewHistoryInfo: async () => ({ backUrl, forwardUrl: null }),
        previewHistoryNavigate: async (input: { action: string; expectedUrl?: string }) => {
          events.push(`go:${input.action}:${input.expectedUrl ?? ""}`);
        },
        previewSetNavigationScope: async (input: { active: boolean }) => {
          events.push(`scope:${input.active}`);
        },
      } as unknown as DesktopBridge,
      () => ({
        tabId: "tab-1",
        webContentsId: 42,
        navigate: () => Promise.resolve(),
        authorizeUrl: async (url) => {
          events.push(`auth:${url}`);
        },
        viewport: () => ({ width: 800, height: 600 }),
        setViewport: () => {},
        onAgentPoint: () => {},
        tabs: () => [],
        selectTab: () => {},
        onAgentActivity: () => {},
      }),
    );

    const res = await handle(request("history", { action: "back" }));
    expect(res.error).toBeUndefined();
    expect(events).toEqual([
      "auth:https://example.com/settings",
      "scope:true",
      "go:back:https://example.com/settings",
      "scope:false",
    ]);

    // When no back entry exists, refuse immediately.
    backUrl = null;
    const missing = await handle(request("history", { action: "back" }));
    expect(missing.error).toContain("no previous page");
  });

  it("re-authorizes if history shifts while waiting for user approval", async () => {
    let calls = 0;
    const authorized: string[] = [];
    const navigated: string[] = [];
    const handle = createPreviewAutomationHandler(
      {
        previewStatus: async () => ({
          webContentsId: 42,
          url: "http://localhost:3000",
          title: "App",
          loading: false,
          attached: true,
          controlEpoch: 0,
          console: [],
          networkFailures: [],
        }),
        previewHistoryInfo: async () => {
          calls += 1;
          return {
            backUrl: calls === 1 ? "https://first.example" : "https://second.example",
            forwardUrl: null,
          };
        },
        previewHistoryNavigate: async (input: { expectedUrl?: string }) => {
          navigated.push(input.expectedUrl ?? "");
        },
      } as unknown as DesktopBridge,
      () => ({
        tabId: "tab-1",
        webContentsId: 42,
        navigate: () => Promise.resolve(),
        authorizeUrl: async (url) => {
          authorized.push(url);
        },
        viewport: () => ({ width: 800, height: 600 }),
        setViewport: () => {},
        onAgentPoint: () => {},
        tabs: () => [],
        selectTab: () => {},
        onAgentActivity: () => {},
      }),
    );

    const res = await handle(request("history", { action: "back" }));
    expect(res.error).toBeUndefined();
    expect(authorized).toEqual(["https://first.example", "https://second.example"]);
    expect(navigated).toEqual(["https://second.example"]);
  });

  it("refuses upload requests on non-machineLocal hosts before calling the desktop bridge", async () => {
    let called = false;
    const handle = createPreviewAutomationHandler(
      {
        previewStatus: async () => ({
          webContentsId: 42,
          url: "http://localhost:3000",
          title: "App",
          loading: false,
          attached: true,
          controlEpoch: 0,
          console: [],
          networkFailures: [],
        }),
        previewUpload: async () => {
          called = true;
        },
      } as unknown as DesktopBridge,
      () => ({
        tabId: "tab-1",
        webContentsId: 42,
        navigate: () => Promise.resolve(),
        viewport: () => ({ width: 800, height: 600 }),
        setViewport: () => {},
        onAgentPoint: () => {},
        tabs: () => [],
        selectTab: () => {},
        onAgentActivity: () => {},
      }),
      undefined,
      { allowUpload: false },
    );

    const response = await handle(
      request("upload", { target: { selector: "input[type=file]" }, files: ["/etc/hosts"] }),
    );
    expect(response.error).toContain("same computer");
    expect(called).toBe(false);
  });

  it("budgets the full UTF-8 snapshot JSON envelope (including unread dialogs) under the broker limit", async () => {
    const hugeLines = Array.from({ length: 25_000 }, (_, i) => `- row ${i} 😀 payload`).join("\n");
    const dialogs = Array.from({ length: 30 }, (_, i) => ({
      seq: i + 1,
      type: "alert" as const,
      message: `dialog-${i}-${"m".repeat(1900)}`,
      accepted: true,
    }));
    const handle = handlerFor({
      previewSnapshot: async () => ({
        webContentsId: 42,
        url: "http://localhost:3000",
        title: "Huge",
        loading: false,
        attached: true,
        controlEpoch: 0,
        page: hugeLines,
        console: Array.from({ length: 50 }, (_, i) => ({
          level: "error",
          text: `err-${i}-${"a".repeat(1500)}`,
          at: "2026-01-01T00:00:00.000Z",
        })),
        networkFailures: [],
        dialogs,
      }),
    });

    const response = await handle(request("snapshot", { selector: "main" }));
    expect(response.error).toBeUndefined();
    const result = response.result as {
      page: string;
      truncated?: boolean;
      console: unknown[];
      dialogs?: unknown[];
    };
    expect(result.truncated).toBe(true);
    expect(result.console.length).toBeLessThanOrEqual(30);
    expect(result.dialogs).toHaveLength(30);
    const bytes = new TextEncoder().encode(JSON.stringify(result)).byteLength;
    expect(bytes).toBeLessThanOrEqual(490_000);
  });

  it("never lets request input override the authoritative guest webContentsId", async () => {
    const seen: unknown[] = [];
    const handle = handlerFor({
      previewClick: (input) => {
        seen.push(input);
        return Promise.resolve({ x: 5, y: 6 });
      },
      previewStatus: () =>
        Promise.resolve({ url: "http://x/", title: "X", loading: false, controlEpoch: 0 }) as never,
    });

    const response = await handle(
      request("click", { target: { ref: "e1" }, webContentsId: 999_999 } as never),
    );
    expect(response.error).toBeUndefined();
    expect(seen).toEqual([{ target: { ref: "e1" }, controlEpoch: 0, webContentsId: 42 }]);
  });

  it("isolates unread dialog cursors and armed dialog responses per agent on a shared tab", async () => {
    const dialogCalls: Array<{
      webContentsId: number;
      accept: boolean;
      promptText?: string;
      clear?: boolean;
    }> = [];
    const dialogs: Array<{
      seq: number;
      type: "alert";
      message: string;
      accepted: boolean;
    }> = [];
    const handle = handlerFor({
      previewSetDialogResponse: (input) => {
        dialogCalls.push(input);
        return Promise.resolve();
      },
      previewClick: () => Promise.resolve({ x: 1, y: 2 }),
      previewStatus: () =>
        Promise.resolve({
          url: "http://x/",
          title: "X",
          loading: false,
          controlEpoch: 0,
          dialogs: [...dialogs],
        }) as never,
    });

    // Agent A arms a prompt answer before any dialog fires.
    const armA = await handle({
      requestId: "r-arm-a",
      agentId: "agent-a",
      operation: "dialog",
      input: { accept: true, promptText: "yes-from-a" },
    });
    expect(armA.error).toBeUndefined();
    expect(dialogCalls).toEqual([{ webContentsId: 42, accept: true, promptText: "yes-from-a" }]);

    // A dialog now appears on the shared tab.
    dialogs.push({ seq: 1, type: "alert", message: "Saved", accepted: true });

    // Agent B clicks the same tab: Agent A's armed response must be paused/cleared first,
    // and Agent B sees dialog seq 1.
    const clickB = await handle({
      requestId: "r-click-b",
      agentId: "agent-b",
      operation: "click",
      input: { target: { ref: "e1" } },
    });
    expect(clickB.error).toBeUndefined();
    expect(clickB.result).toMatchObject({
      dialogs: [{ type: "alert", message: "Saved", accepted: true }],
    });
    expect(dialogCalls[1]).toEqual({ webContentsId: 42, accept: false, clear: true });

    // Agent A clicks next: Agent A's armed answer is re-armed before acting, AND Agent A
    // still receives dialog seq 1 because Agent B did not consume Agent A's unread cursor.
    const clickA = await handle({
      requestId: "r-click-a",
      agentId: "agent-a",
      operation: "click",
      input: { target: { ref: "e2" } },
    });
    expect(clickA.error).toBeUndefined();
    expect(clickA.result).toMatchObject({
      dialogs: [{ type: "alert", message: "Saved", accepted: true }],
    });
    expect(dialogCalls[2]).toEqual({
      webContentsId: 42,
      accept: true,
      promptText: "yes-from-a",
    });

    // A subsequent action by Agent A does not repeat seq 1.
    const clickA2 = await handle({
      requestId: "r-click-a2",
      agentId: "agent-a",
      operation: "click",
      input: { target: { ref: "e3" } },
    });
    expect(clickA2.error).toBeUndefined();
    expect((clickA2.result as { dialogs?: unknown }).dialogs).toBeUndefined();
  });

  it("keeps armed dialog ownership across waitFor and discards paused approvals after user takeover", async () => {
    const dialogCalls: Array<{
      webContentsId: number;
      accept: boolean;
      promptText?: string;
      clear?: boolean;
    }> = [];
    let controlEpoch = 1;
    const handle = handlerFor({
      previewSetDialogResponse: (input) => {
        dialogCalls.push(input);
        return Promise.resolve();
      },
      previewWaitFor: () => Promise.resolve(),
      previewClick: () => Promise.resolve({ x: 1, y: 2 }),
      previewStatus: () =>
        Promise.resolve({
          url: "http://x/",
          title: "X",
          loading: false,
          controlEpoch,
        }) as never,
    });

    // Agent A arms a prompt answer at controlEpoch=1, then calls waitFor.
    await handle({
      requestId: "r-arm",
      agentId: "agent-a",
      operation: "dialog",
      input: { accept: true, promptText: "from-a" },
    });
    await handle({
      requestId: "r-wait",
      agentId: "agent-a",
      operation: "waitFor",
      input: { text: "Ready" },
    });

    // Agent B clicks: waitFor must NOT have cleared A's ownership, so B pauses A's armed dialog.
    await handle({
      requestId: "r-b-click",
      agentId: "agent-b",
      operation: "click",
      input: { target: { ref: "e1" } },
    });
    expect(dialogCalls).toEqual([
      { webContentsId: 42, accept: true, promptText: "from-a" },
      { webContentsId: 42, accept: false, clear: true },
    ]);

    // Human interacts with the tab (bumping controlEpoch) before Agent A returns.
    controlEpoch = 2;

    // Agent A returns and clicks: its stale approval must NOT be reinstalled.
    await handle({
      requestId: "r-a-click",
      agentId: "agent-a",
      operation: "click",
      input: { target: { ref: "e2" } },
    });
    expect(dialogCalls).toHaveLength(2);
  });

  it("navigates to the tab's stored URL when history reload runs on an about:blank guest", async () => {
    const navigated: string[] = [];
    const historyReloads: unknown[] = [];
    let guestUrl = "about:blank";
    const handle = createPreviewAutomationHandler(
      {
        previewStatus: async () => ({
          webContentsId: 42,
          url: guestUrl,
          title: "",
          loading: false,
          attached: true,
          controlEpoch: 1,
          console: [],
          networkFailures: [],
        }),
        previewSetNavigationScope: async () => {},
        previewHistoryNavigate: async (input: unknown) => {
          historyReloads.push(input);
        },
      } as never,
      () => ({
        tabId: "tab-1",
        webContentsId: 42,
        navigate: async (url: string) => {
          navigated.push(url);
          guestUrl = url;
        },
        viewport: () => ({ width: 800, height: 600 }),
        setViewport: () => {},
        onAgentPoint: () => {},
        tabs: () => [
          {
            id: "tab-1",
            title: "Supabase",
            url: "https://supabase.com/dashboard/project/demo",
            active: true,
            agent: false,
          },
        ],
        selectTab: () => {},
        onAgentActivity: () => {},
      }),
    );

    const first = await handle(request("history", { action: "reload" }));
    expect(first?.error).toBeUndefined();
    expect(navigated).toEqual(["https://supabase.com/dashboard/project/demo"]);
    expect(historyReloads).toEqual([]);

    const second = await handle(request("history", { action: "reload", ignoreCache: true }));
    expect(second?.error).toBeUndefined();
    expect(historyReloads).toEqual([{ webContentsId: 42, action: "reload", ignoreCache: true }]);
  });
});
