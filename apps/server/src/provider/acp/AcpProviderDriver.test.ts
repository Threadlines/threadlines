// @effect-diagnostics nodeBuiltinImport:off
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as EffectAcpErrors from "effect-acp/errors";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@threadlines/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { NoOpProviderEventLoggers, ProviderEventLoggers } from "../Layers/ProviderEventLoggers.ts";
import { checkAcpProviderStatus, enrichAcpSnapshot, makeAcpCatalogCache } from "./AcpProvider.ts";
import {
  groupSessionCommands,
  withSessionCommands,
  makeAcpProviderDriver,
  makeAcpProviderMaintenanceResolver,
  resolveAcpBinaryPath,
} from "./AcpProviderDriver.ts";
import { TEST_ACP_DESCRIPTOR as CURSOR_ACP_DESCRIPTOR } from "./TestAcpDescriptor.test-helper.ts";
import { FX_ACP_DESCRIPTOR } from "./FxAcpSupport.ts";

describe("groupSessionCommands", () => {
  it("sends each distinct list once, with the sessions that listed it", () => {
    const usual = [{ name: "goal" }, { name: "compact" }];
    expect(
      groupSessionCommands(
        new Map([
          ["thread-a", usual],
          ["thread-b", [{ name: "goal" }]],
          ["thread-c", [...usual]],
        ]),
      ),
    ).toEqual([
      { sessions: ["thread-a", "thread-c"], commands: usual },
      { sessions: ["thread-b"], commands: [{ name: "goal" }] },
    ]);
  });
});

describe("withSessionCommands", () => {
  const status = { instanceId: "antigravity", models: [] } as unknown as ServerProvider;
  const listed = new Map([["thread-a", [{ name: "goal" }]]]);

  it("drops a list the snapshot carried from before the session ended", () => {
    const stale = withSessionCommands(status, listed);
    expect(stale.sessionCommands).toBeDefined();
    expect(withSessionCommands(stale, new Map()).sessionCommands).toBeUndefined();
  });

  it("keeps the same snapshot when nothing changed, so nothing is published", () => {
    const current = withSessionCommands(status, listed);
    expect(withSessionCommands(current, new Map(listed))).toBe(current);
    expect(withSessionCommands(status, new Map())).toBe(status);
    expect(withSessionCommands(current, new Map([["thread-a", [{ name: "compact" }]]]))).not.toBe(
      current,
    );
  });
});

describe("makeAcpCatalogCache", () => {
  const model = (slug: string) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: { optionDescriptors: [] },
  });
  const probed = { optionDescriptors: [] };
  const options = new Map([["b", probed]]);
  const optionsOf = (cache: ReturnType<typeof makeAcpCatalogCache>, slug: string) =>
    cache.reusable("me", 2)?.find((entry) => entry.slug === slug)?.capabilities;

  it("probes each read once, and keeps a late probe off a newer read", () => {
    const cache = makeAcpCatalogCache();
    cache.remember("me", [model("a"), model("b")], 0);
    const first = cache.claimProbe("me");
    expect(typeof first).toBe("number");
    // Cut short or still running, it is not started again for this read.
    expect(cache.claimProbe("me")).toBe("claimed");
    expect(cache.claimProbe("someone else")).toBe("none");

    cache.remember("me", [model("a"), model("b")], 1);
    cache.rememberCapabilities(first as number, options);
    // The older probe's result doesn't land on the newer read.
    expect(optionsOf(cache, "b")).not.toBe(probed);
    const second = cache.claimProbe("me");
    cache.rememberCapabilities(second as number, options);
    expect(optionsOf(cache, "b")).toBe(probed);
  });

  it("stops reusing a read after six hours or for another identity", () => {
    const cache = makeAcpCatalogCache();
    cache.remember("me", [model("a")], 0);
    expect(cache.reusable("me", 6 * 60 * 60 * 1000 - 1)).toHaveLength(1);
    expect(cache.reusable("me", 6 * 60 * 60 * 1000)).toBeUndefined();
    expect(cache.reusable("someone else", 1)).toBeUndefined();
  });
});

