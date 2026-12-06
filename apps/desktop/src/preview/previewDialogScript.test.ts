import vm from "node:vm";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  buildPreviewDialogScript,
  MAX_PREVIEW_DIALOG_MESSAGE_CHARS,
  MAX_PREVIEW_DIALOG_PROMPT_CHARS,
  parsePreviewDialogPayload,
  PREVIEW_DIALOG_BINDING,
} from "./previewDialogScript.ts";

const TEST_TOKEN = "test-secret-token";

interface MockWindow {
  window: MockWindow;
  top: MockWindow;
  frames: MockWindow[];
  alert: (message?: unknown) => void;
  confirm: (message?: unknown) => boolean;
  prompt: (message?: unknown, defaultPrompt?: unknown) => string | null;
  [key: string]: unknown;
  [key: symbol]: unknown;
}

function makeMockWindow(options?: {
  readonly top?: MockWindow;
  readonly binding?: (raw: string) => void;
}) {
  const nativeAlert = vi.fn();
  const nativeConfirm = vi.fn(() => true);
  const nativePrompt = vi.fn(() => "native");
  const win = {
    frames: [] as MockWindow[],
    alert: nativeAlert,
    confirm: nativeConfirm,
    prompt: nativePrompt,
  } as unknown as MockWindow;
  win.window = win;
  win.top = options?.top ?? win;
  if (options?.binding !== undefined) {
    win[PREVIEW_DIALOG_BINDING] = options.binding;
  }
  return { win, nativeAlert, nativeConfirm, nativePrompt };
}

function runScriptInWindow(win: MockWindow, source: string): void {
  vm.runInNewContext(source, win);
}

describe("parsePreviewDialogPayload", () => {
  it("parses alert, confirm, and prompt payloads", () => {
    expect(
      parsePreviewDialogPayload(
        JSON.stringify({
          type: "alert",
          message: "Saved",
          accepted: true,
          consumedArmed: false,
        }),
      ),
    ).toEqual({
      type: "alert",
      message: "Saved",
      accepted: true,
      consumedArmed: false,
    });

    expect(
      parsePreviewDialogPayload(
        JSON.stringify({
          type: "confirm",
          message: "Replace save?",
          accepted: true,
          consumedArmed: true,
        }),
      ),
    ).toEqual({
      type: "confirm",
      message: "Replace save?",
      accepted: true,
      consumedArmed: true,
    });

    expect(
      parsePreviewDialogPayload(
        JSON.stringify({
          type: "prompt",
          message: "Company name?",
          defaultPrompt: "Acme",
          accepted: true,
          promptText: "Level 13",
          consumedArmed: true,
        }),
      ),
    ).toEqual({
      type: "prompt",
      message: "Company name?",
      defaultPrompt: "Acme",
      accepted: true,
      promptText: "Level 13",
      consumedArmed: true,
    });
  });

  it("rejects malformed or unknown payloads and bounds long strings", () => {
    expect(parsePreviewDialogPayload("not json")).toBeNull();
    expect(
      parsePreviewDialogPayload(
        JSON.stringify({ type: "beforeunload", message: "", accepted: false }),
      ),
    ).toBeNull();

    const parsed = parsePreviewDialogPayload(
      JSON.stringify({
        type: "prompt",
        message: "x".repeat(MAX_PREVIEW_DIALOG_MESSAGE_CHARS + 50),
        defaultPrompt: "y".repeat(MAX_PREVIEW_DIALOG_PROMPT_CHARS + 50),
        accepted: true,
        promptText: "z".repeat(MAX_PREVIEW_DIALOG_PROMPT_CHARS + 50),
        consumedArmed: true,
      }),
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.message.length).toBe(MAX_PREVIEW_DIALOG_MESSAGE_CHARS);
    expect(parsed!.defaultPrompt!.length).toBe(MAX_PREVIEW_DIALOG_PROMPT_CHARS);
    expect(parsed!.promptText!.length).toBe(MAX_PREVIEW_DIALOG_PROMPT_CHARS);
  });
});

