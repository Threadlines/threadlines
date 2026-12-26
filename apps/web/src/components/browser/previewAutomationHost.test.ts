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
  supportedPreviewAutomationFeatures,
  supportedPreviewAutomationOperations,
  type AgentActivity,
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
  it("advertises recording only to compatible servers with a capture bridge", () => {
    const bridge = { previewClip: async () => "" };
    expect(supportedPreviewAutomationOperations({ bridge })).not.toContain("recordingStart");
    expect(supportedPreviewAutomationOperations({ browserRecording: true })).not.toContain(
      "recordingStart",
    );
    expect(supportedPreviewAutomationOperations({ browserRecording: true, bridge })).toEqual(
      expect.arrayContaining(["recordingStart", "recordingStop", "recordingRead"]),
    );
  });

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

  it("serializes actions that target the same browser tab", async () => {
    let calls = 0;
    let active = 0;
    let maxActive = 0;
    let releaseFirst = () => {};
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const handle = handlerFor({
      previewClick: async () => {
        calls += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (calls === 1) await firstGate;
        active -= 1;
        return { x: 10, y: 20 };
      },
      previewStatus: () =>
        Promise.resolve({ url: "http://x/", title: "X", loading: false, controlEpoch: 0 }) as never,
    });

    const first = handle(request("click", { target: { ref: "e1" } }));
    const second = handle(request("click", { target: { ref: "e2" } }));
    // A full turn of the event loop: long enough for both to reach the page if
    // nothing held the second back.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(1);
    releaseFirst();
    await Promise.all([first, second]);

    expect(calls).toBe(2);
    expect(maxActive).toBe(1);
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

  it("sends the operation's input to the bridge along with the tab it acts on", async () => {
    const seen: unknown[] = [];
    const handle = handlerFor({
      previewClick: (input) => {
        seen.push(input);
        return Promise.resolve({ x: 10, y: 20 });
      },
      previewStatus: () =>
        Promise.resolve({ url: "http://x/", title: "X", loading: false }) as never,
    });

    const response = await handle(request("click", { target: { ref: 7 } }));

    // The tab is the host's business, not the agent's: it never names one.
    expect(seen).toEqual([{ webContentsId: 42, target: { ref: 7 } }]);
    // An action answers with where the page ended up. Returning nothing failed
    // MCP validation, which showed a successful click to the agent as an error
    // and invited a retry -- and a retried click clicks twice.
    expect(response.error).toBeUndefined();
    expect(response.result).toMatchObject({
      url: "http://x/",
      title: "X",
      loading: false,
      width: 800,
      height: 600,
    });
  });

  it("reports where a click landed so the panel can show it happening", async () => {
    // Without this an agent changes the page with nothing to say it was the
    // agent, and "did the click land?" has no answer but another snapshot.
    const points: unknown[] = [];
    const handle = createPreviewAutomationHandler(
      {
        previewClick: () => Promise.resolve({ x: 120, y: 48 }),
        previewStatus: () => Promise.resolve({ url: "http://x/", title: "X", loading: false }),
      } as unknown as DesktopBridge,
      () => ({
        webContentsId: 42,
        navigate: () => Promise.resolve(),
        viewport: () => ({ width: 800, height: 600 }),
        setViewport: () => {},
        onAgentPoint: (point) => points.push(point),
        tabs: () => [],
        selectTab: () => {},
        onAgentActivity: () => {},
      }),
    );

    await handle(request("click", { target: { ref: 1 } }));

    expect(points).toEqual([{ x: 120, y: 48 }]);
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

  it("reports both ends of a drag, so the pointer can replay the gesture", async () => {
    // Only the destination would show where the drag finished and lose the
    // drag, which is the part a watching user cannot otherwise see.
    const points: unknown[] = [];
    const activity: Array<string | null> = [];
    const handle = createPreviewAutomationHandler(
      {
        previewDrag: () => Promise.resolve({ from: { x: 10, y: 20 }, to: { x: 90, y: 20 } }),
        previewStatus: () => Promise.resolve({ url: "http://x/", title: "X", loading: false }),
      } as unknown as DesktopBridge,
      () => ({
        webContentsId: 42,
        navigate: () => Promise.resolve(),
        viewport: () => ({ width: 800, height: 600 }),
        setViewport: () => {},
        onAgentPoint: (point) => points.push(point),
        tabs: () => [],
        selectTab: () => {},
        onAgentActivity: (entry) => activity.push(entry.detail),
      }),
    );

    await handle(request("drag", { from: { text: "Sign in" }, to: { text: "fixture" } }));

    expect(points).toEqual([{ x: 90, y: 20, from: { x: 10, y: 20 } }]);
    // "dragged" on its own says nothing about what moved.
    expect(activity.at(-1)).toBe('"Sign in" \u2192 "fixture"');
  });

  it("names a coordinate target by its coordinates", async () => {
    // A drag between two points has no element to name, and an activity line
    // reading "dragged" with nothing after it is the same as no line at all.
    const seen: AgentActivity[] = [];
    const handle = createPreviewAutomationHandler(
      {
        previewDrag: () => Promise.resolve({ x: 300, y: 120 }),
        previewStatus: () => Promise.resolve({ url: "http://x/", title: "X", loading: false }),
      } as unknown as DesktopBridge,
      () => ({
        webContentsId: 42,
        navigate: () => Promise.resolve(),
        viewport: () => ({ width: 800, height: 600 }),
        setViewport: () => {},
        onAgentPoint: () => {},
        onAgentActivity: (activity) => seen.push(activity),
        tabs: () => [],
        selectTab: () => {},
      }),
    );

    await handle(
      request("drag", { from: { point: { x: 120.4, y: 60 } }, to: { point: { x: 300, y: 60 } } }),
    );

    expect(seen[0]?.detail).toBe("120, 60 \u2192 300, 60");
  });

  it("records an agent resize on the tab and answers with the size it asked for", async () => {
    // Told to the guest alone, the page rendered at the new width inside a
    // frame that still filled the panel, so it came out cropped -- and the
    // answer reported the panel's size, so the agent read its resize as having
    // done nothing and asked again.
    const applied: unknown[] = [];
    const seen: AgentActivity[] = [];
    let fixed: { width: number | null; height: number | null } = { width: null, height: null };
    const handle = createPreviewAutomationHandler(
      {
        previewSetViewport: (input: unknown) => {
          applied.push(input);
          return Promise.resolve();
        },
        previewStatus: () => Promise.resolve({ url: "http://x/", title: "X", loading: false }),
      } as unknown as DesktopBridge,
      () => ({
        webContentsId: 42,
        navigate: () => Promise.resolve(),
        viewport: () =>
          fixed.width !== null && fixed.height !== null
            ? { width: fixed.width, height: fixed.height }
            : { width: 800, height: 600 },
        setViewport: (viewport) => {
          fixed = viewport;
        },
        onAgentPoint: () => {},
        onAgentActivity: (activity) => seen.push(activity),
        tabs: () => [],
        selectTab: () => {},
      }),
    );

    const response = await handle(request("resize", { width: 1280, height: 800 }));

    expect(applied).toEqual([{ webContentsId: 42, width: 1280, height: 800 }]);
    expect(fixed).toEqual({ width: 1280, height: 800 });
    expect(response.result).toMatchObject({ width: 1280, height: 800 });
    expect(seen.at(-1)?.detail).toBe("1280\u00d7800");
  });

  it("reports every tab, marking the user's and its own", async () => {
    // The agent pins itself to a tab. Without a way to see the others it
    // reports on the one it is pinned to and states that nothing else is open,
    // which is what it did when a second tab was the one being asked about.
    const handle = createPreviewAutomationHandler(
      {
        previewStatus: () => Promise.resolve({ url: "http://x/", title: "X", loading: false }),
      } as unknown as DesktopBridge,
      () => ({
        webContentsId: 42,
        navigate: () => Promise.resolve(),
        viewport: () => ({ width: 800, height: 600 }),
        setViewport: () => {},
        onAgentPoint: () => {},
        onAgentActivity: () => {},
        selectTab: () => {},
        tabs: () => [
          {
            id: "tab-fixture",
            title: "Fixture",
            url: "http://localhost:18821/",
            active: false,
            agent: true,
          },
          {
            id: "tab-manuals",
            title: "Manuals",
            url: "https://example.com/",
            active: true,
            agent: false,
          },
        ],
      }),
    );

    const response = await handle(request("tabs", {}));

    expect(response.result).toEqual({
      panelOpen: true,
      tabs: [
        {
          id: "tab-fixture",
          title: "Fixture",
          url: "http://localhost:18821/",
          active: false,
          agent: true,
        },
        {
          id: "tab-manuals",
          title: "Manuals",
          url: "https://example.com/",
          active: true,
          agent: false,
        },
      ],
    });
  });

  it("reports the closed page and whether cleanup closed the panel", async () => {
    let open = true;
    let tabs = [
      {
        id: "tab-agent",
        title: "Manual",
        url: "https://example.com/manual",
        active: true,
        agent: true,
      },
    ];
    const handle = createPreviewAutomationHandler({} as DesktopBridge, () => ({
      tabId: "tab-agent",
      webContentsId: 42,
      navigate: () => Promise.resolve(),
      viewport: () => ({ width: 800, height: 600 }),
      setViewport: () => {},
      onAgentPoint: () => {},
      onAgentActivity: () => {},
      selectTab: () => {},
      tabs: () => tabs,
      panelOpen: () => open,
      closeTab: async () => {
        tabs = [];
        open = false;
        return {
          id: "tab-agent",
          title: "Manual",
          url: "https://example.com/manual",
        };
      },
    }));

    const response = await handle(request("closeTab"));

    expect(response.result).toEqual({
      tabs: [],
      panelOpen: false,
      closedTab: {
        id: "tab-agent",
        title: "Manual",
        url: "https://example.com/manual",
      },
    });
  });

  it("wraps an evaluate result so an array is not a validation failure", async () => {
    // The expression has already run by the time the result is checked, so a
    // bare array used to \"fail\" after mutating the page.
    const handle = handlerFor({ previewEvaluate: () => Promise.resolve([1, 2, 3]) as never });

    const response = await handle(request("evaluate", { expression: "[1,2,3]" }));

    expect(response.result).toEqual({ result: [1, 2, 3] });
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

  it("asks for a picture sized for the agent, and says what kind of image it is", async () => {
    const asked: unknown[] = [];
    const handle = handlerFor({
      previewScreenshot: (input) => {
        asked.push(input);
        return Promise.resolve({
          dataUrl: "data:image/jpeg;base64,/9j/4AAQ",
          width: 2560,
          height: 1440,
          scale: 0.75,
        });
      },
    });

    const response = await handle(request("screenshot"));

    expect(asked).toEqual([{ webContentsId: 42, forAgent: true }]);
    // A JPEG labelled as PNG is a picture the model cannot open.
    expect(response.result).toEqual({
      data: "/9j/4AAQ",
      width: 2560,
      height: 1440,
      mimeType: "image/jpeg",
      scale: 0.75,
    });
  });

  it("lets the picture be a JPEG only when the server can say it is one", async () => {
    // An older server labels every screenshot PNG, and a model refuses a JPEG
    // called a PNG; above, with no word from the server, no JPEG was asked for.
    const asked: unknown[] = [];
    const handle = createPreviewAutomationHandler(
      {
        previewScreenshot: (input: unknown) => {
          asked.push(input);
          return Promise.resolve({
            dataUrl: "data:image/png;base64,iVBO",
            width: 800,
            height: 600,
          });
        },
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
        screenshotsMayBeJpeg: true,
      }),
    );

    await handle(request("screenshot"));

    expect(asked).toEqual([{ webContentsId: 42, forAgent: true, jpeg: true }]);
  });

  it("says what it is doing in words, before and after", async () => {
    // The line under the toolbar is the only thing that distinguishes an agent
    // working from a page misbehaving on its own.
    const seen: AgentActivity[] = [];
    const handle = createPreviewAutomationHandler(
      {
        previewClick: () => Promise.resolve({ x: 1, y: 2 }),
        previewStatus: () => Promise.resolve({ url: "http://x/", title: "X", loading: false }),
      } as unknown as DesktopBridge,
      () => ({
        webContentsId: 42,
        navigate: () => Promise.resolve(),
        viewport: () => ({ width: 800, height: 600 }),
        setViewport: () => {},
        onAgentPoint: () => {},
        tabs: () => [],
        selectTab: () => {},
        onAgentActivity: (activity) => seen.push(activity),
      }),
    );

    await handle(request("click", { target: { text: "Sign in" } }));

    // A verb and the thing's own words, not a tool name and a selector.
    expect(seen.map((a) => `${a.phase}: ${a.verb} ${a.detail}`)).toEqual([
      'running: clicked "Sign in"',
      'done: clicked "Sign in"',
    ]);
  });

  it("stops saying it is working when the action fails", async () => {
    // A line left mid-sentence would claim an action never finished.
    const seen: AgentActivity[] = [];
    const handle = createPreviewAutomationHandler(
      {
        previewClick: () => Promise.reject(new Error("no element matched")),
      } as unknown as DesktopBridge,
      () => ({
        webContentsId: 42,
        navigate: () => Promise.resolve(),
        viewport: () => ({ width: 800, height: 600 }),
        setViewport: () => {},
        onAgentPoint: () => {},
        tabs: () => [],
        selectTab: () => {},
        onAgentActivity: (activity) => seen.push(activity),
      }),
    );

    await handle(request("click", { target: { ref: "e3" } }));

    expect(seen.at(-1)?.phase).toBe("done");
  });

  it("answers with the failure instead of rejecting", async () => {
    // A rejection would leave the broker waiting out its whole timeout for
    // something already known, and the agent needs the reason to pick its next
    // move -- a bad selector means re-snapshot, not give up.
    const handle = handlerFor({
      previewClick: () => Promise.reject(new Error('no element matches selector ".gone"')),
    });

    const response = await handle(request("click", { target: { selector: ".gone" } }));

    expect(response.error).toBe('no element matches selector ".gone"');
    expect(response.requestId).toBe("r1");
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

  it("answers instead of rejecting when the target itself cannot be read", async () => {
    // `getWebContentsId` throws until the webview attaches, and a throw out of
    // the handler was the one failure the broker could not see: it waited out
    // its whole timeout on a request the host already knew was unanswerable.
    const handle = createPreviewAutomationHandler({} as DesktopBridge, () => {
      throw new Error("The WebView must be attached to the DOM");
    });

    const response = await handle(request("status"));

    expect(response.error).toContain("attached to the DOM");
    expect(response.requestId).toBe("r1");
  });

  it("says so when the panel is open but has no page", async () => {
    const handle = handlerFor(
      { previewSnapshot: () => Promise.reject(new Error("unreachable")) },
      null,
    );

    const response = await handle(request("snapshot"));

    expect(response.error).toContain("no page loaded");
  });

  it("reports an operation this build cannot perform rather than hanging", async () => {
    // The bridge and the advertised operation list are built from the same
    // contract, so a gap here means they drifted -- which should be a loud
    // answer, not a twenty second silence.
    const handle = handlerFor({});

    const response = await handle(request("press", { key: "Enter" }));

    expect(response.error).toContain("cannot perform press");
  });

  it("gates advertising the dialog operation on both server capability and bridge support", () => {
    const withBridge = { previewSetDialogResponse: () => Promise.resolve() };
    expect(
      supportedPreviewAutomationOperations({ browserDialogs: false, bridge: withBridge }),
    ).not.toContain("dialog");
    expect(
      supportedPreviewAutomationOperations({ browserDialogs: true, bridge: {} }),
    ).not.toContain("dialog");
    expect(
      supportedPreviewAutomationOperations({ browserDialogs: true, bridge: withBridge }),
    ).toContain("dialog");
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

  it("forwards dialog responses and wraps navigate in previewSetNavigationScope", async () => {
    const calls: string[] = [];
    const handle = handlerFor(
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
        previewSetDialogResponse: async (input) => {
          calls.push(`dialog:${input.accept}:${input.promptText ?? ""}`);
        },
        previewSetNavigationScope: async (input) => {
          calls.push(`nav:${input.active}`);
        },
      },
      42,
      async (url) => {
        calls.push(`load:${url}`);
      },
    );

    const dialogResp = await handle(request("dialog", { accept: true, promptText: "Level 13" }));
    expect(dialogResp.error).toBeUndefined();

    const navResp = await handle(request("navigate", { url: "http://localhost:3000/test" }));
    expect(navResp.error).toBeUndefined();

    expect(calls).toEqual([
      "dialog:true:Level 13",
      "nav:true",
      "load:http://localhost:3000/test",
      "nav:false",
    ]);
  });

  it("gates extended operations and features on both server capability and desktop bridge", () => {
    const fullBridge = {
      previewSetDialogResponse: () => Promise.resolve(),
      previewHistoryInfo: () => Promise.resolve({ backUrl: null, forwardUrl: null }),
      previewHistoryNavigate: () => Promise.resolve(),
      previewSelect: () => Promise.resolve(),
      previewUpload: () => Promise.resolve(),
      previewDiagnostics: () =>
        Promise.resolve({ attached: true, capturingBodies: false, console: [], requests: [] }),
    };

    expect(
      supportedPreviewAutomationOperations({
        browserExtendedAutomation: false,
        bridge: fullBridge,
      }),
    ).not.toContain("history");
    expect(
      supportedPreviewAutomationOperations({
        browserExtendedAutomation: true,
        bridge: {},
      }),
    ).not.toContain("network");

    const remoteOps = supportedPreviewAutomationOperations({
      browserDialogs: true,
      browserExtendedAutomation: true,
      machineLocal: false,
      bridge: fullBridge,
    });
    expect(remoteOps).toEqual(
      expect.arrayContaining(["dialog", "history", "select", "console", "network"]),
    );
    expect(remoteOps).not.toContain("upload");

    const localOps = supportedPreviewAutomationOperations({
      browserDialogs: true,
      browserExtendedAutomation: true,
      machineLocal: true,
      bridge: fullBridge,
    });
    expect(localOps).toContain("upload");

    expect(
      supportedPreviewAutomationFeatures({
        browserExtendedAutomation: true,
        bridge: fullBridge,
      }),
    ).toContain("extendedAutomation");
    expect(
      supportedPreviewAutomationFeatures({
        browserExtendedAutomation: false,
        bridge: fullBridge,
      }),
    ).not.toContain("extendedAutomation");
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

  it("forwards mobile viewport, screenshot crop metadata, select, upload, console, and network", async () => {
    const seen: Record<string, unknown> = {};
    let storedViewport: {
      width: number | null;
      height: number | null;
      mobile?: boolean | undefined;
    } | null = null;
    const handle = createPreviewAutomationHandler(
      {
        previewStatus: async () => ({
          webContentsId: 42,
          url: "http://localhost:3000",
          title: "App",
          loading: false,
          attached: true,
          controlEpoch: 1,
          console: [],
          networkFailures: [],
        }),
        previewSetViewport: async (input: unknown) => {
          seen.viewport = input;
        },
        previewScreenshot: async (input: unknown) => {
          seen.screenshot = input;
          return {
            dataUrl: "data:image/png;base64,iVBO",
            width: 200,
            height: 100,
            originX: 40,
            originY: 80,
            coordinateSpace: "viewport" as const,
          };
        },
        previewSelect: async (input: unknown) => {
          seen.select = input;
        },
        previewUpload: async (input: unknown) => {
          seen.upload = input;
        },
        previewDiagnostics: async () => ({
          attached: true,
          capturingBodies: true,
          console: [
            { level: "info", text: "boot", at: "2026-01-01T00:00:00Z" },
            { level: "error", text: "boom", at: "2026-01-01T00:00:01Z" },
          ],
          requests: [
            {
              requestId: "req-1",
              method: "GET",
              url: "http://localhost:3000/api/ok",
              resourceType: "Fetch",
              status: 200,
              statusText: "OK",
              mimeType: "application/json",
              durationMs: 12,
              encodedBytes: 24,
              errorText: null,
              at: "2026-01-01T00:00:00Z",
              bodyAvailable: true,
            },
            {
              requestId: "req-2",
              method: "POST",
              url: "http://localhost:3000/api/fail",
              resourceType: "Fetch",
              status: 500,
              statusText: "Server Error",
              mimeType: "application/json",
              durationMs: 30,
              encodedBytes: 50,
              errorText: null,
              at: "2026-01-01T00:00:01Z",
              bodyAvailable: true,
            },
          ],
        }),
        previewDiagnosticsControl: async (input: unknown) => {
          seen.control = input;
        },
        previewNetworkBody: async (input: unknown) => {
          seen.body = input;
          return {
            ok: true as const,
            body: '{"error":"bad"}',
            truncated: false,
            mimeType: "application/json",
            bytes: 15,
          };
        },
      } as unknown as DesktopBridge,
      () => ({
        tabId: "tab-1",
        webContentsId: 42,
        navigate: () => Promise.resolve(),
        viewport: () => ({ width: 390, height: 844 }),
        setViewport: (vp) => {
          storedViewport = vp;
        },
        onAgentPoint: () => {},
        tabs: () => [],
        selectTab: () => {},
        onAgentActivity: () => {},
      }),
    );

    const resizeRes = await handle(request("resize", { width: 390, height: 844, mobile: true }));
    expect(resizeRes.error).toBeUndefined();
    expect(seen.viewport).toEqual({ webContentsId: 42, width: 390, height: 844, mobile: true });
    expect(storedViewport).toEqual({ width: 390, height: 844, mobile: true });

    const shotRes = await handle(request("screenshot", { target: { selector: ".card" } }));
    expect(shotRes.result).toMatchObject({
      width: 200,
      height: 100,
      originX: 40,
      originY: 80,
      coordinateSpace: "viewport",
    });

    const selectRes = await handle(
      request("select", { target: { selector: "select" }, values: ["us"] }),
    );
    expect(selectRes.error).toBeUndefined();
    expect(seen.select).toMatchObject({ webContentsId: 42, values: ["us"], controlEpoch: 1 });

    const uploadRes = await handle(
      request("upload", { target: { selector: "input[type=file]" }, files: ["/repo/a.txt"] }),
    );
    expect(uploadRes.error).toBeUndefined();
    expect(seen.upload).toMatchObject({
      webContentsId: 42,
      files: ["/repo/a.txt"],
      controlEpoch: 1,
    });

    const consoleRes = await handle(request("console", { level: "error", clear: true }));
    expect(consoleRes.result).toEqual({
      tabId: "tab-1",
      total: 1,
      entries: [{ level: "error", text: "boom", at: "2026-01-01T00:00:01Z" }],
    });
    expect(seen.control).toEqual({ webContentsId: 42, action: "clear-console" });

    const netRes = await handle(
      request("network", {
        failedOnly: true,
        requestId: "req-2",
        includeBody: true,
        captureBodies: true,
      }),
    );
    expect(netRes.result).toMatchObject({
      tabId: "tab-1",
      capturingBodies: true,
      total: 1,
      selectedBody: { body: '{"error":"bad"}', truncated: false, bytes: 15 },
    });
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
