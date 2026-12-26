import "../../index.css";

import {
  type DictationStatus,
  type EnvironmentApi,
  EnvironmentId,
  type LocalApi,
  type ResolvedKeybindingsConfig,
} from "@threadlines/contracts";
import {
  DEFAULT_KEYBINDINGS,
  DEFAULT_RESOLVED_KEYBINDINGS,
  compileResolvedKeybindingsConfig,
} from "@threadlines/shared/keybindings";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import { page } from "vite-plus/test/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { __resetDictationStatusForTests } from "../../dictation/dictationStatusStore";
import type { DictationControl } from "../../dictation/useDictation";
import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import { __resetLocalApiForTests } from "../../localApi";
import { updateSettings } from "../../hooks/useSettings";
import { AppAtomRegistryProvider, resetAppAtomRegistryForTests } from "../../rpc/atomRegistry";
import { resetServerStateForTests } from "../../rpc/serverState";
import { isMacPlatform } from "../../lib/utils";
import { ComposerDictationControl, useDictationGestures } from "./ComposerDictationControl";
import { resetTestPage } from "../../lib/testPage.browser-harness";

const ENVIRONMENT_ID = EnvironmentId.make("environment-dictation-control");

const PARAKEET_BYTES = 661_190_513;
const MOONSHINE_BYTES = 123_967_539;

function makeStatus(parakeetState: DictationStatus["models"][number]["state"]): DictationStatus {
  return {
    runtime: { supported: true, state: "ready", bytesDownloaded: 0, bytesTotal: 0, error: null },
    models: [
      {
        id: "parakeet",
        state: parakeetState,
        bytesDownloaded: parakeetState === "ready" ? PARAKEET_BYTES : 0,
        bytesTotal: PARAKEET_BYTES,
        error: null,
      },
      {
        id: "moonshine",
        state: "missing",
        bytesDownloaded: 0,
        bytesTotal: MOONSHINE_BYTES,
        error: null,
      },
    ],
    engine: "idle",
    loadedModel: null,
    modelsDir: "/home/will/.threadlines/models/speech",
  };
}

const downloadModel = vi.fn(async () => undefined);

function installEnvironmentApi(status: DictationStatus) {
  __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, {
    dictation: {
      subscribeStatus: (callback: (next: DictationStatus) => void) => {
        callback(status);
        return () => undefined;
      },
      downloadModel,
      cancelDownload: async () => undefined,
      removeModel: async () => undefined,
      warmUp: async () => undefined,
      transcribe: async () => ({ text: "" }),
    },
  } as unknown as EnvironmentApi);
}

const calls = { start: vi.fn(), stop: vi.fn(), cancel: vi.fn() };

/** Stands in for `useDictation`, which `ChatComposer` owns in the real app. */
function useFakeDictation(): DictationControl {
  const [status, setStatus] = useState<DictationControl["status"]>("idle");
  return {
    status,
    elapsedMs: 7_000,
    error: null,
    start: () => {
      calls.start();
      setStatus("recording");
    },
    stop: () => {
      calls.stop();
      setStatus("transcribing");
    },
    cancel: () => {
      calls.cancel();
      setStatus("idle");
    },
    clearError: () => undefined,
  };
}

function Harness({
  disabled = false,
  micShown = true,
  mobile = false,
  keybindings = DEFAULT_RESOLVED_KEYBINDINGS,
}: {
  disabled?: boolean;
  micShown?: boolean;
  mobile?: boolean;
  keybindings?: ResolvedKeybindingsConfig;
}) {
  const dictation = useFakeDictation();
  const gestures = useDictationGestures({
    environmentId: ENVIRONMENT_ID,
    disabled,
    micShown,
    dictation,
    keybindings,
    terminalOpen: false,
    modelPickerOpen: false,
  });
  return (
    <ComposerDictationControl
      environmentId={ENVIRONMENT_ID}
      disabledReason={disabled ? "Answer the question first" : null}
      isMobileViewport={mobile}
      dictation={dictation}
      gestures={gestures}
    />
  );
}

function renderInApp(children: ReactNode) {
  const rootRoute = createRootRoute({ component: () => children });
  const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/" });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return render(
    <AppAtomRegistryProvider>
      <RouterProvider router={router} />
    </AppAtomRegistryProvider>,
  );
}