describe("buildPreviewDialogScript", () => {
  it("delegates to native dialogs when intercept is false", () => {
    const events: string[] = [];
    const { win, nativeAlert, nativeConfirm, nativePrompt } = makeMockWindow({
      binding: (raw) => events.push(raw),
    });
    runScriptInWindow(
      win,
      buildPreviewDialogScript({ token: TEST_TOKEN, intercept: false, armed: null }),
    );

    expect(win[PREVIEW_DIALOG_BINDING]).toBeUndefined();
    win.alert("hello");
    expect(win.confirm("sure?")).toBe(true);
    expect(win.prompt("name?", "default")).toBe("native");

    expect(nativeAlert).toHaveBeenCalledWith("hello");
    expect(nativeConfirm).toHaveBeenCalledWith("sure?");
    expect(nativePrompt).toHaveBeenCalledWith("name?", "default");
    expect(events).toEqual([]);
  });

  it("suppresses native dialogs and defaults confirm/prompt to dismiss when intercepted", () => {
    const events: string[] = [];
    const { win, nativeAlert, nativeConfirm, nativePrompt } = makeMockWindow({
      binding: (raw) => events.push(raw),
    });
    runScriptInWindow(
      win,
      buildPreviewDialogScript({ token: TEST_TOKEN, intercept: true, armed: null }),
    );

    expect(win.alert("notice")).toBeUndefined();
    expect(win.confirm("Replace save?")).toBe(false);
    expect(win.prompt("Enter code", "123")).toBeNull();

    expect(nativeAlert).not.toHaveBeenCalled();
    expect(nativeConfirm).not.toHaveBeenCalled();
    expect(nativePrompt).not.toHaveBeenCalled();
    expect(events.map((raw) => parsePreviewDialogPayload(raw))).toEqual([
      { type: "alert", message: "notice", accepted: true, consumedArmed: false },
      { type: "confirm", message: "Replace save?", accepted: false, consumedArmed: false },
      {
        type: "prompt",
        message: "Enter code",
        defaultPrompt: "123",
        accepted: false,
        consumedArmed: false,
      },
    ]);
  });

  it("consumes an armed answer at most once across alert, confirm, and same-origin iframes", () => {
    const events: string[] = [];
    const { win: topWin } = makeMockWindow({ binding: (raw) => events.push(raw) });
    const { win: childWin } = makeMockWindow({ top: topWin, binding: (raw) => events.push(raw) });
    topWin.frames.push(childWin);

    runScriptInWindow(
      topWin,
      buildPreviewDialogScript({ token: TEST_TOKEN, intercept: true, armed: { accept: true } }),
    );

    // alert() must not consume the armed response meant for confirm().
    topWin.alert("heads up");
    expect(topWin.confirm("first confirm")).toBe(true);
    // A second synchronous confirm in a same-origin child iframe must NOT reuse it.
    expect(childWin.confirm("second confirm")).toBe(false);

    expect(events.map((raw) => parsePreviewDialogPayload(raw))).toEqual([
      { type: "alert", message: "heads up", accepted: true, consumedArmed: false },
      { type: "confirm", message: "first confirm", accepted: true, consumedArmed: true },
      { type: "confirm", message: "second confirm", accepted: false, consumedArmed: false },
    ]);
  });

  it("supports promptText and idempotent config updates without double-wrapping", () => {
    const events: string[] = [];
    const { win, nativeConfirm } = makeMockWindow({ binding: (raw) => events.push(raw) });

    runScriptInWindow(
      win,
      buildPreviewDialogScript({
        token: TEST_TOKEN,
        intercept: true,
        armed: { accept: true, promptText: "Level 13" },
      }),
    );
    expect(win.prompt("Company?", "Default")).toBe("Level 13");
    expect(win.prompt("Second?", "Default")).toBeNull();

    // Update back to native mode and confirm native handler still runs once.
    runScriptInWindow(
      win,
      buildPreviewDialogScript({ token: TEST_TOKEN, intercept: false, armed: null }),
    );
    expect(win.confirm("Human click?")).toBe(true);
    expect(nativeConfirm).toHaveBeenCalledTimes(1);

    expect(events.map((raw) => parsePreviewDialogPayload(raw))).toEqual([
      {
        type: "prompt",
        message: "Company?",
        defaultPrompt: "Default",
        accepted: true,
        promptText: "Level 13",
        consumedArmed: true,
      },
      {
        type: "prompt",
        message: "Second?",
        defaultPrompt: "Default",
        accepted: false,
        consumedArmed: false,
      },
    ]);
  });

  it("queues dialogs fired before the binding attaches and flushes them once bound", () => {
    const events: string[] = [];
    const { win } = makeMockWindow();

    // Simulate a new document where addScriptToEvaluateOnNewDocument ran before Runtime.addBinding.
    runScriptInWindow(
      win,
      buildPreviewDialogScript({ token: TEST_TOKEN, intercept: true, armed: null }),
    );
    win.alert("Early alert");
    expect(win.confirm("Early confirm")).toBe(false);
    expect(events).toEqual([]);

    // Now Runtime.addBinding attaches and syncDialogInterceptor re-runs the script.
    win[PREVIEW_DIALOG_BINDING] = (raw: string) => events.push(raw);
    runScriptInWindow(
      win,
      buildPreviewDialogScript({ token: TEST_TOKEN, intercept: true, armed: null }),
    );

    expect(events.map((raw) => parsePreviewDialogPayload(raw))).toEqual([
      { type: "alert", message: "Early alert", accepted: true, consumedArmed: false },
      { type: "confirm", message: "Early confirm", accepted: false, consumedArmed: false },
    ]);
  });

  it("prevents untrusted page scripts from disabling interception or reading the secret token", () => {
    const events: string[] = [];
    const { win, nativeAlert } = makeMockWindow({ binding: (raw) => events.push(raw) });
    runScriptInWindow(
      win,
      buildPreviewDialogScript({
        token: TEST_TOKEN,
        intercept: true,
        armed: { accept: true, promptText: "secret-answer" },
      }),
    );

    for (const sym of Object.getOwnPropertySymbols(win)) {
      expect(String(sym)).not.toContain(TEST_TOKEN);
      const value = win[sym];
      if (typeof value === "function") {
        expect(value.toString()).not.toContain(TEST_TOKEN);
        expect(value("wrong-token", "sync", { intercept: false, armed: null })).toBeUndefined();
        expect(value("wrong-token", "consumeArmed")).toBeUndefined();
      }
    }

    win.alert("still blocked");
    expect(nativeAlert).not.toHaveBeenCalled();
    expect(events.map((raw) => parsePreviewDialogPayload(raw))).toEqual([
      { type: "alert", message: "still blocked", accepted: true, consumedArmed: false },
    ]);
  });
});
