import { ProviderInstanceId, type RetryAccountPick } from "@threadlines/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const failed = { lastError: "It failed", lastErrorAt: "2026-12-30T10:00:00.000Z" };
const pickOf = (account: string): RetryAccountPick => ({
  instanceId: ProviderInstanceId.make(account),
  model: "gpt-5",
  lastErrorAt: failed.lastErrorAt,
});
const team = pickOf("team");
const personal = pickOf("personal");

let full: boolean;

/** The module as a new tab or a reload starts it, with only storage carried over. */
function openTab() {
  vi.resetModules();
  return import("./retryPicks");
}

beforeEach(() => {
  const stored = new Map<string, string>();
  full = false;
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (full) throw new DOMException("Full", "QuotaExceededError");
        stored.set(key, value);
      },
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("retryPicks", () => {
  it("keeps a pick through a reload, for its own failure only, until Retry has used it", async () => {
    const before = await openTab();
    before.saveRetryPick("mac:one", team);
    before.saveRetryPick("mac:two", team);
    before.forgetRetryPick("mac:two", team);

    const after = await openTab();

    expect(after.currentRetryPick("mac:one", team, failed, null)).toEqual(team);
    const later = { ...failed, lastErrorAt: "2026-12-30T11:00:00.000Z" };
    expect(after.currentRetryPick("mac:one", team, later, null)).toBeNull();
    expect(after.currentRetryPick("mac:two", team, failed, null)).toBeNull();
  });

  it("uses the pick the message box shows when another tab saved a different one", async () => {
    const here = await openTab();
    here.saveRetryPick("mac:one", team);
    const there = await openTab();
    there.saveRetryPick("mac:one", personal);

    expect(here.currentRetryPick("mac:one", team, failed, null)).toEqual(team);
    expect(here.currentRetryPick("mac:one", personal, failed, null)).toEqual(personal);

    here.forgetRetryPick("mac:one", team);
    expect(there.currentRetryPick("mac:one", personal, failed, null)).toEqual(personal);
  });

  it("still uses a pick that storage has no room for", async () => {
    const { currentRetryPick, saveRetryPick } = await openTab();
    full = true;

    saveRetryPick("mac:one", team);

    expect(currentRetryPick("mac:one", team, failed, null)).toEqual(team);
  });
});