describe("ComposerDictationControl", () => {
  beforeEach(async () => {
    resetServerStateForTests();
    resetAppAtomRegistryForTests();
    __resetDictationStatusForTests();
    downloadModel.mockClear();
    calls.start.mockClear();
    calls.stop.mockClear();
    calls.cancel.mockClear();
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
    } as unknown as LocalApi;
    await __resetLocalApiForTests();
  });

  afterEach(async () => {
    __resetEnvironmentApiOverridesForTests();
    __resetDictationStatusForTests();
    Reflect.deleteProperty(window, "nativeApi");
    await __resetLocalApiForTests();
    resetServerStateForTests();
    await resetTestPage();
  });

  it("offers the mic and its options once the model is on the server", async () => {
    installEnvironmentApi(makeStatus("ready"));
    const mounted = await renderInApp(<Harness />);

    await expect
      .element(page.getByRole("button", { name: "Dictate" }), { timeout: 5_000 })
      .toBeVisible();
    await page.getByRole("button", { name: "Dictation options" }).click();
    await expect
      .element(page.getByRole("menuitemradio", { name: "Default" }), { timeout: 5_000 })
      .toBeVisible();
    await expect
      .element(page.getByRole("menuitemcheckbox", { name: /Hold to record/ }), { timeout: 5_000 })
      .toBeVisible();
    await expect
      .element(page.getByRole("link", { name: "Dictation settings" }), { timeout: 5_000 })
      .toBeVisible();
    await mounted.unmount();
  });

  it("records on click and offers a stop square when hold-to-record is off", async () => {
    installEnvironmentApi(makeStatus("ready"));
    updateSettings({ dictationHoldToRecord: false });
    const mounted = await renderInApp(<Harness />);

    await page.getByRole("button", { name: "Dictate" }).click();

    const stop = page.getByRole("button", { name: "Stop recording" });
    await expect.element(stop, { timeout: 5_000 }).toBeVisible();
    await expect.element(page.getByText("0:07"), { timeout: 5_000 }).toBeVisible();

    await stop.click();
    await expect.element(page.getByText("Transcribing…"), { timeout: 5_000 }).toBeVisible();
    await mounted.unmount();
    updateSettings({ dictationHoldToRecord: true });
  });

  it("asks to download the selected model instead of recording when it is missing", async () => {
    installEnvironmentApi(makeStatus("missing"));
    const mounted = await renderInApp(<Harness />);

    await page.getByRole("button", { name: "Dictate" }).click();

    await expect.element(page.getByText("Set up dictation"), { timeout: 5_000 }).toBeVisible();
    const download = page.getByRole("button", { name: "Download Parakeet · 631 MB" });
    await expect.element(download, { timeout: 5_000 }).toBeVisible();

    await download.click();
    await vi.waitFor(() => expect(downloadModel).toHaveBeenCalledWith({ model: "parakeet" }), {
      timeout: 5_000,
    });
    await mounted.unmount();
  });

  it("keeps both setup buttons inside the popover on a phone", async () => {
    await page.viewport(390, 844);
    try {
      installEnvironmentApi(makeStatus("missing"));
      const mounted = await renderInApp(<Harness mobile />);

      await page.getByRole("button", { name: "Dictate" }).click();
      const settings = page.getByRole("link", { name: "Choose a model in Settings" });
      await expect.element(settings, { timeout: 5_000 }).toBeVisible();

      const settingsElement = settings.element();
      const popup = settingsElement.closest<HTMLElement>('[data-slot="popover-popup"]');
      expect(popup).not.toBeNull();
      const popupRect = popup!.getBoundingClientRect();
      for (const element of [
        page.getByRole("button", { name: "Download Parakeet · 631 MB" }).element(),
        settingsElement,
      ]) {
        const rect = element.getBoundingClientRect();
        expect(rect.left).toBeGreaterThanOrEqual(popupRect.left);
        expect(rect.right).toBeLessThanOrEqual(popupRect.right);
      }
      await mounted.unmount();
    } finally {
      await page.viewport(1_600, 1_300);
    }
  });

  it("explains why the mic is off when the composer is blocked", async () => {
    installEnvironmentApi(makeStatus("ready"));
    const mounted = await renderInApp(<Harness disabled />);

    // The tooltip itself cannot open: a disabled button takes no pointer
    // events, so the inert control and its reason are what there is to assert.
    await expect
      .element(page.getByRole("button", { name: "Dictate" }), { timeout: 5_000 })
      .toBeDisabled();
    await expect
      .element(page.getByRole("button", { name: "Dictation options" }), { timeout: 5_000 })
      .toBeDisabled();
    await mounted.unmount();
  });

  describe("composer.dictate shortcut", () => {
    const MOD = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    let now = 0;

    beforeEach(() => {
      now = 1_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    function key(
      type: "keydown" | "keyup",
      pressed: string,
      options: { shift?: boolean; repeat?: boolean } = {},
    ) {
      const event = new KeyboardEvent(type, {
        key: pressed,
        code: pressed.length === 1 ? `Key${pressed.toUpperCase()}` : `${pressed}Left`,
        metaKey: MOD === "Meta",
        ctrlKey: MOD === "Control",
        shiftKey: options.shift ?? true,
        repeat: options.repeat ?? false,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(event);
      return event;
    }

    /** Long enough for a released letter to count as let go. */
    const letGo = () => new Promise((resolve) => setTimeout(resolve, 150));

    /** A held key as fcitx5 repeats it: a release and a new press, unmarked. */
    function repeatAsPairs() {
      for (let repeat = 0; repeat < 5; repeat += 1) {
        now += repeat === 0 ? 250 : 25;
        key("keyup", "D");
        expect(key("keydown", "D").defaultPrevented).toBe(true);
      }
    }

    async function renderReady(props: Parameters<typeof Harness>[0] = {}) {
      installEnvironmentApi(makeStatus("ready"));
      const mounted = await renderInApp(<Harness {...props} />);
      await expect
        .element(page.getByRole("button", { name: "Dictate" }), { timeout: 5_000 })
        .toBeVisible();
      return mounted;
    }

    const recording = () =>
      expect
        .element(page.getByRole("button", { name: "Stop recording" }), { timeout: 5_000 })
        .toBeVisible();

    it("records while the keys are held and transcribes when the letter comes up", async () => {
      const mounted = await renderReady();

      expect(key("keydown", "D").defaultPrevented).toBe(true);
      await recording();
      now += 1_000;
      key("keyup", "D");

      await vi.waitFor(() => expect(calls.stop).toHaveBeenCalledTimes(1));
      await mounted.unmount();
    });

    it("ends the hold when only a modifier comes up, as macOS reports it", async () => {
      const mounted = await renderReady();

      key("keydown", "D");
      await recording();
      now += 1_000;
      key("keyup", "Shift", { shift: false });

      expect(calls.stop).toHaveBeenCalledTimes(1);
      // The letter still being down must not reach anything else.
      expect(key("keydown", "d", { shift: false, repeat: true }).defaultPrevented).toBe(true);
      await mounted.unmount();
    });

    it("claims key repeats without starting again", async () => {
      const mounted = await renderReady();

      key("keydown", "D");
      await recording();
      expect(key("keydown", "D", { repeat: true }).defaultPrevented).toBe(true);

      expect(calls.start).toHaveBeenCalledTimes(1);
      expect(calls.stop).not.toHaveBeenCalled();
      await mounted.unmount();
    });

    it("keeps recording through repeats that arrive as release and press pairs", async () => {
      const mounted = await renderReady();

      key("keydown", "D");
      await recording();
      repeatAsPairs();
      await letGo();

      expect(calls.start).toHaveBeenCalledTimes(1);
      expect(calls.cancel).not.toHaveBeenCalled();
      expect(calls.stop).not.toHaveBeenCalled();

      key("keyup", "D");
      await letGo();
      expect(calls.stop).toHaveBeenCalledTimes(1);
      await mounted.unmount();
    });

    it("drops a short tap and says how to use it", async () => {
      const mounted = await renderReady();

      key("keydown", "D");
      await recording();
      now += 100;
      key("keyup", "D");

      await vi.waitFor(() => expect(calls.cancel).toHaveBeenCalledTimes(1));
      expect(calls.stop).not.toHaveBeenCalled();
      const label = isMacPlatform(navigator.platform) ? "\u21e7\u2318D" : "Ctrl+Shift+D";
      await expect
        .element(page.getByText(`Hold the mic or ${label} while you talk, then let go`), {
          timeout: 5_000,
        })
        .toBeVisible();
      await mounted.unmount();
    });

    it("transcribes what was said when the window loses focus", async () => {
      const mounted = await renderReady();

      key("keydown", "D");
      await recording();
      now += 1_000;
      window.dispatchEvent(new FocusEvent("blur"));

      expect(calls.stop).toHaveBeenCalledTimes(1);
      await mounted.unmount();
    });

    it("does nothing when blocked, yet still ends a hold that became blocked", async () => {
      const blockedMount = await (async () => {
        installEnvironmentApi(makeStatus("ready"));
        return renderInApp(<Harness disabled />);
      })();
      await expect
        .element(page.getByRole("button", { name: "Dictate" }), { timeout: 5_000 })
        .toBeDisabled();
      expect(key("keydown", "D").defaultPrevented).toBe(true);
      expect(calls.start).not.toHaveBeenCalled();
      await blockedMount.unmount();

      function BlocksMidHold() {
        const [disabled, setDisabled] = useState(false);
        return (
          <>
            <button type="button" onClick={() => setDisabled(true)}>
              Block
            </button>
            <Harness disabled={disabled} />
          </>
        );
      }
      const mounted = await renderInApp(<BlocksMidHold />);
      await expect
        .element(page.getByRole("button", { name: "Dictate" }), { timeout: 5_000 })
        .toBeEnabled();
      key("keydown", "D");
      await recording();
      await page.getByRole("button", { name: "Block" }).click();
      now += 1_000;
      key("keyup", "D");

      await vi.waitFor(() => expect(calls.stop).toHaveBeenCalledTimes(1));
      await mounted.unmount();
    });

    it("starts on one press and stops on the next when hold-to-record is off", async () => {
      updateSettings({ dictationHoldToRecord: false });
      try {
        const mounted = await renderReady();

        key("keydown", "D");
        key("keyup", "D");
        await recording();
        await letGo();
        expect(calls.stop).not.toHaveBeenCalled();
        key("keydown", "D");

        expect(calls.stop).toHaveBeenCalledTimes(1);
        await mounted.unmount();
      } finally {
        updateSettings({ dictationHoldToRecord: true });
      }
    });

    it("never records with the mic off the page, unless the keys are still held", async () => {
      function LosesMic() {
        const [micShown, setMicShown] = useState(true);
        return (
          <>
            <button type="button" onClick={() => setMicShown((shown) => !shown)}>
              Cover
            </button>
            <Harness micShown={micShown} />
          </>
        );
      }
      installEnvironmentApi(makeStatus("ready"));
      const cover = page.getByRole("button", { name: "Cover" });
      const held = await renderInApp(<LosesMic />);
      await expect
        .element(page.getByRole("button", { name: "Dictate" }), { timeout: 5_000 })
        .toBeEnabled();
      key("keydown", "D");
      await recording();
      await cover.click();
      expect(calls.stop).not.toHaveBeenCalled();
      now += 1_000;
      key("keyup", "D");
      await vi.waitFor(() => expect(calls.stop).toHaveBeenCalledTimes(1));
      await held.unmount();

      updateSettings({ dictationHoldToRecord: false });
      try {
        const toggled = await renderInApp(<LosesMic />);
        await expect
          .element(page.getByRole("button", { name: "Dictate" }), { timeout: 5_000 })
          .toBeEnabled();
        key("keydown", "D");
        key("keyup", "D");
        await recording();
        await cover.click();
        await vi.waitFor(() => expect(calls.stop).toHaveBeenCalledTimes(2));
        await toggled.unmount();
      } finally {
        updateSettings({ dictationHoldToRecord: true });
      }

      calls.start.mockClear();
      const covered = await renderInApp(<Harness micShown={false} />);
      await expect
        .element(page.getByRole("button", { name: "Dictate" }), { timeout: 5_000 })
        .toBeDisabled();
      expect(key("keydown", "D").defaultPrevented).toBe(true);
      expect(calls.start).not.toHaveBeenCalled();
      await covered.unmount();
    });

    it("toggles once through release and press pairs when hold-to-record is off", async () => {
      updateSettings({ dictationHoldToRecord: false });
      try {
        const mounted = await renderReady();

        key("keydown", "D");
        await recording();
        repeatAsPairs();
        key("keyup", "D");
        await letGo();

        expect(calls.start).toHaveBeenCalledTimes(1);
        expect(calls.stop).not.toHaveBeenCalled();
        await mounted.unmount();
      } finally {
        updateSettings({ dictationHoldToRecord: true });
      }
    });

    it("holds on a changed shortcut too", async () => {
      const mounted = await renderReady({
        keybindings: compileResolvedKeybindingsConfig([
          ...DEFAULT_KEYBINDINGS.filter(
            (rule) => rule.command !== "composer.dictate" && rule.command !== "diff.toggle",
          ),
          { key: "mod+shift+y", command: "diff.toggle" },
          { key: "mod+d", command: "composer.dictate" },
        ]),
      });

      key("keydown", "d", { shift: false });
      await recording();
      now += 1_000;
      key("keyup", "d", { shift: false });

      await vi.waitFor(() => expect(calls.stop).toHaveBeenCalledTimes(1));
      await mounted.unmount();
    });
  });
});