describe("resolveAcpBinaryPath", () => {
  it("keeps explicit paths and unresolvable names untouched", () => {
    expect(
      resolveAcpBinaryPath(CURSOR_ACP_DESCRIPTOR, "/opt/cursor/agent", { PATH: "" }, "linux"),
    ).toBe("/opt/cursor/agent");
    expect(resolveAcpBinaryPath(CURSOR_ACP_DESCRIPTOR, "agent", { PATH: "" }, "linux")).toBe(
      "agent",
    );
  });

  it("leaves fx bare on Windows because it resolves inside WSL", () => {
    expect(
      resolveAcpBinaryPath(FX_ACP_DESCRIPTOR, "fx", { PATH: process.env.PATH ?? "" }, "win32"),
    ).toBe("fx");
  });
});

describe("makeAcpProviderMaintenanceResolver", () => {
  it("offers the platform install only while the bare binary is missing from PATH", () => {
    const resolver = makeAcpProviderMaintenanceResolver(FX_ACP_DESCRIPTOR);
    // A Linux PATH can't be looked through on Windows.
    if (process.platform !== "win32") {
      const tools = mkdtempSync(path.join(os.tmpdir(), "acp-install-tools-"));
      for (const tool of ["bash", "curl"]) {
        writeFileSync(path.join(tools, tool), "#!/bin/sh\n", { mode: 0o755 });
      }
      const missing = resolver.resolve({
        binaryPath: "fx",
        platform: "linux",
        env: { PATH: tools },
      });
      expect(missing.install).toMatchObject({
        executable: "bash",
        command: "curl -fsSL https://fx.sh/setup.sh | bash",
      });
    }

    const resolved = resolver.resolve({
      binaryPath: "fx",
      platform: "linux",
      env: { PATH: "" },
      realCommandPath: "/home/me/.local/bin/fx",
    });
    expect(resolved.install).toBeNull();
    // The update executable depends on the host (WSL on Windows); the shown command does not.
    expect(resolved.update?.command).toBe("fx upgrade");
  });

  it("installs through WSL on Windows for fx and natively for Cursor", () => {
    const resolver = makeAcpProviderMaintenanceResolver(FX_ACP_DESCRIPTOR);
    expect(
      resolver.resolve({ binaryPath: "fx", platform: "win32", env: { PATH: "" } }).install,
    ).toMatchObject({
      executable: "wsl.exe",
      args: ["--", "bash", "-lc", "curl -fsSL https://fx.sh/setup.sh | bash"],
    });
    expect(
      makeAcpProviderMaintenanceResolver(CURSOR_ACP_DESCRIPTOR).resolve({
        binaryPath: "agent",
        platform: "win32",
        env: { PATH: "" },
      }).install,
    ).toMatchObject({ executable: "powershell.exe" });
  });

  it("runs the update with the agent CLI a session would find", () => {
    const binDir = mkdtempSync(path.join(os.tmpdir(), "acp-update-bin-"));
    const agentFile = path.join(
      binDir,
      process.platform === "win32" ? "cursor-agent.cmd" : "cursor-agent",
    );
    writeFileSync(agentFile, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n");
    chmodSync(agentFile, 0o755);

    const update = makeAcpProviderMaintenanceResolver(CURSOR_ACP_DESCRIPTOR).resolve({
      binaryPath: "cursor-agent",
      platform: process.platform,
      env: { PATH: binDir },
    }).update;
    expect(update?.executable.toLowerCase()).toBe(agentFile.toLowerCase());
    expect(update?.args).toEqual(["update"]);
  });

  it.skipIf(process.platform === "win32")(
    "reinstalls with the installer only the copy the installer made",
    () => {
      const writeAgent = (dir: string) => {
        mkdirSync(dir, { recursive: true });
        const file = path.join(dir, "cursor-agent");
        writeFileSync(file, "#!/bin/sh\n");
        chmodSync(file, 0o755);
        return dir;
      };
      const home = mkdtempSync(path.join(os.tmpdir(), "acp-repair-home-"));
      const installerDir = writeAgent(path.join(home, ".local", "bin"));
      const resolver = makeAcpProviderMaintenanceResolver(CURSOR_ACP_DESCRIPTOR);

      const installersCopy = resolver.resolve({
        binaryPath: "cursor-agent",
        platform: process.platform,
        env: { PATH: installerDir, HOME: home },
      });
      // Cursor's own installer, in the instance's home, under the update's lock.
      expect(installersCopy.repair).toMatchObject({
        command: "curl https://cursor.com/install -fsS | bash",
        lockKey: installersCopy.update?.lockKey,
        environmentPatch: { HOME: home },
      });

      // Naming that same file by its path changes nothing about whose copy it is.
      expect(
        resolver.resolve({
          binaryPath: path.join(installerDir, "cursor-agent"),
          platform: process.platform,
          env: { PATH: "", HOME: home },
        }).repair?.command,
      ).toBe("curl https://cursor.com/install -fsS | bash");

      // The same name found somewhere else: the installer would write a second copy.
      const elsewhere = writeAgent(mkdtempSync(path.join(os.tmpdir(), "acp-repair-other-")));
      const emptyHome = mkdtempSync(path.join(os.tmpdir(), "acp-repair-empty-home-"));
      expect(
        resolver.resolve({
          binaryPath: "cursor-agent",
          platform: process.platform,
          env: { PATH: elsewhere, HOME: emptyHome },
        }).repair,
      ).toBeUndefined();
    },
  );

  it("never offers an install for an explicit binary path", () => {
    const resolver = makeAcpProviderMaintenanceResolver(FX_ACP_DESCRIPTOR);
    expect(
      resolver.resolve({ binaryPath: "/opt/missing/fx", platform: "linux", env: { PATH: "" } })
        .install,
    ).toBeNull();
  });
});

it("reads ACP quota with the model catalog when the probe has no usage", async () => {
  const descriptor = {
    ...CURSOR_ACP_DESCRIPTOR,
    spawn: () => ({
      command: process.execPath,
      args: [path.join(import.meta.dirname, "../../../scripts/acp-mock-agent.ts")],
      env: { T3_ACP_MODERN: "quota" },
    }),
  };
  const status = await Effect.runPromise(
    checkAcpProviderStatus(descriptor, { ...descriptor.defaultSettings(), enabled: true }).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Unexpected HTTP request")),
      ),
      Effect.provide(NodeServices.layer),
    ),
  );
  expect(status.planUpgradeUrl).toBe("https://example.org/manage");
  expect(status.accountUsage?.limits[0]?.primary?.usedPercent).toBe(42);
});

