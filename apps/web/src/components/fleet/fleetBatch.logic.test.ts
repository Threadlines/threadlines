import {
  EnvironmentId,
  FleetUpdateError,
  ProviderDriverKind,
  ProviderInstanceId,
  type FleetUpdateStatus,
  type ServerProvider,
} from "@threadlines/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import type { ProviderUpdateCandidate } from "../ProviderUpdateLaunchNotification.logic";
import {
  batchRow,
  previewComputer,
  runBatch,
  type BatchRunner,
  type BatchResult,
} from "./fleetBatch.logic";

const codex: ProviderUpdateCandidate = {
  driver: ProviderDriverKind.make("codex"),
  instanceId: ProviderInstanceId.make("codex"),
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  version: "1.0",
  checkedAt: "2026-12-11T12:00:00.000Z",
  models: [],
  skills: [],
  slashCommands: [],
  versionAdvisory: {
    currentVersion: "1.0",
    latestVersion: "1.1",
    status: "behind_latest",
    canUpdate: true,
    updateCommand: "update",
    canInstall: false,
    installCommand: null,
    checkedAt: null,
    message: null,
  },
};

const local = { id: EnvironmentId.make("primary"), label: "This computer" };
const remote = { id: EnvironmentId.make("other"), label: "Mac mini" };
const app = {
  currentVersion: "1",
  version: "2",
  offerId: "offer",
  channel: "latest",
  stage: "available",
  downloadedAt: null,
  error: null,
  percent: null,
} as const;
const ready: FleetUpdateStatus = {
  desktop: app,
  reviewId: "review",
  allowed: true,
  blockers: [],
  lastRestart: null,
};

function scenario(providers: readonly ServerProvider[] = []) {
  let now = 0;
  const rows: BatchResult[] = [];
  const status = new Map<EnvironmentId, FleetUpdateStatus>();
  const commands: string[] = [];
  const send: BatchRunner["request"] = async (id, cmd, reviewId) => {
    const current = status.get(id) ?? ready;
    if (cmd.action === "inspect" || cmd.action === "status") return current;
    commands.push(id + " " + cmd.action);
    expect(reviewId).toBe("review");
    if (cmd.action === "agent") return { ...current, agentVersion: cmd.version };
    if (cmd.action === "download")
      status.set(id, { ...current, desktop: { ...app, stage: "downloaded" } });
    if (cmd.action === "restart")
      status.set(id, {
        ...current,
        desktop: {
          ...app,
          currentVersion: cmd.version,
          stage: "current",
          version: null,
          offerId: null,
        },
        lastRestart: { requestId: cmd.requestId, version: cmd.version, outcome: "verified" },
      });
    return status.get(id) ?? current;
  };
  const runner: BatchRunner = {
    primary: () => local.id,
    config: () => ({ providers, fleetBatchUpdates: true }),
    request: send,
    stopped: () => false,
    report: (row) => rows.push(row),
    remember: vi.fn(),
    now: () => now,
    pause: async () => {
      now += 30_000;
    },
  };
  return { runner, rows, commands, status, send };
}

