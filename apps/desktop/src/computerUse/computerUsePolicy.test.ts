import { describe, expect, it, vi } from "vitest";

import {
  ComputerGrantRegistry,
  isBrowserBundle,
  isBundleHardBlocked,
  type ComputerCallerIdentity,
} from "./computerUsePolicy.ts";

function makeCaller(overrides: Partial<ComputerCallerIdentity> = {}): ComputerCallerIdentity {
  return {
    desktopLaunchId: "launch_1",
    sessionKey: "session_claude",
    sessionGeneration: 1,
    threadId: "thread_1",
    participantId: "part_claude",
    agentId: "agent_claude",
    ...overrides,
  };
}

describe("computerUsePolicy security and concurrency invariants", () => {
  it("bounds the time to start but renews an approved foreground action while it runs", async () => {
    let now = 0;
    const registry = new ComputerGrantRegistry({
      now: () => now,
      initialFlags: {
        enableComputerUse: false,
        enableChromeControl: false,
        enableWindowsAppInspection: true,
        enableWindowsAppInteraction: true,
        enableWindowsForegroundControl: true,
      },
    });
    const caller = makeCaller();
    const bundleId = "win:exe:test";
    const inspection = { pid: 33, windowId: 1, operation: "foreground" as const };
    const register = () => {
      const g = registry.registerGrant({
        kind: "app",
        agentLabel: "Agent",
        targetLabel: "Notes",
        caller,
        bundleId,
        inspection: { ...inspection, once: true, blockId: bundleId },
      });
      if (!g.ok) throw Error(g.error.code);
      return g.grant.grantId;
    };
    const idle = register(),
      grantId = register();
    for (now = 5000; now <= 20000; now += 5000) {
      registry.renewLease(idle, caller);
      registry.renewLease(grantId, caller);
    }
    now = 21000;
    const result = await registry.runSerializedMutation({
      inspection,
      caller,
      expectedBundleId: bundleId,
      grantId,
      isForeground: true,
      execute: async () => {
        now = 26000;
        expect(registry.renewLease(idle, caller).ok).toBe(false);
        expect(registry.renewLease(grantId, caller).ok).toBe(true);
        now = 39000;
        expect(registry.sweepExpiredLeases()).toBe(0);
        return { ok: true, result: true };
      },
    });
    expect(result.ok).toBe(true);
    expect(
      registry.authorizeCall({ caller, grantId, inspection, expectedBundleId: bundleId }).ok,
    ).toBe(false);
  });
  it("pauses reusable foreground grants on takeover and never promotes a downgraded window", async () => {
    const flags = {
      enableComputerUse: false,
      enableChromeControl: false,
      enableWindowsAppInspection: true,
      enableWindowsAppInteraction: true,
      enableWindowsForegroundControl: true,
    };
    let now = 0;
    const registry = new ComputerGrantRegistry({ initialFlags: flags, now: () => now });
    const caller = makeCaller(),
      bundleId = "win:package:Demo!Notes";
    const inspection = { pid: 33, windowId: 7, operation: "foreground" as const };
    const reg = registry.registerGrant({
      kind: "app",
      caller,
      bundleId,
      agentLabel: "Agent",
      targetLabel: "Notes",
      inspection: { ...inspection, unified: true, once: false, blockId: bundleId },
    });
    if (!reg.ok) throw Error(reg.error.code);
    const grantId = reg.grant.grantId;
    const request = { caller, grantId, expectedBundleId: bundleId, inspection };
    const can = (operation: string) =>
      registry.authorizeCall({ ...request, inspection: { ...inspection, operation } }).ok;
    for (now = 5000; now <= 30000; now += 5000)
      expect(registry.renewLease(grantId, caller).ok).toBe(true);
    const run = (
      execute: () => Promise<
        | { ok: true; result: string }
        | { ok: false; error: { code: string; message: string; retryable: boolean } }
      >,
    ) => registry.runSerializedMutation({ ...request, isForeground: true, execute });
    const sent = vi.fn(async () => ({ ok: true as const, result: "sent" }));
    await run(sent);
    await run(sent);
    const interrupted = run(async () => ({
      ok: false,
      error: { code: "USER_TOOK_CONTROL", message: "Stop", retryable: false },
    }));
    const queued = run(sent);
    expect((await interrupted).ok).toBe(false);
    expect((await queued).ok).toBe(false);
    expect(sent).toHaveBeenCalledTimes(2);
    expect(can("snapshot")).toBe(false);
    expect(registry.setPaused(grantId, false)).toBe(true);
    expect(can("foreground")).toBe(true);
    registry.setFeatureFlags({ ...flags, enableWindowsForegroundControl: false });
    expect(can("foreground")).toBe(false);
    expect(can("interact")).toBe(true);
    registry.setFeatureFlags({
      ...flags,
      enableWindowsForegroundControl: false,
      enableWindowsAppInteraction: false,
    });
    registry.setFeatureFlags(flags);
    expect(can("interact")).toBe(false);
    expect(can("screenshot")).toBe(true);
    expect(can("snapshot")).toBe(true);
    registry.setFeatureFlags({ ...flags, windowsBlockedApps: [bundleId] });
    expect(can("snapshot")).toBe(false);
  });
  it("shares background access across processes, then cancels both lock queues on takeover", async () => {
    const registry = new ComputerGrantRegistry({
      initialFlags: {
        enableComputerUse: false,
        enableChromeControl: false,
        enableWindowsAppInspection: true,
        enableWindowsAppInteraction: true,
        enableWindowsForegroundControl: true,
      },
    });
    const entered: string[] = [];
    const readers = Promise.withResolvers<void>(),
      writer = Promise.withResolvers<void>();
    function run(name: string, pid: number, foreground: boolean) {
      const caller = makeCaller({ threadId: name });
      const inspection = {
        pid,
        windowId: 1,
        operation: foreground ? ("foreground" as const) : ("interact" as const),
      };
      const bundleId = "win:exe:test";
      const g = registry.registerGrant({
        kind: "app",
        agentLabel: "Agent",
        targetLabel: "Notes",
        caller,
        bundleId,
        inspection: { ...inspection, once: foreground, blockId: bundleId },
      });
      if (!g.ok) throw Error(g.error.code);
      return registry.runSerializedMutation({
        inspection,
        caller,
        expectedBundleId: bundleId,
        grantId: g.grant.grantId,
        isForeground: foreground,
        execute: async () => {
          entered.push(name);
          if (foreground) {
            await writer.promise;
            return {
              ok: false,
              error: { code: "USER_TOOK_CONTROL", message: "Stopped", retryable: false },
            };
          }
          await readers.promise;
          return { ok: true, result: true };
        },
      });
    }
    const a = run("a", 1, false),
      b = run("b", 2, false);
    await vi.waitFor(() => expect(entered).toEqual(["a", "b"]));
    const first = run("first", 1, true);
    const otherReader = run("reader", 3, false);
    await vi.waitFor(() => expect(entered).toEqual(["a", "b", "reader"]));
    readers.resolve();
    await Promise.all([a, b, otherReader]);
    await vi.waitFor(() => expect(entered.at(-1)).toBe("first"));
    const same = run("same", 1, true),
      other = run("other", 2, true),
      background = run("last", 4, false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(entered.at(-1)).toBe("first");
    writer.resolve();
    expect(await first).toMatchObject({ ok: false, error: { code: "USER_TOOK_CONTROL" } });
    for (const queued of [same, other])
      expect(await queued).toMatchObject({ ok: false, error: { code: "GRANT_REVOKED" } });
    await background;
    expect(entered).toEqual(["a", "b", "reader", "first", "last"]);
  });
  it("serializes Windows writes across thread-local IDs and cancels a waiter without aborting its owner", async () => {
    const abort = vi.fn();
    const registry = new ComputerGrantRegistry({
      initialFlags: {
        enableComputerUse: false,
        enableChromeControl: false,
        enableWindowsAppInspection: true,
        enableWindowsAppInteraction: true,
      },
      callbacks: { onAbortInFlightNeeded: abort },
    });
    function register(windowId: number) {
      const caller = makeCaller({ threadId: "thread" + windowId });
      const inspection = { operation: "interact" as const, pid: 77, windowId };
      const bundleId = "win:exe:test";
      const g = registry.registerGrant({
        kind: "app",
        agentLabel: "Agent",
        targetLabel: "Notes",
        caller,
        bundleId,
        inspection: { ...inspection, blockId: bundleId, once: false },
      });
      if (!g.ok) throw Error(g.error.code);
      return {
        caller,
        inspection,
        expectedBundleId: bundleId,
        grantId: g.grant.grantId,
        isForeground: false,
      };
    }
    const a = register(1),
      b = register(2),
      c = register(3);
    const gate = Promise.withResolvers<void>();
    const order: string[] = [];
    const first = registry.runSerializedMutation({
      ...a,
      execute: async () => {
        order.push("a");
        await gate.promise;
        return { ok: true, result: 1 };
      },
    });
    const second = registry.runSerializedMutation({
      ...b,
      execute: async () => {
        order.push("b");
        return { ok: true, result: 2 };
      },
    });
    const third = registry.runSerializedMutation({
      ...c,
      execute: async () => {
        order.push("c");
        return { ok: true, result: 3 };
      },
    });
    await vi.waitFor(() => expect(order).toEqual(["a"]));
    registry.setPaused(b.grantId, true);
    expect(await second).toMatchObject({ ok: false, error: { code: "GRANT_REVOKED" } });
    expect(abort).not.toHaveBeenCalled();
    gate.resolve();
    await Promise.all([first, third]);
    expect(order).toEqual(["a", "c"]);
  });

  it("hard-blocks password managers, System Settings, and Threadlines itself", () => {
    expect(isBundleHardBlocked("com.1password.1password")).toBe(true);
    expect(isBundleHardBlocked("com.agilebits.onepassword7")).toBe(true);
    expect(isBundleHardBlocked("com.apple.Passwords")).toBe(true);
    expect(isBundleHardBlocked("com.apple.keychainaccess")).toBe(true);
    expect(isBundleHardBlocked("com.apple.systempreferences")).toBe(true);
    expect(isBundleHardBlocked("dev.threadlines.app")).toBe(true);
    expect(isBundleHardBlocked("com.figma.Desktop")).toBe(false);

    const registry = new ComputerGrantRegistry({
      initialFlags: { enableComputerUse: true, enableChromeControl: true },
    });
    const blocked = registry.registerGrant({
      kind: "app",
      caller: makeCaller(),
      agentLabel: "Claude",
      targetLabel: "1Password",
      bundleId: "com.1password.1password",
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error.code).toBe("TARGET_BLOCKED");
  });

  it("enforces one unified browser policy across Mac app control and real Chrome control", () => {
    expect(isBrowserBundle("com.google.Chrome")).toBe(true);
    expect(isBrowserBundle("com.apple.Safari")).toBe(true);
    expect(isBrowserBundle("com.brave.Browser")).toBe(true);
    expect(isBrowserBundle("com.figma.Desktop")).toBe(false);

    const registry = new ComputerGrantRegistry({
      initialFlags: { enableComputerUse: true, enableChromeControl: false },
    });

    // Turning off Chrome control also blocks Chrome in native Mac computer use.
    const blockedWhenChromeOff = registry.registerGrant({
      kind: "app",
      caller: makeCaller(),
      agentLabel: "Claude",
      targetLabel: "Google Chrome",
      bundleId: "com.google.Chrome",
      allowWholeWindowBrowser: true,
    });
    expect(blockedWhenChromeOff.ok).toBe(false);
    if (!blockedWhenChromeOff.ok) {
      expect(blockedWhenChromeOff.error.code).toBe("CHROME_CONTROL_DISABLED");
    }

    // Even when Chrome control is on, native whole-window browser access requires explicit opt-in.
    registry.setFeatureFlags({ enableComputerUse: true, enableChromeControl: true });
    const missingWholeWindowOptIn = registry.registerGrant({
      kind: "app",
      caller: makeCaller(),
      agentLabel: "Claude",
      targetLabel: "Google Chrome",
      bundleId: "com.google.Chrome",
    });
    expect(missingWholeWindowOptIn.ok).toBe(false);
    if (!missingWholeWindowOptIn.ok) {
      expect(missingWholeWindowOptIn.error.code).toBe("WHOLE_BROWSER_CONSENT_REQUIRED");
    }

    // Explicit opt-in succeeds and is revoked immediately when Chrome control toggles off.
    const explicit = registry.registerGrant({
      kind: "app",
      caller: makeCaller(),
      agentLabel: "Claude",
      targetLabel: "Google Chrome",
      bundleId: "com.google.Chrome",
      allowWholeWindowBrowser: true,
    });
    expect(explicit.ok).toBe(true);
    registry.setFeatureFlags({ enableComputerUse: true, enableChromeControl: false });
    expect(registry.listActiveGrants()).toHaveLength(0);
  });

  it("pins grants strictly to caller identity and isolates approvedBundleIds per caller", () => {
    const registry = new ComputerGrantRegistry({
      initialFlags: { enableComputerUse: true, enableChromeControl: true },
    });
    const callerA = makeCaller();
    const callerB = makeCaller({ participantId: "part_codex", agentId: "agent_codex" });

    const created = registry.registerGrant({
      kind: "app",
      caller: callerA,
      agentLabel: "Claude",
      targetLabel: "Figma",
      bundleId: "com.figma.Desktop",
    });
    if (!created.ok) throw new Error("expected grant");

    expect(registry.approvedBundleIdsForCaller(callerA).has("com.figma.Desktop")).toBe(true);
    expect(registry.approvedBundleIdsForCaller(callerB).has("com.figma.Desktop")).toBe(false);

    const mismatch = registry.authorizeCall({
      grantId: created.grant.grantId,
      caller: callerB,
      expectedBundleId: "com.figma.Desktop",
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.error.code).toBe("GRANT_MISMATCH");

    const wrongLaunch = registry.authorizeCall({
      grantId: created.grant.grantId,
      caller: makeCaller({ desktopLaunchId: "launch_other" }),
    });
    expect(wrongLaunch.ok).toBe(false);
    if (!wrongLaunch.ok) expect(wrongLaunch.error.code).toBe("GRANT_MISMATCH");
  });

  it("expires unrenewed leases and revokes grants cleanly on session stop", () => {
    let clockMs = 100_000;
    const onGrantRevoked = vi.fn();
    const registry = new ComputerGrantRegistry({
      initialFlags: { enableComputerUse: true, enableChromeControl: true },
      leaseMs: 15_000,
      now: () => clockMs,
      callbacks: { onGrantRevoked },
    });
    const caller1 = makeCaller({ sessionKey: "s1", sessionGeneration: 1 });
    const caller2 = makeCaller({ sessionKey: "s2", sessionGeneration: 1, threadId: "thread_2" });

    const g1 = registry.registerGrant({
      kind: "app",
      caller: caller1,
      agentLabel: "Claude",
      targetLabel: "Figma",
      bundleId: "com.figma.Desktop",
    });
    const g2 = registry.registerGrant({
      kind: "chrome_tab",
      caller: caller2,
      agentLabel: "Codex",
      targetLabel: "app.linear.app",
      chromeTargetId: "target_1",
      approvedOrigin: "https://app.linear.app",
    });
    if (!g1.ok || !g2.ok) throw new Error("expected grants");

    // Stopping session s1 revokes only g1, leaving s2 untouched.
    expect(registry.revokeSession("s1", 1)).toBe(1);
    expect(registry.listActiveGrants().map((g) => g.grantId)).toEqual([g2.grant.grantId]);

    // Renewing g2 extends its lease, but cannot exceed the 15s lease cap.
    clockMs += 10_000;
    const renewed = registry.renewLease(g2.grant.grantId, caller2, 999_999);
    expect(renewed.ok).toBe(true);
    if (renewed.ok) expect(renewed.expiresAtMs).toBe(clockMs + 15_000);
    clockMs += 10_000;
    expect(registry.listActiveGrants()).toHaveLength(1);
    clockMs += 6_000;
    expect(registry.listActiveGrants()).toHaveLength(0);
    expect(onGrantRevoked).toHaveBeenCalledWith(
      expect.objectContaining({ grantId: g2.grant.grantId }),
      "LEASE_EXPIRED",
    );
  });

  it("forbids a chrome_tab grant from authorizing native app routes and caps initial leaseMs", () => {
    let clockMs = 50_000;
    const registry = new ComputerGrantRegistry({
      initialFlags: { enableComputerUse: false, enableChromeControl: true },
      leaseMs: 15_000,
      now: () => clockMs,
    });
    const caller = makeCaller();
    const chromeGrant = registry.registerGrant({
      kind: "chrome_tab",
      caller,
      agentLabel: "Claude",
      targetLabel: "app.linear.app",
      chromeTargetId: "t1",
      approvedOrigin: "https://app.linear.app",
      leaseMs: 9_999_999,
    });
    expect(chromeGrant.ok).toBe(true);
    if (!chromeGrant.ok) return;
    expect(chromeGrant.grant.expiresAtMs).toBe(clockMs + 15_000);

    const nativeCheck = registry.authorizeCall({
      grantId: chromeGrant.grant.grantId,
      caller,
      expectedKind: "app",
    });
    expect(nativeCheck.ok).toBe(false);
    if (!nativeCheck.ok) expect(nativeCheck.error.code).toBe("GRANT_KIND_MISMATCH");
  });

  it("serializes foreground mutations desktop-wide across two separate grants", async () => {
    const registry = new ComputerGrantRegistry({
      initialFlags: { enableComputerUse: true, enableChromeControl: true },
    });
    const caller1 = makeCaller({ threadId: "t1", agentId: "a1", participantId: "p1" });
    const caller2 = makeCaller({ threadId: "t2", agentId: "a2", participantId: "p2" });

    const g1 = registry.registerGrant({
      kind: "app",
      caller: caller1,
      agentLabel: "Claude",
      targetLabel: "Figma",
      bundleId: "com.figma.Desktop",
    });
    const g2 = registry.registerGrant({
      kind: "app",
      caller: caller2,
      agentLabel: "Codex",
      targetLabel: "Linear",
      bundleId: "com.linear",
    });
    if (!g1.ok || !g2.ok) throw new Error("expected grants");

    const order: string[] = [];
    const releaseFirst: { fn: (() => void) | null } = { fn: null };

    const p1 = registry.runSerializedMutation<string>({
      grantId: g1.grant.grantId,
      caller: caller1,
      isForeground: true,
      execute: () =>
        new Promise((resolve) => {
          order.push("start:1");
          releaseFirst.fn = () => {
            order.push("end:1");
            resolve({ ok: true, result: "done1" });
          };
        }),
    });

    const p2 = registry.runSerializedMutation<string>({
      grantId: g2.grant.grantId,
      caller: caller2,
      isForeground: true,
      execute: async () => {
        order.push("start:2");
        order.push("end:2");
        return { ok: true, result: "done2" };
      },
    });

    await new Promise((r) => setTimeout(r, 15));
    // Grant 2 must NOT enter foreground execution while grant 1 holds the desktop-wide lock.
    expect(order).toEqual(["start:1"]);
    releaseFirst.fn?.();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(order).toEqual(["start:1", "end:1", "start:2", "end:2"]);
  });

  it("cancels queued mutations and settles in-flight mutation as OUTCOME_UNKNOWN on revoke", async () => {
    const onAbort = vi.fn();
    const registry = new ComputerGrantRegistry({
      initialFlags: { enableComputerUse: true, enableChromeControl: true },
      callbacks: { onAbortInFlightNeeded: onAbort },
    });
    const caller = makeCaller();
    const g = registry.registerGrant({
      kind: "app",
      caller,
      agentLabel: "Claude",
      targetLabel: "Figma",
      bundleId: "com.figma.Desktop",
    });
    if (!g.ok) throw new Error("expected grant");

    const releaseFirst: { fn: (() => void) | null } = { fn: null };
    const secondRan = vi.fn();

    const p1 = registry.runSerializedMutation<string>({
      grantId: g.grant.grantId,
      caller,
      isForeground: true,
      execute: () =>
        new Promise((resolve) => {
          releaseFirst.fn = () => resolve({ ok: true, result: "late" });
        }),
    });

    const p2 = registry.runSerializedMutation<string>({
      grantId: g.grant.grantId,
      caller,
      isForeground: false,
      execute: async () => {
        secondRan();
        return { ok: true, result: "never" };
      },
    });

    await new Promise((r) => setTimeout(r, 10));
    registry.revokeGrant(g.grant.grantId, "PANIC_SHORTCUT");

    const [r1, r2] = await Promise.all([p1, p2]);
    releaseFirst.fn?.();

    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.error.code).toBe("OUTCOME_UNKNOWN");
      expect(r1.error.inspectBeforeRetry).toBe(true);
    }
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.code).toBe("GRANT_REVOKED");
    expect(secondRan).not.toHaveBeenCalled();
    expect(onAbort).toHaveBeenCalledWith("PANIC_SHORTCUT", g.grant, true);
  });
});