it.skipIf(process.platform === "win32")(
  "offers the install once what it needs was added and the agent is checked again",
  async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "acp-install-needs-"));
    const addTool = (name: string) =>
      writeFileSync(path.join(dir, name), "#!/bin/sh\n", { mode: 0o755 });
    addTool("bash");
    let foundMissing: string | undefined;
    const driver = makeAcpProviderDriver({
      ...FX_ACP_DESCRIPTOR,
      probe: () =>
        Effect.succeed({
          installed: false,
          version: null,
          status: "error" as const,
          auth: { status: "unknown" as const },
          message: "fx is not installed.",
          ...(foundMissing ? { installBlocker: foundMissing } : {}),
        }),
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const { snapshot } = yield* driver.create({
          instanceId: ProviderInstanceId.make("fx"),
          displayName: undefined,
          accentColor: undefined,
          environment: ["PATH", "HOME"].map((name) => ({ name, value: dir, sensitive: false })),
          enabled: true,
          config: { enabled: true, binaryPath: "fx", customModels: [] },
        });
        // The install half of the status follows the check itself.
        const checkAgain = snapshot.refresh.pipe(
          Effect.andThen(
            snapshot.getSnapshot.pipe(
              Effect.map(({ versionAdvisory }) => versionAdvisory),
              Effect.repeat({
                until: (advisory) => advisory?.canInstall || advisory?.installBlocker !== undefined,
                schedule: Schedule.spaced("5 millis"),
              }),
            ),
          ),
        );
        expect((yield* checkAgain)?.installBlocker).toBe("Install curl first, then check again.");

        addTool("curl");
        // A tool that wasn't there is looked for again after three seconds.
        const realNow = Date.now;
        vi.spyOn(Date, "now").mockImplementation(() => realNow() + 5_000);
        expect((yield* checkAgain)?.canInstall).toBe(true);

        // What the check itself finds missing (WSL, for fx on Windows) holds it back too.
        foundMissing = "Needs WSL.";
        yield* snapshot.refresh;
        const blocked = yield* snapshot.getSnapshot.pipe(
          Effect.map(({ versionAdvisory }) => versionAdvisory),
          Effect.repeat({
            until: (advisory) => advisory?.installBlocker !== undefined,
            schedule: Schedule.spaced("5 millis"),
          }),
        );
        expect(blocked).toMatchObject({ canInstall: false, installBlocker: "Needs WSL." });
      }).pipe(
        Effect.ensuring(Effect.sync(() => vi.restoreAllMocks())),
        Effect.scoped,
        Effect.provide(
          ServerConfig.layerTest(dir, { prefix: "acp-install-needs-state-" }).pipe(
            Layer.provideMerge(NodeServices.layer),
            Layer.provideMerge(
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make(() => Effect.die("no network expected")),
              ),
            ),
            Layer.provideMerge(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
            Layer.provideMerge(ServerSettingsService.layerTest()),
          ),
        ),
      ),
    );
  },
);

