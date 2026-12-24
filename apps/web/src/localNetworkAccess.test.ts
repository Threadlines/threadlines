import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMemoryStorage } from "./lib/storage";

const CHROME = { brands: [{ brand: "Chromium" }], platform: "Android" };
const FIREFOX = undefined;

describe("local network access on an https page", () => {
  beforeEach(() => {
    vi.stubGlobal("location", { protocol: "https:" });
    vi.stubGlobal("localStorage", createMemoryStorage());
  });

  afterEach(() => vi.unstubAllGlobals());

  /** Opens the page anew in a browser that already has an answer. */
  async function visit(userAgentData: typeof CHROME | undefined, state: PermissionState) {
    const permission = Object.assign(new EventTarget(), { state });
    vi.stubGlobal("navigator", { userAgentData, permissions: { query: async () => permission } });
    vi.resetModules();
    const page = await import("./localNetworkAccess");
    await page.localNetworkAccessKnown();
    return {
      ...page,
      access: () => page.useLocalNetworkAccessStore.getState().access,
      answer: (next: PermissionState) => {
        permission.state = next;
        permission.dispatchEvent(new Event("change"));
      },
    };
  }

  // The browser, its answer, whether the user tapped on an earlier visit, and what the page may do.
  it.each([
    ["Chrome", CHROME, "prompt", false, "prompt"],
    ["Chrome, allowed for Tailscale's addresses", CHROME, "granted", false, "prompt"],
    ["Chrome", CHROME, "granted", true, "granted"],
    ["Chrome", CHROME, "denied", true, "denied"],
    ["Firefox", FIREFOX, "granted", true, "unsupported"],
  ] as const)(
    "in %s, %o at %s with a tap: %s, is %s",
    async (_name, browser, state, tapped, access) => {
      if (tapped) (await visit(browser, "prompt")).chooseLocalNetwork();

      const page = await visit(browser, state);

      expect(page.access()).toBe(access);
    },
  );

  it("takes effect on the tap where access was allowed before it", async () => {
    const page = await visit(CHROME, "granted");
    const onAllowed = vi.fn();
    page.onLocalNetworkAllowed(onAllowed);

    page.chooseLocalNetwork();

    expect(page.access()).toBe("granted");
    expect(onAllowed).toHaveBeenCalledOnce();
  });

  it("remembers the tap for access allowed later in the browser's settings", async () => {
    const page = await visit(CHROME, "denied");
    page.chooseLocalNetwork();

    page.answer("granted");

    expect(page.access()).toBe("granted");
  });

  it("tells of access allowed without a tap, for the Tailscale routes it opens", async () => {
    const page = await visit(CHROME, "denied");
    const onAllowed = vi.fn();
    page.onLocalNetworkAllowed(onAllowed);

    page.answer("granted");

    expect(page.access()).toBe("prompt");
    expect(onAllowed).toHaveBeenCalledOnce();
  });

  it("takes the tap for this visit when it can't be saved", async () => {
    const page = await visit(CHROME, "granted");
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("The quota has been exceeded.");
    });

    page.chooseLocalNetwork();

    expect(page.access()).toBe("granted");
  });
});