describe("Fleet batch review", () => {
  it("excludes offline, old, busy and unauthorized desktops and separates agent permission", async () => {
    const { runner, status } = scenario();
    const request = vi.fn(runner.request);
    for (const config of [null, { providers: [], fleetBatchUpdates: false }]) {
      expect(
        (await previewComputer(remote, { ...runner, request, config: () => config })).items,
      ).toEqual([]);
    }
    expect(request).not.toHaveBeenCalled();
    for (const overrides of [
      { allowed: false },
      { blockers: ["active terminal"] },
      { failedMoves: [{ title: "thread", key: "1" }] },
      { desktop: null },
    ]) {
      status.set(remote.id, { ...ready, ...overrides });
      const result = await previewComputer(remote, runner);
      expect(result.items).toEqual([]);
      expect(result.notes).toHaveLength(1);
    }
    status.set(remote.id, { ...ready, allowed: false });
    runner.config = () => ({ providers: [codex], fleetBatchUpdates: true });
    expect((await previewComputer(remote, runner)).items.map((row) => row.key)).toEqual([
      "agent:codex",
    ]);
  });

  it("finishes each computer before the next, with the current computer last, even across lost restart acknowledgements", async () => {
    const { runner, commands, rows, send } = scenario([codex]);
    const targets = await Promise.all([local, remote].map((host) => previewComputer(host, runner)));
    let reconnect = false;
    runner.request = async (...args) => {
      const result = await send(...args);
      const cmd = args[1];
      if (cmd.action === "agent") return { ...result, agentVersion: "1.2" };
      if (cmd.action === "restart") {
        reconnect = true;
        throw new Error("socket closed");
      }
      if (reconnect && cmd.action === "status") {
        reconnect = false;
        throw new Error("reconnecting");
      }
      return result;
    };
    await runBatch(targets, local.id, runner);
    expect(commands).toEqual([
      "other download",
      "other agent",
      "other restart",
      "primary download",
      "primary agent",
      "primary restart",
    ]);
    expect(
      rows.filter((row) => row.phase === "verified").map((row) => [row.id, row.version]),
    ).toEqual([
      [remote.id, "1.2"],
      [remote.id, "2"],
      [local.id, "1.2"],
      [local.id, "2"],
    ]);
    expect(runner.remember).toHaveBeenCalledTimes(4);
  });

  it("allows the second relay reconnect to deliver a fresh restart receipt", async () => {
    const { runner, send, commands, rows } = scenario();
    const target = await previewComputer(remote, runner);
    let elapsed = 0;
    runner.now = () => elapsed;
    runner.pause = async () => {
      elapsed += 5_000;
    };
    runner.config = () =>
      commands.includes("other restart") && elapsed < 100_000
        ? null
        : { providers: [], fleetBatchUpdates: true };
    runner.request = send;
    await runBatch([target], local.id, runner);
    expect(commands).toEqual(["other download", "other restart"]);
    expect(rows.at(-1)?.phase).toBe("verified");
  });

  it.each(["initial reply", "progress"])(
    "recovers a lost download %s with reads alone",
    async (lost) => {
      const { runner, send, commands, rows } = scenario();
      let reports = 0;
      runner.request = async (...args) => {
        const result = await send(...args);
        if (args[1].action === "download") {
          if (lost === "initial reply") throw new Error("Lost reply");
          return { ...result, desktop: { ...app, stage: "downloading" } };
        }
        if (args[1].action === "status" && reports++ === 0) throw new Error("Reconnecting");
        return result;
      };
      await runBatch([await previewComputer(remote, runner)], local.id, runner);
      expect(commands).toEqual(["other download", "other restart"]);
      expect(rows.at(-1)?.phase).toBe("verified");
    },
  );

  it.each(["old version", "other request", "offline", "no receipt"])(
    "halts without replaying a restart on %s",
    async (reason) => {
      const { runner, commands, rows, send } = scenario();
      const targets = await Promise.all(
        [remote, local].map((host) => previewComputer(host, runner)),
      );
      runner.request = async (...args) => {
        const result = await send(...args);
        if (args[1].action !== "status") return result;
        if (reason === "offline") throw new Error("offline");
        if (reason === "old version") return { ...result, desktop: app };
        if (reason === "other request")
          return { ...result, lastRestart: { ...result.lastRestart!, requestId: "other" } };
        return { ...result, lastRestart: null };
      };
      await runBatch(targets, local.id, runner);
      expect(commands).toEqual(["other download", "other restart"]);
      expect(rows.at(-1)).toMatchObject({
        phase: "unconfirmed",
        key: "app",
        requestId: expect.any(String),
      });
    },
  );

  it("keeps a staged desktop open on agent failure and retries only that agent", async () => {
    const { runner, send, commands, rows } = scenario([codex]);
    const target = await previewComputer(remote, runner);
    runner.request = async (...args) => {
      if (args[1].action === "agent") throw new FleetUpdateError({ message: "Installer locked" });
      return send(...args);
    };
    await runBatch([target], local.id, runner);
    const failed = rows.find((row) => row.phase === "failed")!;
    expect(failed).toMatchObject({ key: "agent:codex", detail: "Installer locked" });
    expect(rows).toContainEqual(expect.objectContaining({ key: "app", phase: "skipped" }));
    runner.request = send;
    const retry = await previewComputer(remote, runner, failed);
    expect(retry.items.map((item) => item.key)).toEqual([failed.key]);
    await runBatch([retry], local.id, runner);
    expect(commands).toEqual(["other download", "other agent"]);
    expect(rows.at(-1)?.phase).toBe("verified");
    expect((await previewComputer(remote, runner, { ...failed, version: "1.2" })).items).toEqual(
      [],
    );
    expect(
      (
        await previewComputer(remote, runner, batchRow(remote, target.items[0]!, "failed"))
      ).items.map((item) => item.key),
    ).toEqual(["app"]);
  });

  it("skips a superseded offer, missing permission, changed pairing or new work and continues safely", async () => {
    const { runner, commands, status, rows } = scenario();
    const target = await previewComputer(remote, runner);
    for (const overrides of [
      { desktop: { ...app, offerId: "changed" } },
      { allowed: false },
      { reviewId: "changed" },
      { blockers: ["new work"] },
    ]) {
      status.set(remote.id, { ...ready, ...overrides });
      await runBatch([target], local.id, runner);
      expect(rows.at(-1)?.phase).toBe("skipped");
    }
    expect(commands).toEqual([]);
    await runBatch([target, await previewComputer(local, runner)], local.id, runner);
    expect(commands).toEqual(["primary download", "primary restart"]);
  });

  it("does not dispatch a changed agent or restart behind it", async () => {
    const { runner, commands, rows } = scenario([codex]);
    const target = await previewComputer(remote, runner);
    runner.config = () => ({
      providers: [{ ...codex, version: "changed" }],
      fleetBatchUpdates: true,
    });
    await runBatch([target], local.id, runner);
    expect(commands).toEqual(["other download"]);
    expect(rows.at(-1)).toMatchObject({ phase: "skipped", key: "agent:codex" });
  });

  it("keeps the app open if work starts after download and the host refuses restart", async () => {
    const { runner, commands, rows, send } = scenario();
    const target = await previewComputer(remote, runner);
    runner.request = async (...args) => {
      if (args[1].action === "restart")
        throw new FleetUpdateError({ message: "New terminal", refused: true });
      return send(...args);
    };
    await runBatch([target], local.id, runner);
    expect(commands).toEqual(["other download"]);
    expect(rows.at(-1)).toMatchObject({ key: "app", phase: "skipped", detail: "New terminal" });
    expect(runner.remember).toHaveBeenLastCalledWith(remote.id, null);
  });

  it("stops after an agent loses contact without submitting it again or restarting", async () => {
    const { runner, commands, rows, send } = scenario([codex]);
    const targets = await Promise.all([remote, local].map((host) => previewComputer(host, runner)));
    runner.request = async (...args) => {
      const result = await send(...args);
      if (args[1].action === "agent") throw new Error("Lost connection");
      return result;
    };
    await runBatch(targets, local.id, runner);
    expect(commands).toEqual(["other download", "other agent"]);
    expect(rows.at(-1)).toMatchObject({ key: "agent:codex", phase: "unconfirmed" });
  });

  it("excludes scheduled computers even if the request arrived after review", async () => {
    const { runner, commands, rows, status } = scenario([codex]);
    const target = await previewComputer(remote, runner);
    status.set(remote.id, {
      ...ready,
      idleUpdate: {
        requestId: "idle",
        phase: "waiting",
        target: { kind: "app", currentVersion: "1", version: "2", offerId: "offer" },
        canCancel: true,
        expiresAt: 12345,
      },
    });
    const review = await previewComputer(remote, runner);
    expect(review.items).toEqual([]);
    expect(review.notes.join(" ")).toContain("already scheduled");
    await runBatch([target], local.id, runner);
    expect(commands).toEqual([]);
    expect(rows.every((row) => row.phase === "skipped")).toBe(true);
  });

  it("stops between the download and restart when requested", async () => {
    const { runner, commands } = scenario();
    runner.stopped = () => commands.length > 0;
    await runBatch(
      [await previewComputer(remote, runner), await previewComputer(local, runner)],
      local.id,
      runner,
    );
    expect(commands).toEqual(["other download"]);
  });

  it("previews forceable busy computers separately and sends force flags only when opted in", async () => {
    const { runner, status, send, rows } = scenario([codex]);
    status.set(remote.id, {
      ...ready,
      forceAllowed: true,
      continueAfterRestart: true,
      blockers: ["1 active thread (Fix login)"],
      hardBlockers: [],
    });
    const preview = await previewComputer(remote, runner);
    expect(preview.activeWork).toEqual(["1 active thread (Fix login)"]);
    expect(preview.continueAfterRestart).toBe(true);
    expect(preview.items.map((item) => item.key)).toEqual(["app", "agent:codex"]);

    // Without forceAllowed, busy desktop is omitted while agent remains selectable.
    status.set(remote.id, {
      ...ready,
      forceAllowed: false,
      blockers: ["1 active thread (Fix login)"],
      hardBlockers: [],
    });
    const noForceApp = await previewComputer(remote, runner);
    expect(noForceApp.items.map((item) => item.key)).toEqual(["agent:codex"]);
    expect(noForceApp.notes.join(" ")).toContain("restarting with active work");

    // Hard blockers always stay skipped.
    status.set(remote.id, {
      ...ready,
      forceAllowed: true,
      blockers: ["1 active thread (Fix login)", "unfinished transfers (Build)"],
      hardBlockers: ["unfinished transfers (Build)"],
    });
    const hardBlocked = await previewComputer(remote, runner);
    expect(hardBlocked.items).toEqual([]);
    expect(hardBlocked.notes.join(" ")).toContain("unfinished transfers");

    // Running a forced target sends force + expectContinueAfterRestart on restart.
    status.set(remote.id, {
      ...ready,
      forceAllowed: true,
      continueAfterRestart: true,
      blockers: ["1 active thread (Fix login)"],
      hardBlockers: [],
    });
    const seen: Array<{ action: string; options: unknown }> = [];
    runner.request = async (id, cmd, reviewId, options) => {
      if (cmd.action !== "inspect" && cmd.action !== "status") {
        seen.push({ action: cmd.action, options });
      }
      return send(id, cmd, reviewId, options);
    };
    await runBatch([{ ...preview, force: true }], local.id, runner);
    expect(seen).toEqual([
      { action: "download", options: { force: true } },
      { action: "agent", options: { force: true } },
      { action: "restart", options: { force: true, expectContinueAfterRestart: true } },
    ]);
    expect(rows.filter((row) => row.phase === "verified")).toHaveLength(2);
  });

  it("skips a forced target if a hard blocker appears, force permission is revoked, or Continue after a restart turns off", async () => {
    const { runner, status, commands, rows } = scenario();
    status.set(remote.id, {
      ...ready,
      forceAllowed: true,
      continueAfterRestart: true,
      blockers: ["1 active thread (Build)"],
      hardBlockers: [],
    });
    const preview = await previewComputer(remote, runner);
    for (const overrides of [
      { hardBlockers: ["unfinished transfers (Build)"] },
      { forceAllowed: false },
      { continueAfterRestart: false },
    ]) {
      status.set(remote.id, {
        ...ready,
        forceAllowed: true,
        continueAfterRestart: true,
        blockers: ["1 active thread (Build)"],
        hardBlockers: [],
        ...overrides,
      });
      await runBatch([{ ...preview, force: true }], local.id, runner);
      expect(rows.at(-1)?.phase).toBe("skipped");
    }
    expect(commands).toEqual([]);
  });
});
