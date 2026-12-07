import { scopeThreadRef } from "@threadlines/client-runtime";
import { type EnvironmentApi, EnvironmentId, ThreadId } from "@threadlines/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import {
  claimThreadBrowser,
  clearOwnedThreadsForEnvironment,
  isThreadBrowserOwned,
  markThreadBrowserReleased,
  reclaimThreadBrowserIfNeeded,
  registerEnvironmentBrowserHost,
  resetBrowserHostClaimForTests,
} from "./browserHostClaim";

const ENV_A = EnvironmentId.make("env-claim-a");
const ENV_B = EnvironmentId.make("env-claim-b");
const THREAD_A = scopeThreadRef(ENV_A, ThreadId.make("thread-a"));
const THREAD_B = scopeThreadRef(ENV_B, ThreadId.make("thread-b"));

function setDesktopIdleMs(read: () => Promise<number>) {
  (globalThis as { window?: unknown }).window = {
    desktopBridge: { getSystemIdleMs: read },
  };
}

describe("browserHostClaim", () => {
  afterEach(() => {
    resetBrowserHostClaimForTests();
    __resetEnvironmentApiOverridesForTests();
    Reflect.deleteProperty(globalThis, "window");
  });

  it("re-claims after release and stays a no-op while owned", async () => {
    const claim = vi.fn(async () => undefined);
    __setEnvironmentApiOverrideForTests(ENV_A, {
      previewAutomation: { claim },
    } as unknown as EnvironmentApi);
    registerEnvironmentBrowserHost(ENV_A, {
      hostId: "client:mac",
      clientHosts: true,
      presence: true,
    });
    setDesktopIdleMs(async () => 0);

    claimThreadBrowser(THREAD_A);
    await vi.waitFor(() => expect(isThreadBrowserOwned(THREAD_A)).toBe(true));
    expect(claim).toHaveBeenCalledTimes(1);
    expect(claim).toHaveBeenLastCalledWith({
      hostId: "client:mac",
      threadId: THREAD_A.threadId,
      idleMs: 0,
    });

    // While owned, repeated interaction triggers no extra claim RPCs.
    reclaimThreadBrowserIfNeeded(THREAD_A);
    reclaimThreadBrowserIfNeeded(THREAD_A);
    expect(claim).toHaveBeenCalledTimes(1);

    // Another computer took the thread; interaction re-claims it once.
    markThreadBrowserReleased(THREAD_A);
    expect(isThreadBrowserOwned(THREAD_A)).toBe(false);
    reclaimThreadBrowserIfNeeded(THREAD_A);
    reclaimThreadBrowserIfNeeded(THREAD_A);
    await vi.waitFor(() => expect(isThreadBrowserOwned(THREAD_A)).toBe(true));
    expect(claim).toHaveBeenCalledTimes(2);
  });

  it("does not treat an idle restore claim as confirmed ownership", async () => {
    const claim = vi.fn(async () => undefined);
    __setEnvironmentApiOverrideForTests(ENV_A, {
      previewAutomation: { claim },
    } as unknown as EnvironmentApi);
    registerEnvironmentBrowserHost(ENV_A, {
      hostId: "client:mac",
      clientHosts: true,
      presence: true,
    });
    let idleMs = 40_000;
    setDesktopIdleMs(async () => idleMs);

    claimThreadBrowser(THREAD_A);
    await vi.waitFor(() => expect(claim).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(isThreadBrowserOwned(THREAD_A)).toBe(false);

    // Once the user actually touches the computer, the next interaction reclaims it.
    idleMs = 0;
    reclaimThreadBrowserIfNeeded(THREAD_A);
    await vi.waitFor(() => expect(isThreadBrowserOwned(THREAD_A)).toBe(true));
    expect(claim).toHaveBeenCalledTimes(2);
    expect(claim).toHaveBeenLastCalledWith({
      hostId: "client:mac",
      threadId: THREAD_A.threadId,
      idleMs: 0,
    });
  });

  it("invalidates an in-flight claim when a release lands before it settles", async () => {
    let resolveFirstClaim!: () => void;
    const claim = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirstClaim = resolve;
          }),
      )
      .mockResolvedValue(undefined);
    __setEnvironmentApiOverrideForTests(ENV_A, {
      previewAutomation: { claim },
    } as unknown as EnvironmentApi);
    registerEnvironmentBrowserHost(ENV_A, {
      hostId: "client:mac",
      clientHosts: true,
      presence: true,
    });
    setDesktopIdleMs(async () => 0);

    claimThreadBrowser(THREAD_A);
    await vi.waitFor(() => expect(claim).toHaveBeenCalledTimes(1));

    // A release lands before the earlier claim RPC resolves.
    markThreadBrowserReleased(THREAD_A);
    resolveFirstClaim();
    await Promise.resolve();
    await Promise.resolve();
    expect(isThreadBrowserOwned(THREAD_A)).toBe(false);

    // The next interaction still re-claims the thread.
    reclaimThreadBrowserIfNeeded(THREAD_A);
    await vi.waitFor(() => expect(isThreadBrowserOwned(THREAD_A)).toBe(true));
    expect(claim).toHaveBeenCalledTimes(2);
  });

  it("clears ownership only for the specified environment", async () => {
    setDesktopIdleMs(async () => 0);
    const claimA = vi.fn(async () => undefined);
    const claimB = vi.fn(async () => undefined);
    __setEnvironmentApiOverrideForTests(ENV_A, {
      previewAutomation: { claim: claimA },
    } as unknown as EnvironmentApi);
    __setEnvironmentApiOverrideForTests(ENV_B, {
      previewAutomation: { claim: claimB },
    } as unknown as EnvironmentApi);
    registerEnvironmentBrowserHost(ENV_A, {
      hostId: "client:a",
      clientHosts: true,
      presence: false,
    });
    registerEnvironmentBrowserHost(ENV_B, {
      hostId: "client:b",
      clientHosts: true,
      presence: false,
    });

    claimThreadBrowser(THREAD_A);
    claimThreadBrowser(THREAD_B);
    await vi.waitFor(() => {
      expect(isThreadBrowserOwned(THREAD_A)).toBe(true);
      expect(isThreadBrowserOwned(THREAD_B)).toBe(true);
    });

    clearOwnedThreadsForEnvironment(ENV_A);
    expect(isThreadBrowserOwned(THREAD_A)).toBe(false);
    expect(isThreadBrowserOwned(THREAD_B)).toBe(true);
  });
});