describe("checkAcpProviderStatus while turned off", () => {
  it("looks for the agent on disk without starting it, and leaves fx inside WSL alone", async () => {
    const binDir = mkdtempSync(path.join(os.tmpdir(), "acp-detect-bin-"));
    const agentFile = path.join(binDir, process.platform === "win32" ? "agent.cmd" : "agent");
    writeFileSync(agentFile, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n");
    chmodSync(agentFile, 0o755);
    const spawned: string[] = [];
    const run = <A, E>(
      effect: Effect.Effect<
        A,
        E,
        ChildProcessSpawner.ChildProcessSpawner | HttpClient.HttpClient | NodeServices.NodeServices
      >,
    ) =>
      Effect.runPromise(
        effect.pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              spawned.push(String(command));
              return Effect.die("A turned-off agent must not be started");
            }),
          ),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("A turned-off agent must not reach the network")),
          ),
          Effect.provide(NodeServices.layer),
        ),
      );
    const env = { PATH: binDir, PATHEXT: ".COM;.EXE;.BAT;.CMD" };

    const cursor = await run(
      checkAcpProviderStatus(
        CURSOR_ACP_DESCRIPTOR,
        { enabled: false, binaryPath: "agent", apiEndpoint: "", teamId: "", customModels: [] },
        env,
      ),
    );
    expect(cursor.status).toBe("disabled");
    expect(cursor.detection?.status).toBe("found");
    expect(cursor.detection?.path?.toLowerCase()).toBe(agentFile.toLowerCase());

    const fx = await run(
      checkAcpProviderStatus(
        FX_ACP_DESCRIPTOR,
        { enabled: false, binaryPath: "fx", customModels: [] },
        env,
        "win32",
      ),
    );
    expect(fx.detection).toEqual({
      status: "unknown",
      reason: "fx runs inside WSL on Windows. Turn it on to check.",
    });
    expect(spawned).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")(
  "checkAcpProviderStatus for an agent that cannot start",
  () => {
    /** A stand-in agent that dies the way a half-installed CLI does, whatever it is asked. */
    const brokenAgent = (name: string) => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "acp-broken-agent-"));
      const file = path.join(dir, name);
      writeFileSync(
        file,
        `#!/bin/sh\necho "$@" >> "${dir}/calls"\necho "Error: Cannot find module './core.js'" >&2\nexit 1\n`,
      );
      chmodSync(file, 0o755);
      return {
        file,
        calls: () => readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n"),
      };
    };
    const run = <A, E>(
      effect: Effect.Effect<A, E, HttpClient.HttpClient | NodeServices.NodeServices>,
    ) =>
      Effect.runPromise(
        effect.pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("A broken agent has nothing to look up")),
          ),
          Effect.provide(NodeServices.layer),
        ),
      );

    it("reports broken binaries and does not open a session to list models", async () => {
      const fxAgent = brokenAgent("fx");
      const fx = await run(
        checkAcpProviderStatus(
          FX_ACP_DESCRIPTOR,
          { enabled: true, binaryPath: fxAgent.file, customModels: [] },
          { PATH: process.env.PATH },
        ),
      );
      expect(fx).toMatchObject({
        installed: true,
        runnable: false,
        status: "error",
        message: "fx is installed but cannot start. Cannot find module './core.js'",
      });
      expect(fxAgent.calls()).toEqual(["--version"]);
    });

    it("bypasses the reusable in-memory catalog cache when probe sets bypassCatalogCache", async () => {
      const cache = makeAcpCatalogCache();
      const staleModels = [
        {
          slug: "gemini-4-neon",
          name: "Gemini 4 Neon",
          isCustom: false,
          capabilities: { optionDescriptors: [] },
        },
      ];
      cache.remember(
        "1.5.26\u0000authenticated\u0000oauth-personal\u0000\u0000",
        staleModels,
        Date.now(),
        {
          capabilitiesProbed: true,
        },
      );

      const descriptor = {
        ...FX_ACP_DESCRIPTOR,
        probe: () =>
          Effect.succeed({
            installed: true,
            version: "1.5.26",
            status: "ready" as const,
            auth: { status: "authenticated" as const, type: "oauth-personal" },
            bypassCatalogCache: true,
          }),
        spawn: () =>
          Effect.fail(
            new EffectAcpErrors.AcpSpawnError({
              command: "fx",
              cause: "forced discovery attempt",
            }),
          ),
      };

      const snapshot = await run(
        checkAcpProviderStatus(
          descriptor,
          { enabled: true, binaryPath: "fx", customModels: [] },
          { PATH: process.env.PATH },
          process.platform,
          { cache, reuse: true },
        ),
      );
      // Reusing the cache would have returned `staleModels` without running discovery.
      expect(snapshot.models).toEqual([]);
      expect(snapshot.message).toContain("discovery failed");
    });
  },
);

describe("enrichAcpSnapshot", () => {
  it("preserves out-of-band accountUsage patches when applying version advisory via updateSnapshot", async () => {
    const initial: ServerProvider = {
      instanceId: ProviderInstanceId.make("cursor"),
      driver: ProviderDriverKind.make("cursor"),
      displayName: "Cursor",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated", type: "oauth-personal" },
      checkedAt: "2026-11-24T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    };
    const usage: NonNullable<ServerProvider["accountUsage"]> = {
      source: "grok-billing",
      checkedAt: "2026-11-24T00:00:01.000Z",
      primaryLimitId: "antigravity",
      limits: [
        {
          limitId: "antigravity",
          limitName: "Antigravity usage",
          scoped: [
            {
              scopeLabel: "Gemini",
              usedPercent: 12,
              remainingPercent: 88,
            },
          ],
        },
      ],
    };
    // Out-of-band patch landed on the live snapshot before enrichment finished.
    let live: ServerProvider = { ...initial, accountUsage: usage };
    await Effect.runPromise(
      enrichAcpSnapshot({
        descriptor: { ...CURSOR_ACP_DESCRIPTOR, modelCapabilitiesVaryByModel: false },
        settings: {
          enabled: true,
          binaryPath: "agent",
          apiEndpoint: "",
          teamId: "",
          customModels: [],
        },
        snapshot: initial,
        maintenanceCapabilities: {
          ...CURSOR_ACP_DESCRIPTOR.maintenance,
          packageName: null,
        },
        publishSnapshot: () => Effect.die("expected updateSnapshot to be used"),
        updateSnapshot: (update) =>
          Effect.sync(() => {
            live = update(live);
          }),
        stampIdentity: (next) => next,
        httpClient: HttpClient.make(() => Effect.die("no network expected")),
      }).pipe(Effect.provide(NodeServices.layer)),
    );
    expect(live.accountUsage).toEqual(usage);
    expect(live.versionAdvisory?.currentVersion).toBe("1.0.0");
  });
});
