import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";
import * as NodeFs from "node:fs/promises";
import { homedir } from "node:os";
import { PtyAdapter } from "./../terminal/Services/PTY.ts";
import { canMakeSymlinks } from "../testUtils/symlinks.ts";
import type * as CodexSchema from "effect-codex-app-server/schema";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ServerSettings,
  type ServerSettings as ServerSettingsContract,
} from "@threadlines/contracts";

import {
  codexMarketplaceLoadErrorMessage,
  codexMcpLoginCommandForDisplay,
  codexSkillConfigWriteParams,
  deriveClaudePluginGitHubOwner,
  claudePluginSkillRoots,
  derivePluginBackedSkillBundle,
  isCodexAppsDirectoryAccessDeniedError,
  mapCodexHooks,
  mapCodexMcpServers,
  mapCodexInstalledApps,
  mergeCodexAppSources,
  mapCodexPluginInventory,
  mapCodexPluginDetail,
  parseClaudeMarketplaceManifest,
  parseClaudeMarketplaceList,
  parseClaudeMcpList,
  parseClaudePluginDetails,
  parseClaudePluginList,
  getProviderExtensionOperationStatus,
  invalidateCodexAppsCache,
  invalidateCodexAppsCacheForInstance,
  readProviderInstructionFiles,
  readProviderExtensionsInventory,
  readProviderExtensionSkill,
  readProviderExtensionPlugin,
  createProviderExtensionSkill,
  deleteProviderExtensionSkill,
  removeProviderExtensionMcpServer,
  saveProviderExtensionMcpServer,
  setProviderExtensionMcpServerEnabled,
  setProviderExtensionMcpServerPreload,
  setProviderExtensionMcpToolPolicy,
  setProviderExtensionPluginEnabled,
  setProviderExtensionSkillEnabled,
  uninstallProviderExtensionPlugin,
  parseClaudeEnabledPlugins,
  parseClaudeHooks,
  parseSkillFrontMatter,
  skillDirectoryUnderRoots,
  annotateClaudeSkillCapabilities,
  refreshProviderExtensionPluginMarketplaces,
  startProviderExtensionMcpOAuth,
  writeInstructionFile,
} from "./providerExtensions.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Claude's `mcp login` needs a terminal, so the action spawns through the PTY adapter. This stub
 * records what was launched and reports whatever exit code the test wants.
 */
const OPERATION_SETTLE_TIMEOUT_MS = 5_000;
const OPERATION_POLL_INTERVAL_MS = 15;
const OPERATION_FAST_YIELDS = 10;

const waitOperationTick = (attempt: number) =>
  attempt < OPERATION_FAST_YIELDS
    ? Effect.yieldNow
    : Effect.promise(
        () => new Promise<void>((resolve) => setTimeout(resolve, OPERATION_POLL_INTERVAL_MS)),
      );

/** Waits for a still-running operation to reach the message a step is expected to publish. */
const awaitOperationMessage = Effect.fn(function* (operationId: string, pattern: RegExp) {
  const deadline = Date.now() + OPERATION_SETTLE_TIMEOUT_MS;
  for (let attempt = 0; ; attempt += 1) {
    const status = yield* getProviderExtensionOperationStatus({ operationId });
    if (pattern.test(status.message ?? "")) return status;
    if (Date.now() >= deadline) return status;
    yield* waitOperationTick(attempt);
  }
});

const settleOperation = Effect.fn(function* (operationId: string) {
  const deadline = Date.now() + OPERATION_SETTLE_TIMEOUT_MS;
  for (let attempt = 0; ; attempt += 1) {
    const status = yield* getProviderExtensionOperationStatus({ operationId });
    if (status.status !== "running") return status;
    if (Date.now() >= deadline) return status;
    yield* waitOperationTick(attempt);
  }
});

function makeStubPtyLayer(options?: {
  readonly exitCode?: number;
  readonly output?: string;
  readonly calls?: Array<{ readonly shell: string; readonly args: ReadonlyArray<string> }>;
}) {
  return Layer.succeed(PtyAdapter, {
    spawn: (input) =>
      Effect.sync(() => {
        options?.calls?.push({ shell: input.shell, args: input.args ?? [] });
        let onExit: ((event: { exitCode: number; signal: number | null }) => void) | null = null;
        let onData: ((data: string) => void) | null = null;
        queueMicrotask(() => {
          if (options?.output) onData?.(options.output);
          onExit?.({ exitCode: options?.exitCode ?? 0, signal: null });
        });
        return {
          pid: 4242,
          write: () => {},
          resize: () => {},
          kill: () => {},
          onData: (callback) => {
            onData = callback;
            return () => {
              onData = null;
            };
          },
          onExit: (callback) => {
            onExit = callback;
            return () => {
              onExit = null;
            };
          },
        };
      }),
  });
}
const decodeServerSettings = Schema.decodeSync(ServerSettings);

function makeNeverFinishingProcess() {
  let finish: ((exitCode: ChildProcessSpawner.ExitCode) => void) | null = null;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    exitCode: Effect.callback<ChildProcessSpawner.ExitCode>((resume) => {
      finish = (exitCode) => resume(Effect.succeed(exitCode));
      return Effect.sync(() => {
        finish = null;
      });
    }),
    isRunning: Effect.succeed(true),
    kill: () =>
      Effect.sync(() => {
        finish?.(ChildProcessSpawner.ExitCode(143));
      }),
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
}

function getErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const record = error as { cause?: unknown; code?: unknown; reason?: unknown };
  if (typeof record.code === "string") return record.code;
  if (record.cause && typeof record.cause === "object") {
    const causeCode = (record.cause as { code?: unknown }).code;
    if (typeof causeCode === "string") return causeCode;
  }
  if (record.reason && typeof record.reason === "object") {
    const reason = record.reason as { cause?: unknown; code?: unknown };
    if (typeof reason.code === "string") return reason.code;
    if (reason.cause && typeof reason.cause === "object") {
      const reasonCauseCode = (reason.cause as { code?: unknown }).code;
      if (typeof reasonCauseCode === "string") return reasonCauseCode;
    }
  }
  return undefined;
}

function isUnavailableWindowsSymlink(error: unknown) {
  return process.platform === "win32" && getErrorCode(error) === "EPERM";
}

function makeProcessResult(stdout: string, stderr = "", code = 0) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(456),
    stdout: Stream.make(encoder.encode(stdout)),
    stderr: Stream.make(encoder.encode(stderr)),
    all: Stream.empty,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
}

/**
 * In-memory `codex app-server` peer speaking newline-delimited JSON-RPC over the fake process's
 * stdio. Each request is answered synchronously from `handlers`; mapping a method to "never"
 * leaves that request pending, which is how a hung backend call is reproduced. Received method
 * names are recorded so tests can assert which requests the inventory actually issued.
 */
function makeCodexAppServerPeer(
  handlers: Record<string, ((params: unknown) => unknown) | "never">,
) {
  const calls: Array<string> = [];
  const spawn = Effect.gen(function* () {
    const stdout = yield* Queue.unbounded<Uint8Array>();
    let pendingInput = "";
    let finish: ((exitCode: ChildProcessSpawner.ExitCode) => void) | null = null;
    const handleLine = (line: string): ReadonlyArray<unknown> => {
      const trimmed = line.trim();
      if (trimmed.length === 0) return [];
      const message = JSON.parse(trimmed) as {
        readonly id?: number | string;
        readonly method?: string;
        readonly params?: unknown;
      };
      if (typeof message.method !== "string") return [];
      calls.push(message.method);
      if (message.id === undefined) return [];
      const handler = handlers[message.method];
      if (handler === "never") return [];
      if (handler === undefined) {
        return [
          {
            id: message.id,
            error: { code: -32601, message: `Unhandled request: ${message.method}` },
          },
        ];
      }
      return [{ id: message.id, result: handler(message.params) }];
    };
    return ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(789),
      stdout: Stream.fromQueue(stdout),
      stderr: Stream.empty,
      all: Stream.empty,
      exitCode: Effect.callback<ChildProcessSpawner.ExitCode>((resume) => {
        finish = (exitCode) => resume(Effect.succeed(exitCode));
        return Effect.sync(() => {
          finish = null;
        });
      }),
      isRunning: Effect.succeed(true),
      kill: () =>
        Effect.sync(() => {
          finish?.(ChildProcessSpawner.ExitCode(143));
        }),
      stdin: Sink.forEach((chunk: Uint8Array | string) =>
        Effect.suspend(() => {
          pendingInput += typeof chunk === "string" ? chunk : decoder.decode(chunk);
          const lines = pendingInput.split("\n");
          pendingInput = lines.pop() ?? "";
          const responses = lines.flatMap(handleLine);
          return Effect.forEach(responses, (response) =>
            Queue.offer(stdout, encoder.encode(`${JSON.stringify(response)}\n`)),
          );
        }),
      ),
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    });
  });
  return { calls, spawner: ChildProcessSpawner.make(() => spawn) };
}

const codexInventoryPeerHandlers: Record<string, ((params: unknown) => unknown) | "never"> = {
  initialize: () => ({
    userAgent: "mock-codex-app-server",
    codexHome: process.cwd(),
    platformFamily: process.platform === "win32" ? "windows" : "unix",
    platformOs: process.platform === "darwin" ? "macos" : process.platform,
  }),
  "plugin/list": () => ({ marketplaces: [] }),
  "plugin/installed": () => ({ marketplaces: [] }),
  "skills/list": () => ({ data: [] }),
  "hooks/list": () => ({ data: [] }),
  "mcpServerStatus/list": () => ({ data: [] }),
  "app/list": () => ({ data: [] }),
  "app/installed": () => ({ apps: [] }),
};

function makeSettings(overrides: Record<string, unknown> = {}): ServerSettingsContract {
  return decodeServerSettings({
    providers: {
      codex: { enabled: true, binaryPath: "codex" },
      claudeAgent: { enabled: false },
      cursor: { enabled: false },
      opencode: { enabled: false },
    },
    ...overrides,
  });
}

function claudeInventoryProcessFor(args: ReadonlyArray<string>) {
  if (args[0] === "plugin" && args[1] === "list") {
    return makeProcessResult('{"installed":[],"available":[]}');
  }
  if (args[0] === "mcp" && args[1] === "list") {
    return makeProcessResult("");
  }
  if (args[0] === "plugin" && (args[1] === "enable" || args[1] === "disable")) {
    return makeProcessResult(`Successfully ${args[1]}d plugin: ${args[2] ?? ""}`);
  }
  return makeProcessResult("", `unexpected claude command: ${args.join(" ")}`, 1);
}

/** A Claude-only settings object rooted at a throwaway home, which every skill test needs. */
function makeClaudeSkillSettings(claudeHome: string): ServerSettingsContract {
  return makeSettings({
    providers: {
      codex: { enabled: false },
      claudeAgent: { enabled: true, binaryPath: "claude", homePath: claudeHome },
      cursor: { enabled: false },
      opencode: { enabled: false },
    },
  });
}

const CLAUDE_SKILL_PROVIDER = ProviderInstanceId.make("claudeAgent");

describe("provider extensions inventory", () => {
  it("treats Codex app-directory 403s as optional inventory misses", () => {
    assert.equal(
      isCodexAppsDirectoryAccessDeniedError(
        new Error("failed to list apps: Request failed with status 403 Forbidden: <html>"),
      ),
      true,
    );
    assert.equal(
      isCodexAppsDirectoryAccessDeniedError(
        new Error("failed to list apps: Request failed with status 500 Internal Server Error"),
      ),
      false,
    );
  });

  it("maps Codex marketplaces, featured plugins, and plugin icons", () => {
    const inventory = mapCodexPluginInventory({
      featuredPluginIds: ["analytics"],
      marketplaceLoadErrors: [
        {
          marketplacePath: "/plugins/catalog/marketplace.json",
          message: " stale catalog ",
        },
      ],
      marketplaces: [
        {
          name: "catalog",
          path: "/plugins/catalog/marketplace.json",
          interface: { displayName: " Example Catalog " },
          plugins: [
            {
              id: "analytics",
              name: "Analytics",
              authPolicy: "ON_USE",
              enabled: true,
              installed: true,
              installPolicy: "AVAILABLE",
              source: { type: "remote" },
              version: "2.0.0",
              localVersion: "1.5.0",
              keywords: [" metrics ", "", "insights"],
              interface: {
                capabilities: [],
                screenshotUrls: [],
                screenshots: [],
                developerName: " Example Labs ",
                category: "Data",
                websiteUrl: " https://example.com/analytics ",
                shortDescription: "Understand product usage",
                logoUrl: " https://example.com/analytics.png ",
                logo: "/plugins/catalog/analytics/logo.png",
              },
            },
            {
              id: "category-only",
              name: "Category Only",
              authPolicy: "ON_INSTALL",
              enabled: false,
              installed: false,
              installPolicy: "AVAILABLE",
              source: { type: "remote" },
              version: "3.0.0",
              interface: {
                capabilities: [],
                screenshotUrls: [],
                screenshots: [],
                category: "Productivity",
              },
            },
          ],
        },
      ],
    });

    assert.deepEqual(inventory.plugins, [
      {
        id: "analytics",
        name: "Analytics",
        displayName: undefined,
        description: "Understand product usage",
        enabled: true,
        installed: true,
        source: "Remote catalog",
        authPolicy: "ON_USE",
        installPolicy: "AVAILABLE",
        availability: undefined,
        marketplaceName: "catalog",
        marketplacePath: "/plugins/catalog/marketplace.json",
        version: "1.5.0",
        availableVersion: "2.0.0",
        developerName: "Example Labs",
        category: "Data",
        websiteUrl: "https://example.com/analytics",
        keywords: ["metrics", "insights"],
        iconUrl: "https://example.com/analytics.png",
        iconPath: "/plugins/catalog/analytics/logo.png",
        featured: true,
      },
      {
        id: "category-only",
        name: "Category Only",
        displayName: undefined,
        description: undefined,
        enabled: false,
        installed: false,
        source: "Remote catalog",
        authPolicy: "ON_INSTALL",
        installPolicy: "AVAILABLE",
        availability: undefined,
        marketplaceName: "catalog",
        marketplacePath: "/plugins/catalog/marketplace.json",
        version: "3.0.0",
        category: "Productivity",
      },
    ]);
    assert.deepEqual(inventory.marketplaces, [
      {
        name: "catalog",
        displayName: "Example Catalog",
        source: "/plugins/catalog/marketplace.json",
        path: "/plugins/catalog/marketplace.json",
        pluginCount: 2,
        installedPluginCount: 1,
        remote: false,
        removable: true,
        loadError: "stale catalog",
      },
    ]);
  });

  it.effect("prefers an installable local plugin over its uninstalled remote mirror", () => {
    const marketplacePath = `${process.cwd()}/.codex/plugins/openai-curated/marketplace.json`;
    const pluginPath = `${process.cwd()}/.codex/plugins/openai-curated/posthog`;
    const pluginListParams: unknown[] = [];
    const peer = makeCodexAppServerPeer({
      ...codexInventoryPeerHandlers,
      "plugin/list": (params) => {
        pluginListParams.push(params);
        const marketplaceKinds = (params as { readonly marketplaceKinds?: ReadonlyArray<string> })
          .marketplaceKinds;
        if (marketplaceKinds?.includes("local")) {
          return {
            marketplaces: [
              {
                name: "openai-curated",
                path: marketplacePath,
                plugins: [
                  {
                    id: "posthog@openai-curated",
                    name: "posthog",
                    authPolicy: "ON_INSTALL",
                    enabled: true,
                    installed: false,
                    installPolicy: "AVAILABLE",
                    localVersion: "0.1.2",
                    source: { type: "local", path: pluginPath },
                  },
                ],
              },
            ],
          };
        }
        return {
          marketplaces: [
            {
              name: "openai-curated-remote",
              plugins: [
                {
                  id: "posthog@openai-curated-remote",
                  name: "posthog",
                  authPolicy: "ON_INSTALL",
                  enabled: true,
                  installed: false,
                  installPolicy: "AVAILABLE",
                  source: { type: "remote" },
                  version: "1.0.0",
                },
                {
                  id: "remote-only@openai-curated-remote",
                  name: "remote-only",
                  authPolicy: "ON_USE",
                  enabled: true,
                  installed: false,
                  installPolicy: "AVAILABLE",
                  source: { type: "remote" },
                  version: "1.0.0",
                },
              ],
            },
          ],
        };
      },
    });
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, peer.spawner);

    return Effect.gen(function* () {
      invalidateCodexAppsCache();
      const result = yield* readProviderExtensionsInventory({
        request: { cwd: process.cwd(), includeMcpServers: false, includeApps: false },
        settings: makeSettings(),
        providers: [],
      });
      const codex = result.providers.find(
        (provider) => provider.instanceId === ProviderInstanceId.make("codex"),
      );
      const posthog = codex?.plugins.filter((plugin) => plugin.name === "posthog") ?? [];
      const remoteOnly = codex?.plugins.find((plugin) => plugin.name === "remote-only");

      assert.equal(codex?.status, "ready");
      assert.equal(pluginListParams.length, 2);
      assert.equal(
        pluginListParams.some(
          (params) =>
            (params as { readonly marketplaceKinds?: ReadonlyArray<string> })
              .marketplaceKinds?.[0] === "local",
        ),
        true,
      );
      assert.equal(posthog.length, 1);
      assert.equal(posthog[0]?.id, "posthog@openai-curated");
      assert.equal(posthog[0]?.marketplacePath, marketplacePath);
      assert.equal(posthog[0]?.remoteMarketplaceName, undefined);
      assert.equal(remoteOnly?.remoteMarketplaceName, "openai-curated-remote");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  // The full list runs to thousands of remote plugins on a real account; only Browse needs it.
  it.effect("reads only installed Codex plugins until the store is asked for", () => {
    const marketplacePath = `${process.cwd()}/.codex/plugins/team/marketplace.json`;
    const pluginListParams: unknown[] = [];
    const peer = makeCodexAppServerPeer({
      ...codexInventoryPeerHandlers,
      "plugin/installed": () => ({
        marketplaces: [
          {
            name: "openai-curated-remote",
            plugins: [
              {
                id: "github@openai-curated-remote",
                name: "github",
                authPolicy: "ON_USE",
                enabled: true,
                installed: true,
                installPolicy: "AVAILABLE",
                source: { type: "remote" },
                version: "1.0.0",
              },
            ],
          },
        ],
      }),
      "plugin/list": (params) => {
        pluginListParams.push(params);
        return {
          marketplaces: [
            {
              name: "team",
              path: marketplacePath,
              plugins: [
                {
                  id: "lint@team",
                  name: "lint",
                  authPolicy: "ON_USE",
                  enabled: true,
                  installed: false,
                  installPolicy: "AVAILABLE",
                  source: { type: "local", path: `${process.cwd()}/lint` },
                },
              ],
            },
          ],
        };
      },
    });
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, peer.spawner);

    return Effect.gen(function* () {
      invalidateCodexAppsCache();
      const result = yield* readProviderExtensionsInventory({
        request: {
          cwd: process.cwd(),
          includeMcpServers: false,
          includeApps: false,
          includePluginCatalog: false,
        },
        settings: makeSettings(),
        providers: [],
      });
      const codex = result.providers.find(
        (provider) => provider.instanceId === ProviderInstanceId.make("codex"),
      );

      assert.equal(codex?.status, "ready");
      assert.equal(codex?.pluginCatalogStatus, "deferred");
      assert.deepEqual(
        codex?.plugins.map((plugin) => plugin.id),
        ["github@openai-curated-remote"],
      );
      // The local catalog still names every marketplace; the full store is never listed.
      assert.deepEqual(
        pluginListParams.map(
          (params) =>
            (params as { readonly marketplaceKinds?: ReadonlyArray<string> }).marketplaceKinds,
        ),
        [["local"]],
      );
      assert.deepEqual(
        codex?.marketplaces.map((marketplace) => ({
          name: marketplace.name,
          pluginCount: marketplace.pluginCount,
          installedPluginCount: marketplace.installedPluginCount,
        })),
        [
          { name: "openai-curated-remote", pluginCount: undefined, installedPluginCount: 1 },
          { name: "team", pluginCount: 1, installedPluginCount: 0 },
        ],
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  it.effect("falls back to the full list on a Codex without plugin/installed", () => {
    const { "plugin/installed": _missingOnOlderCodex, ...olderCodexHandlers } =
      codexInventoryPeerHandlers;
    const peer = makeCodexAppServerPeer({
      ...olderCodexHandlers,
      "plugin/list": (params) =>
        (params as { readonly marketplaceKinds?: ReadonlyArray<string> }).marketplaceKinds
          ? { marketplaces: [] }
          : {
              marketplaces: [
                {
                  name: "openai-curated-remote",
                  plugins: [
                    {
                      id: "github@openai-curated-remote",
                      name: "github",
                      authPolicy: "ON_USE",
                      enabled: true,
                      installed: true,
                      installPolicy: "AVAILABLE",
                      source: { type: "remote" },
                      version: "1.0.0",
                    },
                    {
                      id: "linear@openai-curated-remote",
                      name: "linear",
                      authPolicy: "ON_USE",
                      enabled: true,
                      installed: false,
                      installPolicy: "AVAILABLE",
                      source: { type: "remote" },
                      version: "1.0.0",
                    },
                  ],
                },
              ],
            },
    });
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, peer.spawner);

    return Effect.gen(function* () {
      invalidateCodexAppsCache();
      const result = yield* readProviderExtensionsInventory({
        request: {
          cwd: process.cwd(),
          includeMcpServers: false,
          includeApps: false,
          includePluginCatalog: false,
        },
        settings: makeSettings(),
        providers: [],
      });
      const codex = result.providers.find(
        (provider) => provider.instanceId === ProviderInstanceId.make("codex"),
      );

      // Remote installs are not in the local catalog, so dropping to it alone would lose them.
      assert.equal(codex?.status, "ready");
      assert.deepEqual(
        codex?.plugins.map((plugin) => plugin.id),
        ["github@openai-curated-remote"],
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  it("lists hooks from Codex and from Claude's settings files", () => {
    const codex = mapCodexHooks({
      data: [
        {
          cwd: "/repo",
          hooks: [
            {
              key: "user:pre-tool:0",
              eventName: "preToolUse",
              handlerType: "command",
              command: "./scripts/check.sh",
              matcher: "shell",
              enabled: true,
              trustStatus: "untrusted",
              source: "user",
              sourcePath: "/home/me/.codex/config.toml",
              currentHash: "abc",
              displayOrder: 0,
              isManaged: false,
              timeoutSec: 60,
            },
          ],
          errors: [{ path: "/repo/.codex/config.toml", message: "unknown event" }],
          warnings: [],
        },
      ],
    });
    assert.deepEqual(codex.hooks, [
      {
        key: "user:pre-tool:0",
        event: "preToolUse",
        handler: "command",
        source: "user",
        enabled: true,
        trustStatus: "untrusted",
        matcher: "shell",
        command: "./scripts/check.sh",
        sourcePath: "/home/me/.codex/config.toml",
      },
    ]);
    assert.equal(codex.message, "/repo/.codex/config.toml: unknown event");

    const claude = parseClaudeHooks(
      {
        hooks: {
          PostToolUse: [
            { matcher: "Edit|Write", hooks: [{ type: "command", command: "pnpm fmt" }] },
          ],
          // A handler type Threadlines does not model still shows up rather than vanishing.
          Stop: [{ hooks: [{ type: "http", url: "https://example.com/stop" }] }],
        },
      },
      { source: "project", sourcePath: "/repo/.claude/settings.json" },
    );
    assert.deepEqual(
      claude.map((hook) => ({
        event: hook.event,
        handler: hook.handler,
        matcher: hook.matcher,
        command: hook.command,
      })),
      [
        { event: "PostToolUse", handler: "command", matcher: "Edit|Write", command: "pnpm fmt" },
        {
          event: "Stop",
          handler: "other",
          matcher: undefined,
          command: "https://example.com/stop",
        },
      ],
    );
  });

  it("maps typed Codex plugin detail and sorts its component inventory", () => {
    const detail = mapCodexPluginDetail({
      appTemplates: [
        {
          templateId: "warehouse-template",
          name: "Warehouse",
          category: "Data",
          description: "Connect a warehouse",
          materializedAppIds: [],
        },
      ],
      apps: [
        {
          id: "dashboard-app",
          name: "Dashboard",
          category: "Analytics",
          description: "Open dashboards",
        },
      ],
      description: "Installed analytics toolkit",
      hooks: [{ eventName: "postToolUse", key: "record-usage" }],
      marketplaceName: "catalog",
      marketplacePath: "/plugins/catalog",
      mcpServers: ["metrics-api"],
      scheduledTasks: [
        {
          key: "weekly-report",
          name: "Weekly report",
          prompt: "Summarize usage",
          schedule: { type: "weekly", days: ["MO", "FR"], time: "09:00" },
        },
      ],
      shareUrl: null,
      skills: [
        {
          name: "summarize",
          description: "Summarize product usage",
          enabled: true,
          path: "/plugins/analytics/skills/summarize/SKILL.md",
          shortDescription: "Summarize usage",
        },
        {
          name: "analyze",
          description: "Analyze funnels",
          enabled: false,
        },
      ],
      summary: {
        authPolicy: "ON_USE",
        enabled: true,
        id: "analytics",
        installPolicy: "AVAILABLE",
        installed: true,
        interface: {
          capabilities: [],
          screenshotUrls: [],
          screenshots: [],
          displayName: "Analytics Toolkit",
          developerName: "Example Labs",
          websiteUrl: "https://example.com/analytics",
          shortDescription: "Remote description",
        },
        localVersion: "1.5.0",
        name: "Analytics",
        shareContext: {
          remotePluginId: "remote-analytics",
          shareUrl: "https://example.com/share/analytics",
        },
        source: { type: "remote" },
        version: "2.0.0",
      },
    } satisfies CodexSchema.V2PluginReadResponse__PluginDetail);

    assert.deepEqual(detail, {
      pluginId: "analytics",
      name: "Analytics",
      displayName: "Analytics Toolkit",
      description: "Installed analytics toolkit",
      version: "1.5.0",
      developerName: "Example Labs",
      websiteUrl: "https://example.com/analytics",
      marketplaceName: "catalog",
      marketplacePath: "/plugins/catalog",
      shareUrl: "https://example.com/share/analytics",
      components: [
        {
          kind: "skill",
          name: "analyze",
          description: "Analyze funnels",
          enabled: false,
        },
        {
          kind: "skill",
          name: "summarize",
          description: "Summarize usage",
          path: "/plugins/analytics/skills/summarize/SKILL.md",
          enabled: true,
        },
        { kind: "hook", name: "record-usage", detail: "postToolUse" },
        { kind: "mcpServer", name: "metrics-api" },
        {
          kind: "app",
          name: "Dashboard",
          description: "Open dashboards",
          detail: "Analytics",
        },
        {
          kind: "appTemplate",
          name: "Warehouse",
          description: "Connect a warehouse",
          detail: "Data",
        },
        {
          kind: "scheduledTask",
          name: "Weekly report",
          detail: "MO, FR at 09:00",
        },
      ],
    });
  });

  it("summarizes and sanitizes Codex marketplace load failures", () => {
    const message = codexMarketplaceLoadErrorMessage({
      marketplaceLoadErrors: [
        { marketplacePath: "/path/one", message: "bad\nmanifest" },
        { marketplacePath: "/path/two", message: "not found" },
        { marketplacePath: "/path/three", message: "permission denied" },
        { marketplacePath: "/path/four", message: "invalid source" },
      ],
      marketplaces: [],
    });

    assert.equal(
      message,
      "Failed to load 4 plugin marketplaces: /path/one (bad manifest), /path/two (not found), /path/three (permission denied), +1 more.",
    );
    assert.equal(codexMarketplaceLoadErrorMessage({ marketplaces: [] }), undefined);
  });

  it("parses Claude plugin JSON inventory with installed and marketplace entries", () => {
    const plugins = parseClaudePluginList(
      JSON.stringify({
        installed: [
          {
            id: "supabase@claude-plugins-official",
            version: "0.1.9",
            scope: "user",
            enabled: false,
            installPath: "C:\\Users\\wilfr\\.claude\\plugins\\cache\\supabase\\0.1.9",
            installedAt: "2026-04-20T08:59:41.934Z",
            lastUpdated: "2026-05-29T03:28:06.201Z",
          },
        ],
        available: [
          {
            pluginId: "supabase@claude-plugins-official",
            name: "supabase",
            description: "Supabase MCP integration",
            marketplaceName: "claude-plugins-official",
            source: { url: "https://github.com/supabase-community/supabase-plugin.git" },
            installCount: 100599,
          },
          {
            pluginId: "vercel@claude-plugins-official",
            name: "vercel",
            description: "Vercel integration",
            marketplaceName: "claude-plugins-official",
          },
        ],
      }),
    );

    assert.equal(plugins[0]?.id, "supabase@claude-plugins-official");
    assert.equal(plugins[0]?.name, "supabase");
    assert.equal(plugins[0]?.enabled, false);
    assert.equal(plugins[0]?.installed, true);
    assert.equal(plugins[0]?.description, "Supabase MCP integration");
    assert.equal(plugins[0]?.installCount, 100599);
    assert.equal(plugins[1]?.id, "vercel@claude-plugins-official");
    assert.equal(plugins[1]?.installed, false);
  });

  it("parses Claude marketplaces and derives plugin counts from plugin inventory", () => {
    const plugins = parseClaudePluginList(
      JSON.stringify({
        installed: [
          {
            id: "supabase@claude-plugins-official",
            enabled: true,
          },
        ],
        available: [
          {
            pluginId: "supabase@claude-plugins-official",
            name: "supabase",
          },
          {
            pluginId: "vercel@claude-plugins-official",
            name: "vercel",
          },
        ],
      }),
    );

    assert.deepEqual(
      parseClaudeMarketplaceList(
        JSON.stringify([
          {
            name: "claude-plugins-official",
            source: "github",
            repo: "anthropics/claude-plugins-official",
            installLocation: "/Users/will/.claude/plugins/marketplaces/claude-plugins-official",
          },
        ]),
        plugins,
      ),
      [
        {
          name: "claude-plugins-official",
          source: "anthropics/claude-plugins-official",
          path: "/Users/will/.claude/plugins/marketplaces/claude-plugins-official",
          pluginCount: 2,
          installedPluginCount: 1,
          remote: false,
          removable: true,
        },
      ],
    );
  });

  it("parses Claude marketplace manifest metadata with optional authors", () => {
    const manifest = parseClaudeMarketplaceManifest({
      name: "claude-plugins-official",
      plugins: [
        {
          name: "acrobat",
          displayName: "Adobe Acrobat",
          description: "Work with PDF documents.",
          author: { name: "Adobe", email: "plugins@example.com" },
          category: "productivity",
          homepage: "https://www.adobe.com/acrobat",
          keywords: [" pdf ", "", "documents"],
          source: {
            source: "git-subdir",
            url: "https://github.com/adobe/acrobat-claude-plugin.git",
          },
        },
        {
          name: "agent-sdk-dev",
          description: "Build Claude agents.",
          source: "./plugins/agent-sdk-dev",
        },
      ],
    });

    assert.deepEqual(
      manifest,
      new Map([
        [
          "acrobat",
          {
            displayName: "Adobe Acrobat",
            description: "Work with PDF documents.",
            category: "productivity",
            developerName: "Adobe",
            websiteUrl: "https://www.adobe.com/acrobat",
            keywords: ["pdf", "documents"],
            source: { url: "https://github.com/adobe/acrobat-claude-plugin.git" },
          },
        ],
        [
          "agent-sdk-dev",
          {
            description: "Build Claude agents.",
            source: "./plugins/agent-sdk-dev",
          },
        ],
      ]),
    );
    assert.deepEqual(parseClaudeMarketplaceManifest({ plugins: "invalid" }), new Map());
  });

  it("derives Claude plugin GitHub owners from plugin and marketplace sources", () => {
    assert.equal(
      deriveClaudePluginGitHubOwner(
        {
          source: "git-subdir",
          url: "https://github.com/42Crunch-AI/claude-plugins.git",
        },
        "anthropics/claude-plugins-official",
      ),
      "42Crunch-AI",
    );
    assert.equal(
      deriveClaudePluginGitHubOwner(
        "./plugins/agent-sdk-dev",
        "anthropics/claude-plugins-official",
      ),
      "anthropics",
    );
    assert.equal(
      deriveClaudePluginGitHubOwner(
        { url: "https://gitlab.com/example/claude-plugin.git" },
        "anthropics/claude-plugins-official",
      ),
      undefined,
    );
  });

  it.effect("enriches Claude inventory without replacing an installed plugin description", () => {
    let pluginInstallPath = "";
    let marketplacePath = "";
    const spawner = ChildProcessSpawner.make((command) => {
      const childProcess = command as unknown as {
        readonly args: ReadonlyArray<string>;
      };
      const args = childProcess.args;
      if (args[0] === "plugin" && args[1] === "list") {
        return Effect.succeed(
          makeProcessResult(
            JSON.stringify({
              installed: [
                {
                  id: "agent-sdk-dev@claude-plugins-official",
                  enabled: true,
                  installPath: pluginInstallPath,
                },
              ],
              available: [
                {
                  pluginId: "agent-sdk-dev@claude-plugins-official",
                  name: "agent-sdk-dev",
                  marketplaceName: "claude-plugins-official",
                },
              ],
            }),
          ),
        );
      }
      if (args[0] === "plugin" && args[1] === "marketplace" && args[2] === "list") {
        return Effect.succeed(
          makeProcessResult(
            JSON.stringify([
              {
                name: "claude-plugins-official",
                repo: "anthropics/claude-plugins-official",
                installLocation: marketplacePath,
              },
            ]),
          ),
        );
      }
      if (args[0] === "mcp" && args[1] === "list") {
        return Effect.succeed(makeProcessResult(""));
      }
      return Effect.succeed(
        makeProcessResult("", `unexpected claude command: ${args.join(" ")}`, 1),
      );
    });
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-claude-marketplace-",
      });
      const claudeHome = path.join(workspace, "home");
      pluginInstallPath = path.join(workspace, "installed", "agent-sdk-dev");
      marketplacePath = path.join(workspace, "marketplace");
      yield* fileSystem.makeDirectory(path.join(pluginInstallPath, ".claude-plugin"), {
        recursive: true,
      });
      yield* fileSystem.makeDirectory(path.join(marketplacePath, ".claude-plugin"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        path.join(pluginInstallPath, ".claude-plugin", "plugin.json"),
        JSON.stringify({ description: "Installed plugin description." }),
      );
      yield* fileSystem.writeFileString(
        path.join(marketplacePath, ".claude-plugin", "marketplace.json"),
        JSON.stringify({
          plugins: [
            {
              name: "agent-sdk-dev",
              description: "Marketplace description.",
              category: "development",
              source: "./plugins/agent-sdk-dev",
            },
          ],
        }),
      );

      const result = yield* readProviderExtensionsInventory({
        request: {
          cwd: workspace,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        },
        settings: makeSettings({
          providers: {
            codex: { enabled: false },
            claudeAgent: { enabled: true, binaryPath: "claude", homePath: claudeHome },
            cursor: { enabled: false },
            opencode: { enabled: false },
          },
        }),
        providers: [],
      });
      const plugin = result.providers[0]?.plugins[0];

      assert.equal(plugin?.description, "Installed plugin description.");
      assert.equal(plugin?.category, "development");
      assert.equal(plugin?.iconUrl, "https://github.com/anthropics.png?size=80");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  it("parses Claude plugin component inventory and projected token cost", () => {
    const details = parseClaudePluginDetails(`supabase 0.1.12
  Official Supabase plugin for Claude Code with bundled Supabase skills and MCP access for project management, database work, auth, storage, and Postgres best practices.
  Source: supabase@inline

Component inventory
  Skills (2)  supabase, supabase-postgres-best-practices
  Agents (0)
  Hooks (0)
  MCP servers (0)
  LSP servers (0)

Projected token cost
  Always-on:   ~298 tok   added to every session

Per-component (rounded)
  component                         always-on  on-invoke
  supabase-postgres-best-practices        ~90       ~640
  supabase                               ~210      ~4.1k

  On-invoke cost is paid each time a skill or agent fires.
  Token counts are estimates and may differ from actual usage.`);

    assert.deepEqual(details, {
      name: "supabase",
      version: "0.1.12",
      description:
        "Official Supabase plugin for Claude Code with bundled Supabase skills and MCP access for project management, database work, auth, storage, and Postgres best practices.",
      components: [
        { kind: "skill", name: "supabase" },
        { kind: "skill", name: "supabase-postgres-best-practices" },
      ],
      tokenCost: {
        alwaysOnTokens: 298,
        components: [
          {
            name: "supabase-postgres-best-practices",
            alwaysOnTokens: 90,
            onInvokeTokens: 640,
          },
          {
            name: "supabase",
            alwaysOnTokens: 210,
            onInvokeTokens: 4100,
          },
        ],
      },
    });
  });

  it("degrades malformed Claude plugin details to empty enrichment", () => {
    assert.deepEqual(parseClaudePluginDetails("unexpected output without stable sections"), {
      components: [],
    });
  });

  it("distinguishes a Codex OAuth challenge from a failed or connected server", () => {
    const servers = mapCodexMcpServers({
      data: (["authenticationRequired", "failed", "connected"] as const).map(
        (runtimeStatus, index) => ({
          name: `connection-${index}`,
          authStatus: "oAuth",
          runtimeStatus,
          tools: {},
          resources: [],
          resourceTemplates: [],
        }),
      ),
    });
    assert.deepEqual(
      servers.map((server) => server.status),
      ["Needs auth", "Failed", "Ready"],
    );
  });

  it("uses explicit Codex startup errors when the inventory has no live thread", () => {
    const servers = mapCodexMcpServers({
      data: ["MCP startup failed: OAuth authorization required", "Connection timed out"].map(
        (toolsError, index) => ({
          name: `connection-${index}`,
          authStatus: "oAuth",
          runtimeStatus: null,
          toolsError,
          tools: {},
          resources: [],
          resourceTemplates: [],
        }),
      ),
    });
    assert.deepEqual(
      servers.map((server) => server.status),
      ["Needs auth", "Failed"],
    );
  });

  it("maps Codex MCP auth status without treating unsupported auth as server failure", () => {
    const servers = mapCodexMcpServers({
      data: [
        {
          name: "playwright",
          authStatus: "unsupported",
          tools: {
            browser_click: {
              name: "browser_click",
              description: "Click",
              inputSchema: {},
            },
          },
          resources: [],
          resourceTemplates: [],
        },
        {
          name: "supabase",
          authStatus: "notLoggedIn",
          tools: {},
          resources: [],
          resourceTemplates: [],
        },
      ],
    });

    assert.equal(servers[0]?.name, "playwright");
    assert.equal(servers[0]?.status, "Ready");
    assert.equal(servers[0]?.authStatus, "No auth required");
    assert.equal(servers[0]?.toolCount, 1);
    assert.equal(servers[1]?.name, "supabase");
    assert.equal(servers[1]?.status, "Needs auth");
    assert.equal(servers[1]?.authStatus, "Not logged in");
  });

  it("maps Claude MCP origins from plugin prefixes and plugin inventories", () => {
    const servers = parseClaudeMcpList(
      [
        "Checking MCP server health...",
        "plugin:supabase:supabase: https://mcp.supabase.com/mcp (HTTP) - ! Needs authentication",
        "figma: https://mcp.figma.com/mcp (HTTP) - Connected",
        "local-tools: npx local-tools (stdio) - Connected",
      ].join("\n"),
      [
        {
          plugin: {
            id: "supabase@openai-curated",
            name: "supabase",
            installed: true,
          },
          mcpServers: {},
        },
        {
          plugin: {
            id: "design@openai-curated",
            name: "design",
            installed: true,
          },
          mcpServers: { figma: { type: "http" } },
        },
      ],
    );

    // The CLI keys off the configured name, so collapsing it for display must not lose it:
    // `claude mcp login supabase` fails for a server configured as `plugin:supabase:supabase`.
    assert.deepEqual(
      servers.map((server) => ({ name: server.name, configuredName: server.configuredName })),
      [
        { name: "figma", configuredName: undefined },
        { name: "local-tools", configuredName: undefined },
        { name: "supabase", configuredName: "plugin:supabase:supabase" },
      ],
    );

    assert.deepEqual(
      servers.map((server) => ({ name: server.name, origin: server.origin })),
      [
        {
          name: "figma",
          origin: {
            kind: "plugin",
            pluginId: "design@openai-curated",
            pluginName: "design",
          },
        },
        { name: "local-tools", origin: { kind: "user" } },
        {
          name: "supabase",
          origin: {
            kind: "plugin",
            pluginId: "supabase@openai-curated",
            pluginName: "supabase",
          },
        },
      ],
    );
  });

  it("reads Claude MCP statuses without their terminal glyphs", () => {
    // Lines as Claude Code 2.1.283 prints them.
    const servers = parseClaudeMcpList(
      [
        "Checking MCP server health…",
        "",
        "claude.ai Vercel: https://mcp.vercel.com - ✔ Connected",
        "plugin:design:figma: https://mcp.figma.com/mcp (HTTP) - ! Needs authentication",
        "plugin:design:asana: https://mcp.asana.com/v2/mcp (HTTP) - ✘ Failed to connect — Incompatible auth server: does not support dynamic client registration",
        "plugin:design:gmail:  (HTTP) - - Not configured",
      ].join("\n"),
    );

    assert.deepEqual(
      servers.map((server) => ({
        name: server.name,
        status: server.status,
        authStatus: server.authStatus,
      })),
      [
        { name: "claude.ai Vercel", status: "Connected", authStatus: undefined },
        {
          name: "design:asana",
          status:
            "Failed to connect — Incompatible auth server: does not support dynamic client registration",
          // A server that cannot be signed in to is broken, not waiting on a login.
          authStatus: undefined,
        },
        {
          name: "design:figma",
          status: "Needs authentication",
          authStatus: "Needs authentication",
        },
        { name: "design:gmail", status: "Not configured", authStatus: undefined },
      ],
    );
  });

  it("maps Codex MCP servers to the installed plugin that provides them", () => {
    const servers = mapCodexMcpServers(
      {
        data: [
          {
            name: "figma",
            authStatus: "oAuth",
            tools: {},
            resources: [],
            resourceTemplates: [],
          },
          {
            name: "local-tools",
            authStatus: "unsupported",
            tools: {},
            resources: [],
            resourceTemplates: [],
          },
        ],
      },
      [
        {
          pluginId: "design@openai-curated",
          pluginName: "Design",
          mcpServers: ["figma"],
        },
      ],
    );

    assert.deepEqual(
      servers.map((server) => ({ name: server.name, origin: server.origin })),
      [
        {
          name: "figma",
          origin: {
            kind: "plugin",
            pluginId: "design@openai-curated",
            pluginName: "Design",
          },
        },
        { name: "local-tools", origin: { kind: "user" } },
      ],
    );
  });

  it.effect("scans skills only for plugins a session would actually load", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const roots = claudePluginSkillRoots(path, [
        {
          id: "supabase@official",
          name: "supabase",
          installed: true,
          installPath: "/plugins/supabase",
        },
        {
          id: "off@official",
          name: "off",
          installed: true,
          enabled: false,
          installPath: "/plugins/off",
        },
        {
          id: "absent@official",
          name: "absent",
          installed: false,
          installPath: "/plugins/absent",
        },
        { id: "nopath@official", name: "nopath", installed: true },
      ]);

      assert.deepEqual(
        roots.map((root) => root.root),
        [path.join("/plugins/supabase", "skills")],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("derives plugin bundle metadata from cached skill paths", () => {
    assert.deepEqual(
      derivePluginBackedSkillBundle(
        "C:\\Users\\wilfr\\.codex\\plugins\\cache\\openai-curated\\vercel\\3fdeeb49\\skills\\ai-sdk\\SKILL.md",
      ),
      {
        bundleId: "vercel@openai-curated",
        bundleName: "vercel",
      },
    );

    assert.deepEqual(
      derivePluginBackedSkillBundle(
        "/Users/wilfr/.codex/plugins/cache/claude-plugins-official/cloudflare/1.0.0/skills/wrangler/SKILL.md",
      ),
      {
        bundleId: "cloudflare@claude-plugins-official",
        bundleName: "cloudflare",
      },
    );

    assert.equal(
      derivePluginBackedSkillBundle("/Users/wilfr/.codex/skills/openai-docs/SKILL.md"),
      null,
    );
  });

  it("renders Codex MCP login fallback with provider binary and CODEX_HOME", () => {
    const command = codexMcpLoginCommandForDisplay({
      binaryPath: "custom-codex",
      codexHomePath: "/tmp/codex work",
      serverName: "supabase",
      scopes: ["projects:read", "projects:write"],
    });

    assert.equal(
      command,
      process.platform === "win32"
        ? "$env:CODEX_HOME='/tmp/codex work'; custom-codex mcp login supabase --scopes projects:read,projects:write"
        : "CODEX_HOME='/tmp/codex work' custom-codex mcp login supabase --scopes projects:read,projects:write",
    );
  });

  it("builds Codex skill config writes with exactly one selector", () => {
    assert.deepEqual(
      codexSkillConfigWriteParams({
        enabled: false,
        name: "vercel:nextjs",
        path: "C:\\Users\\wilfr\\.codex\\plugins\\cache\\openai-curated\\vercel\\skills\\nextjs\\SKILL.md",
      }),
      {
        enabled: false,
        path: "C:\\Users\\wilfr\\.codex\\plugins\\cache\\openai-curated\\vercel\\skills\\nextjs\\SKILL.md",
      },
    );

    assert.deepEqual(codexSkillConfigWriteParams({ enabled: true, name: "openai-docs" }), {
      enabled: true,
      name: "openai-docs",
    });
    assert.equal(codexSkillConfigWriteParams({ enabled: true }), null);
  });

  it.effect("toggles every same-name Codex copy the deduped row stands for", () => {
    const userPath = "/home/.codex/skills/imagegen/SKILL.md";
    const systemPath = "/home/.codex/skills/.system/imagegen/SKILL.md";
    const repoPath = "/repo/.codex/skills/imagegen/SKILL.md";
    const writes: Array<unknown> = [];
    const peer = makeCodexAppServerPeer({
      ...codexInventoryPeerHandlers,
      "skills/list": () => ({
        data: [
          {
            cwd: process.cwd(),
            errors: [],
            skills: [
              {
                name: "imagegen",
                path: userPath,
                scope: "user",
                description: "Personal copy.",
                enabled: true,
              },
              // Same name, shipped by Codex: one row in the UI, so one toggle governs both.
              {
                name: "ImageGen",
                path: systemPath,
                scope: "system",
                description: "Built-in copy.",
                enabled: true,
              },
              // A project skill that happens to share the name stays independent.
              {
                name: "imagegen",
                path: repoPath,
                scope: "repo",
                description: "Project copy.",
                enabled: true,
              },
              {
                name: "openai-docs",
                path: "/home/.codex/skills/.system/openai-docs/SKILL.md",
                scope: "system",
                description: "Unrelated.",
                enabled: true,
              },
            ],
          },
        ],
      }),
      "skills/config/write": (params) => {
        writes.push(params);
        return { effectiveEnabled: false };
      },
    });
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, peer.spawner);

    return Effect.gen(function* () {
      const result = yield* setProviderExtensionSkillEnabled({
        request: {
          cwd: process.cwd(),
          providerInstanceId: ProviderInstanceId.make("codex"),
          path: userPath,
          enabled: false,
        },
        settings: makeSettings(),
      });

      assert.deepEqual(result, { effectiveEnabled: false });
      assert.deepEqual(writes, [
        { enabled: false, path: userPath },
        { enabled: false, path: systemPath },
      ]);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  it.effect("still toggles the requested Codex skill when the listing fails", () => {
    const userPath = "/home/.codex/skills/imagegen/SKILL.md";
    const writes: Array<unknown> = [];
    // No `skills/list` handler, so the peer answers it with a JSON-RPC error.
    const peer = makeCodexAppServerPeer({
      initialize: codexInventoryPeerHandlers.initialize!,
      "skills/config/write": (params) => {
        writes.push(params);
        return { effectiveEnabled: false };
      },
    });
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, peer.spawner);

    return Effect.gen(function* () {
      const result = yield* setProviderExtensionSkillEnabled({
        request: {
          cwd: process.cwd(),
          providerInstanceId: ProviderInstanceId.make("codex"),
          path: userPath,
          enabled: false,
        },
        settings: makeSettings(),
      });

      // A partial toggle beats a failed one.
      assert.deepEqual(result, { effectiveEnabled: false });
      assert.deepEqual(writes, [{ enabled: false, path: userPath }]);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  it.effect(
    "returns a Codex provider error instead of hanging when app-server never responds",
    () => {
      const spawner = ChildProcessSpawner.make(() => Effect.succeed(makeNeverFinishingProcess()));
      const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
      const layer = Layer.mergeAll(NodeServices.layer, spawnerLayer, TestClock.layer());

      return Effect.gen(function* () {
        invalidateCodexAppsCache();
        const fiber = yield* Effect.forkChild(
          readProviderExtensionsInventory({
            request: { cwd: process.cwd() },
            settings: makeSettings(),
            providers: [],
          }),
        );
        yield* Effect.yieldNow;
        // The default request includes apps, which stretches the overall inventory budget.
        yield* TestClock.adjust(Duration.seconds(45));

        const result = yield* Fiber.join(fiber);
        const codex = result.providers.find(
          (provider) => provider.instanceId === ProviderInstanceId.make("codex"),
        );

        assert.equal(codex?.driver, ProviderDriverKind.make("codex"));
        assert.equal(codex?.status, "error");
        assert.equal(codex?.message, "Timed out reading Codex extension inventory.");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("defers Codex MCP servers and apps without issuing their requests", () => {
    const peer = makeCodexAppServerPeer(codexInventoryPeerHandlers);
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, peer.spawner);

    return Effect.gen(function* () {
      invalidateCodexAppsCache();
      const result = yield* readProviderExtensionsInventory({
        request: { cwd: process.cwd(), includeMcpServers: false, includeApps: false },
        settings: makeSettings(),
        providers: [],
      });
      const codex = result.providers.find(
        (provider) => provider.instanceId === ProviderInstanceId.make("codex"),
      );

      assert.equal(codex?.status, "ready");
      assert.equal(codex?.mcpServersStatus, "deferred");
      // The connected snapshot is cheap and always read; only the directory stays deferred.
      assert.equal(codex?.appsStatus, "ready");
      assert.equal(codex?.appsCatalogStatus, "deferred");
      assert.equal(peer.calls.includes("plugin/list"), true);
      assert.equal(peer.calls.includes("skills/list"), true);
      assert.equal(peer.calls.includes("mcpServerStatus/list"), false);
      assert.equal(peer.calls.includes("app/installed"), true);
      assert.equal(peer.calls.includes("app/list"), false);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  it.effect(
    "reports a hung Codex app/list in the apps section without failing the provider",
    () => {
      const peer = makeCodexAppServerPeer({ ...codexInventoryPeerHandlers, "app/list": "never" });
      const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, peer.spawner);
      const layer = Layer.mergeAll(NodeServices.layer, spawnerLayer, TestClock.layer());

      return Effect.gen(function* () {
        invalidateCodexAppsCache();
        const fiber = yield* Effect.forkChild(
          readProviderExtensionsInventory({
            request: { cwd: process.cwd(), includeMcpServers: false },
            settings: makeSettings(),
            providers: [],
          }),
        );
        for (let attempt = 0; attempt < 100 && !peer.calls.includes("app/list"); attempt += 1) {
          yield* Effect.yieldNow;
        }
        assert.equal(peer.calls.includes("app/list"), true);
        yield* TestClock.adjust(Duration.seconds(30));

        const result = yield* Fiber.join(fiber);
        const codex = result.providers.find(
          (provider) => provider.instanceId === ProviderInstanceId.make("codex"),
        );

        assert.equal(codex?.status, "ready");
        // The catalog timed out; the connected snapshot still answered, so the section is fine.
        assert.equal(codex?.appsStatus, "ready");
        assert.equal(codex?.appsCatalogStatus, "error");
        assert.equal(codex?.appsMessage, "Timed out reading Codex apps.");
        assert.deepEqual(codex?.apps, []);
        assert.equal(codex?.mcpServersStatus, "deferred");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("reports connected apps from the local snapshot enriched by app/read", () => {
    const peer = makeCodexAppServerPeer({
      ...codexInventoryPeerHandlers,
      "app/installed": () => ({
        apps: [
          { id: "connector-1", enabled: true, callable: true, runtimeName: "alpaca-runtime" },
          { id: "connector-2", enabled: false, callable: false },
        ],
      }),
      "app/read": () => ({
        apps: [
          {
            id: "connector-1",
            name: "Alpaca",
            description: "Trade from chat.",
            iconUrl: "https://example.test/alpaca.png",
          },
        ],
        missingAppIds: ["connector-2"],
      }),
      // The catalog stays deferred, so the connected list is entirely snapshot-driven.
      "app/list": "never",
    });
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, peer.spawner);

    return Effect.gen(function* () {
      invalidateCodexAppsCache();
      const result = yield* readProviderExtensionsInventory({
        request: { cwd: process.cwd(), includeMcpServers: false, includeApps: false },
        settings: makeSettings(),
        providers: [],
      });
      const codex = result.providers.find(
        (provider) => provider.instanceId === ProviderInstanceId.make("codex"),
      );

      assert.equal(codex?.appsStatus, "ready");
      assert.equal(codex?.appsCatalogStatus, "deferred");
      assert.deepEqual(
        codex?.apps.map((app) => app.name),
        ["Alpaca", "connector-2"],
      );
      const enriched = codex?.apps.find((app) => app.id === "connector-1");
      assert.equal(enriched?.description, "Trade from chat.");
      assert.equal(enriched?.iconUrl, "https://example.test/alpaca.png");
      // Everything in the snapshot is connected, whatever app/read knew about it.
      assert.equal(enriched?.accessible, true);
      const unread = codex?.apps.find((app) => app.id === "connector-2");
      assert.equal(unread?.accessible, true);
      assert.equal(unread?.enabled, false);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  it.effect("keeps the connected apps when app/read fails", () => {
    const peer = makeCodexAppServerPeer({
      ...codexInventoryPeerHandlers,
      "app/installed": () => ({
        apps: [{ id: "connector-1", enabled: true, callable: true, runtimeName: "Alpaca" }],
      }),
      "app/list": "never",
    });
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, peer.spawner);

    return Effect.gen(function* () {
      invalidateCodexAppsCache();
      const result = yield* readProviderExtensionsInventory({
        request: { cwd: process.cwd(), includeMcpServers: false, includeApps: false },
        settings: makeSettings(),
        providers: [],
      });
      const codex = result.providers.find(
        (provider) => provider.instanceId === ProviderInstanceId.make("codex"),
      );

      // `app/read` is unhandled by this peer, so the bare snapshot has to stand on its own.
      assert.equal(codex?.appsStatus, "ready");
      assert.deepEqual(
        codex?.apps.map((app) => app.name),
        ["Alpaca"],
      );
      assert.equal(codex?.apps[0]?.iconUrl, undefined);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  it("falls back to the app id when the snapshot carries no runtime name", () => {
    const apps = mapCodexInstalledApps({
      apps: [{ id: "connector-9", enabled: true, callable: false }],
    });

    assert.deepEqual(apps, [
      { id: "connector-9", name: "connector-9", enabled: true, accessible: true },
    ]);
  });

  it("lets directory metadata fill gaps the connected snapshot cannot", () => {
    const merged = mergeCodexAppSources(
      [{ id: "connector-1", name: "connector-1", enabled: true, accessible: true }],
      [
        {
          id: "connector-1",
          name: "Alpaca",
          description: "Trade from chat.",
          iconUrl: "https://example.test/alpaca.png",
          accessible: false,
        },
        { id: "connector-2", name: "Bravo", accessible: false },
      ],
    );

    assert.deepEqual(
      merged.map((app) => app.name),
      ["Alpaca", "Bravo"],
    );
    const connected = merged.find((app) => app.id === "connector-1");
    // A snapshot name that fell back to the id must not overwrite the directory's real name.
    assert.equal(connected?.name, "Alpaca");
    assert.equal(connected?.description, "Trade from chat.");
    assert.equal(connected?.iconUrl, "https://example.test/alpaca.png");
    // Only the snapshot decides connectivity, so the directory's stale flag loses.
    assert.equal(connected?.accessible, true);
    assert.equal(merged.find((app) => app.id === "connector-2")?.accessible, false);
  });

  it.effect("serves Codex apps from cache without re-issuing the slow app/list request", () => {
    const appListHandlers = {
      ...codexInventoryPeerHandlers,
      "app/list": () => ({ data: [{ id: "connector-1", name: "Alpaca", isAccessible: true }] }),
    };
    const primingPeer = makeCodexAppServerPeer(appListHandlers);
    const cachedPeer = makeCodexAppServerPeer({
      ...codexInventoryPeerHandlers,
      "app/list": "never",
    });
    let activePeer = primingPeer;
    const spawner = ChildProcessSpawner.make((command) => activePeer.spawner.spawn(command));
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);

    return Effect.gen(function* () {
      invalidateCodexAppsCache();
      const request = { cwd: process.cwd(), includeMcpServers: false, includeApps: true };
      yield* readProviderExtensionsInventory({
        request,
        settings: makeSettings(),
        providers: [],
      });
      assert.equal(primingPeer.calls.includes("app/list"), true);

      activePeer = cachedPeer;
      const cached = yield* readProviderExtensionsInventory({
        request,
        settings: makeSettings(),
        providers: [],
      });
      const codex = cached.providers.find(
        (provider) => provider.instanceId === ProviderInstanceId.make("codex"),
      );

      assert.equal(cachedPeer.calls.includes("app/list"), false);
      assert.equal(codex?.appsStatus, "ready");
      assert.deepEqual(
        codex?.apps.map((app) => app.name),
        ["Alpaca"],
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  it.effect(
    "invalidateCodexAppsCacheForInstance isolates env-configured instances and prevents stale in-flight writes",
    () => {
      let peerCalls = 0;
      let invalidateOnCall = false;
      const peer = makeCodexAppServerPeer({
        ...codexInventoryPeerHandlers,
        "app/list": () => {
          peerCalls += 1;
          if (invalidateOnCall) {
            invalidateOnCall = false;
            invalidateCodexAppsCacheForInstance(ProviderInstanceId.make("codex"));
          }
          return {
            data: [{ id: `connector-${peerCalls}`, name: `App ${peerCalls}`, isAccessible: true }],
          };
        },
      });
      const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, peer.spawner);
      const settingsWithTwoCodexInstances = makeSettings({
        providerInstances: {
          codex: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            environment: [{ name: "CODEX_HOME", value: "/tmp/codex-env-a", sensitive: false }],
            config: {
              binaryPath: "codex",
            },
          },
          "codex-work": {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            environment: [{ name: "CODEX_HOME", value: "/tmp/codex-env-b", sensitive: false }],
            config: {
              binaryPath: "codex",
            },
          },
        },
      });

      return Effect.gen(function* () {
        invalidateCodexAppsCache();
        const request = { cwd: process.cwd(), includeMcpServers: false, includeApps: true };
        yield* readProviderExtensionsInventory({
          request,
          settings: settingsWithTwoCodexInstances,
          providers: [],
        });
        assert.equal(peerCalls, 2);

        // Invalidate only `codex`; `codex-work` remains cached even though neither sets config.homePath.
        invalidateCodexAppsCacheForInstance(ProviderInstanceId.make("codex"));
        // Simulate another invalidation arriving while the refreshed `app/list` is still in flight.
        invalidateOnCall = true;

        yield* readProviderExtensionsInventory({
          request,
          settings: settingsWithTwoCodexInstances,
          providers: [],
        });
        assert.equal(peerCalls, 3);

        // Because the in-flight read was invalidated before finishing, it did not repopulate the cache.
        yield* readProviderExtensionsInventory({
          request,
          settings: settingsWithTwoCodexInstances,
          providers: [],
        });
        assert.equal(peerCalls, 4);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
    },
  );

  it.effect("falls back to the last loaded apps when a refresh times out", () => {
    const appListHandlers = {
      ...codexInventoryPeerHandlers,
      "app/list": () => ({ data: [{ id: "connector-1", name: "Alpaca", isAccessible: true }] }),
    };
    const primingPeer = makeCodexAppServerPeer(appListHandlers);
    const hangingPeer = makeCodexAppServerPeer({
      ...codexInventoryPeerHandlers,
      "app/list": "never",
    });
    let activePeer = primingPeer;
    const spawner = ChildProcessSpawner.make((command) => activePeer.spawner.spawn(command));
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layer = Layer.mergeAll(NodeServices.layer, spawnerLayer, TestClock.layer());

    return Effect.gen(function* () {
      invalidateCodexAppsCache();
      const request = { cwd: process.cwd(), includeMcpServers: false, includeApps: true };
      yield* readProviderExtensionsInventory({
        request,
        settings: makeSettings(),
        providers: [],
      });

      // Age the cache past its TTL so the second read fetches again instead of serving it.
      yield* TestClock.adjust(Duration.minutes(16));
      activePeer = hangingPeer;
      const fiber = yield* Effect.forkChild(
        readProviderExtensionsInventory({
          request,
          settings: makeSettings(),
          providers: [],
        }),
      );
      for (
        let attempt = 0;
        attempt < 100 && !hangingPeer.calls.includes("app/list");
        attempt += 1
      ) {
        yield* Effect.yieldNow;
      }
      assert.equal(hangingPeer.calls.includes("app/list"), true);
      yield* TestClock.adjust(Duration.seconds(30));

      const result = yield* Fiber.join(fiber);
      const codex = result.providers.find(
        (provider) => provider.instanceId === ProviderInstanceId.make("codex"),
      );

      assert.equal(codex?.status, "ready");
      assert.equal(codex?.appsStatus, "ready");
      assert.deepEqual(
        codex?.apps.map((app) => app.name),
        ["Alpaca"],
      );
      assert.equal(
        codex?.appsMessage,
        "Timed out reading Codex apps. Showing the last loaded apps.",
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps disabled provider inventory local without spawning provider commands", () => {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeProcessResult("", "unexpected spawn", 1)),
    );
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);

    return Effect.gen(function* () {
      const result = yield* readProviderExtensionsInventory({
        request: { cwd: process.cwd() },
        settings: makeSettings({
          providers: {
            codex: { enabled: false },
            claudeAgent: { enabled: false },
            cursor: { enabled: false },
            opencode: { enabled: false },
          },
        }),
        providers: [],
      });
      const codex = result.providers.find(
        (provider) => provider.instanceId === ProviderInstanceId.make("codex"),
      );

      assert.equal(codex?.status, "disabled");
      assert.equal(codex?.message, "Provider is disabled.");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  it.effect("filters inventory to the requested provider instance", () => {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeProcessResult("", "unexpected spawn", 1)),
    );
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);

    return Effect.gen(function* () {
      const result = yield* readProviderExtensionsInventory({
        request: {
          cwd: process.cwd(),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        },
        settings: makeSettings({
          providers: {
            codex: { enabled: false },
            claudeAgent: { enabled: false },
            cursor: { enabled: false },
            opencode: { enabled: false },
          },
        }),
        providers: [],
      });

      assert.deepEqual(
        result.providers.map((provider) => provider.instanceId),
        [ProviderInstanceId.make("claudeAgent")],
      );
      assert.equal(result.providers[0]?.status, "disabled");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  it.effect("reads contents for a skill in the current inventory", () => {
    const spawner = ChildProcessSpawner.make((command) => {
      const childProcess = command as unknown as {
        readonly args: ReadonlyArray<string>;
      };
      return Effect.succeed(claudeInventoryProcessFor(childProcess.args));
    });
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-skill-read-repo-",
      });
      const claudeHome = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-skill-read-home-",
      });
      const skillPath = path.join(claudeHome, ".claude", "skills", "readable", "SKILL.md");
      const contents = "# Readable skill\n\nKeep the instructions visible.\n";
      yield* fileSystem.makeDirectory(path.dirname(skillPath), { recursive: true });
      yield* fileSystem.writeFileString(skillPath, contents);
      const settings = makeSettings({
        providers: {
          codex: { enabled: false },
          claudeAgent: { enabled: true, binaryPath: "claude", homePath: claudeHome },
          cursor: { enabled: false },
          opencode: { enabled: false },
        },
      });

      yield* readProviderExtensionsInventory({
        request: {
          cwd,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        },
        settings,
        providers: [],
      });
      const result = yield* readProviderExtensionSkill({
        request: {
          cwd,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          path: skillPath,
        },
        settings,
      });

      assert.deepEqual(result, { contents });
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  it.effect("rejects a skill path outside the current inventory", () => {
    const spawner = ChildProcessSpawner.make((command) => {
      const childProcess = command as unknown as {
        readonly args: ReadonlyArray<string>;
      };
      return Effect.succeed(claudeInventoryProcessFor(childProcess.args));
    });
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-skill-read-repo-",
      });
      const claudeHome = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-skill-read-home-",
      });
      const outsidePath = path.join(cwd, "outside-inventory.md");
      yield* fileSystem.writeFileString(outsidePath, "Do not expose this file.\n");
      const settings = makeSettings({
        providers: {
          codex: { enabled: false },
          claudeAgent: { enabled: true, binaryPath: "claude", homePath: claudeHome },
          cursor: { enabled: false },
          opencode: { enabled: false },
        },
      });

      yield* readProviderExtensionsInventory({
        request: {
          cwd,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        },
        settings,
        providers: [],
      });
      const error = yield* readProviderExtensionSkill({
        request: {
          cwd,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          path: outsidePath,
        },
        settings,
      }).pipe(Effect.flip);

      assert.equal(error.message, "Skill is not in the current provider extensions inventory.");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  // The settings page and the composer load inventories for different projects and providers, and
  // each load used to replace the whole list of readable skills.
  it.effect("keeps a skill readable after an inventory load for another project", () => {
    const spawnerLayer = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        Effect.succeed(
          claudeInventoryProcessFor(
            (command as unknown as { readonly args: ReadonlyArray<string> }).args,
          ),
        ),
      ),
    );

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const projectWithSkill = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-skill-scope-a-",
      });
      const otherProject = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-skill-scope-b-",
      });
      const claudeHome = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-skill-scope-home-",
      });
      const skillPath = path.join(projectWithSkill, ".claude", "skills", "local", "SKILL.md");
      const contents = "# Project skill\n";
      yield* fileSystem.makeDirectory(path.dirname(skillPath), { recursive: true });
      yield* fileSystem.writeFileString(skillPath, contents);
      const settings = makeClaudeSkillSettings(claudeHome);

      for (const cwd of [projectWithSkill, otherProject]) {
        yield* readProviderExtensionsInventory({
          request: { cwd, providerInstanceId: CLAUDE_SKILL_PROVIDER },
          settings,
          providers: [],
        });
      }
      const result = yield* readProviderExtensionSkill({
        request: {
          cwd: projectWithSkill,
          providerInstanceId: CLAUDE_SKILL_PROVIDER,
          path: skillPath,
        },
        settings,
      });

      assert.deepEqual(result, { contents });
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  it.effect("keeps Claude's first load to installed plugins and skips the MCP health check", () => {
    const calls: Array<ReadonlyArray<string>> = [];
    const spawnerLayer = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        const args = (command as unknown as { readonly args: ReadonlyArray<string> }).args;
        calls.push(args);
        return Effect.succeed(claudeInventoryProcessFor(args));
      }),
    );

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "threadlines-claude-mcp-" });
      const claudeHome = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-claude-mcp-home-",
      });
      const load = (includeSections: boolean) =>
        readProviderExtensionsInventory({
          request: {
            cwd,
            providerInstanceId: CLAUDE_SKILL_PROVIDER,
            includeMcpServers: includeSections,
            includePluginCatalog: includeSections,
          },
          settings: makeClaudeSkillSettings(claudeHome),
          providers: [],
        });
      const isMcpList = (args: ReadonlyArray<string>) => args[0] === "mcp" && args[1] === "list";
      const pluginListArgs = () =>
        calls
          .filter((args) => args[0] === "plugin" && args[1] === "list")
          .map((args) => args.join(" "));

      const deferred = yield* load(false);
      assert.equal(deferred.providers[0]?.mcpServersStatus, "deferred");
      assert.equal(deferred.providers[0]?.pluginCatalogStatus, "deferred");
      assert.equal(calls.some(isMcpList), false);
      assert.deepEqual(pluginListArgs(), ["plugin list --json"]);

      const loaded = yield* load(true);
      assert.equal(loaded.providers[0]?.mcpServersStatus, "ready");
      assert.equal(loaded.providers[0]?.pluginCatalogStatus, "ready");
      assert.equal(calls.some(isMcpList), true);
      assert.deepEqual(pluginListArgs(), ["plugin list --json", "plugin list --available --json"]);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  it("reads folded and literal block scalars in skill front matter", () => {
    // Shape taken from a real plugin-bundled skill, which rendered as just ">" before this.
    const folded = parseSkillFrontMatter(
      [
        "name: analyzing-expensive-users",
        "description: >",
        "  Analyze the most expensive users in AI observability and explain why they cost so much.",
        "  Use when the user asks about top spenders, expensive users, per-user LLM cost.",
        "allowed-tools: Read",
      ].join("\n"),
    );
    assert.equal(
      folded.get("description"),
      "Analyze the most expensive users in AI observability and explain why they cost so much. Use when the user asks about top spenders, expensive users, per-user LLM cost.",
    );
    // The key after the block must still be read, not swallowed by it.
    assert.equal(folded.get("allowedtools"), "Read");

    const literal = parseSkillFrontMatter(
      ["description: |-", "  First line.", "  Second line.", "name: keeper"].join("\n"),
    );
    assert.equal(literal.get("description"), "First line.\nSecond line.");
    assert.equal(literal.get("name"), "keeper");

    // Plain scalars keep working, quotes and all.
    assert.equal(
      parseSkillFrontMatter('description: "Trade: from chat."').get("description"),
      "Trade: from chat.",
    );
  });

  it("reads the enabled state Claude writes for skills-dir plugins", () => {
    const enabled = parseClaudeEnabledPlugins(
      '{"enabledPlugins":{"note-taker@skills-dir":false,"other@marketplace":true,"bad":1}}',
    );

    assert.equal(enabled.get("note-taker@skills-dir"), false);
    assert.equal(enabled.get("other@marketplace"), true);
    // A non-boolean entry says nothing about the skill, so it must not read as disabled.
    assert.equal(enabled.has("bad"), false);
    assert.equal(parseClaudeEnabledPlugins("not json").size, 0);
  });

  it.effect("treats only a direct child of a skills root as managed", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      // Resolved, so it is absolute on Windows too (gaining a drive letter).
      const root = path.resolve("/home", ".claude", "skills");

      assert.equal(
        skillDirectoryUnderRoots(path, [root], path.join(root, "writer", "SKILL.md")),
        path.join(root, "writer"),
      );
      // Namespaced skills sit a level deeper; deleting one would leave its namespace behind.
      assert.equal(
        skillDirectoryUnderRoots(path, [root], path.join(root, "team", "writer", "SKILL.md")),
        null,
      );
      assert.equal(
        skillDirectoryUnderRoots(path, [root], path.join("/elsewhere", "writer", "SKILL.md")),
        null,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves a plugin-bundled skill without a toggle or a delete", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const userSkillsRoot = path.join("/home", ".claude", "skills");
      const [bundled, personal] = annotateClaudeSkillCapabilities(
        [
          {
            name: "bundled",
            path: path.join(userSkillsRoot, "bundled", "SKILL.md"),
            bundleId: "helper@market",
          },
          { name: "personal", path: path.join(userSkillsRoot, "personal", "SKILL.md") },
        ],
        {
          path,
          userSkillsRoot,
          writableRoots: [userSkillsRoot],
          enabledPlugins: new Map(),
        },
      );

      // A bundled skill follows its plugin even when it was found in a writable root.
      assert.equal(bundled?.canToggle, undefined);
      assert.equal(bundled?.canDelete, undefined);
      assert.equal(personal?.canToggle, true);
      assert.equal(personal?.canDelete, true);
      assert.equal(personal?.enabled, true);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("creates a skill the inventory then reports as toggleable and deletable", () => {
    const spawnerLayer = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        Effect.succeed(
          claudeInventoryProcessFor(
            (command as unknown as { readonly args: ReadonlyArray<string> }).args,
          ),
        ),
      ),
    );

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-skill-create-repo-",
      });
      const claudeHome = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-skill-create-home-",
      });
      const settings = makeClaudeSkillSettings(claudeHome);

      const created = yield* createProviderExtensionSkill({
        request: {
          cwd,
          providerInstanceId: CLAUDE_SKILL_PROVIDER,
          name: "release-notes",
          description: "Write the release notes: carefully.",
        },
        settings,
      });

      assert.equal(
        created.path,
        path.join(claudeHome, ".claude", "skills", "release-notes", "SKILL.md"),
      );
      const contents = yield* fileSystem.readFileString(created.path);
      assert.include(contents, "name: release-notes");
      // A description with a colon in it must not break the YAML front matter.
      assert.include(contents, 'description: "Write the release notes: carefully."');

      // Claude reports a disabled skills-dir skill only through its settings.json map.
      yield* fileSystem.writeFileString(
        path.join(claudeHome, ".claude", "settings.json"),
        '{"enabledPlugins":{"release-notes@skills-dir":false}}',
      );

      const inventory = yield* readProviderExtensionsInventory({
        request: { cwd, providerInstanceId: CLAUDE_SKILL_PROVIDER },
        settings,
        providers: [],
      });
      const skill = inventory.providers
        .flatMap((provider) => provider.skills)
        .find((entry) => entry.path === created.path);

      assert.equal(skill?.canToggle, true);
      assert.equal(skill?.canDelete, true);
      assert.equal(skill?.enabled, false);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  it.effect(
    "overrides user-scoped Claude plugins and personal skills per project in .claude/settings.local.json without touching user settings",
    () => {
      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          const args = (command as unknown as { readonly args: ReadonlyArray<string> }).args;
          if (args[0] === "plugin" && args[1] === "list") {
            return Effect.succeed(
              makeProcessResult(
                JSON.stringify({
                  installed: [
                    {
                      id: "vercel@vercel-plugins",
                      version: "1.0.0",
                      scope: "user",
                      enabled: true,
                    },
                  ],
                  available: [],
                }),
              ),
            );
          }
          return Effect.succeed(claudeInventoryProcessFor(args));
        }),
      );

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "threadlines-claude-proj-override-",
        });
        const claudeHome = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "threadlines-claude-proj-home-",
        });
        const settings = makeClaudeSkillSettings(claudeHome);
        yield* fileSystem.makeDirectory(path.join(claudeHome, ".claude", "skills", "deploy-app"), {
          recursive: true,
        });
        const skillPath = path.join(claudeHome, ".claude", "skills", "deploy-app", "SKILL.md");
        yield* fileSystem.writeFileString(skillPath, "---\nname: deploy-app\n---\n");
        const userSettingsPath = path.join(claudeHome, ".claude", "settings.json");
        yield* fileSystem.writeFileString(
          userSettingsPath,
          JSON.stringify({ enabledPlugins: { "vercel@vercel-plugins": true } }),
        );

        // Disable both the plugin and the personal skill for this project only.
        const pluginToggle = yield* setProviderExtensionPluginEnabled({
          request: {
            cwd,
            providerInstanceId: CLAUDE_SKILL_PROVIDER,
            pluginId: "vercel@vercel-plugins",
            scope: "user",
            enabled: false,
          },
          settings,
        });
        assert.equal(pluginToggle.effectiveEnabled, false);

        const skillToggle = yield* setProviderExtensionSkillEnabled({
          request: {
            cwd,
            providerInstanceId: CLAUDE_SKILL_PROVIDER,
            path: skillPath,
            enabled: false,
          },
          settings,
        });
        assert.equal(skillToggle.effectiveEnabled, false);

        // User settings stayed untouched; .claude/settings.local.json holds both overrides.
        const userSettingsAfter = JSON.parse(yield* fileSystem.readFileString(userSettingsPath));
        assert.deepEqual(userSettingsAfter, { enabledPlugins: { "vercel@vercel-plugins": true } });
        const localSettingsPath = path.join(cwd, ".claude", "settings.local.json");
        const localSettings = JSON.parse(yield* fileSystem.readFileString(localSettingsPath));
        assert.deepEqual(localSettings, {
          enabledPlugins: {
            "vercel@vercel-plugins": false,
            "deploy-app@skills-dir": false,
          },
        });

        // Project inventory reports projectOverride=true and defaultEnabled=true for both.
        const inventory = yield* readProviderExtensionsInventory({
          request: { cwd, providerInstanceId: CLAUDE_SKILL_PROVIDER },
          settings,
          providers: [],
        });
        const claudeProvider = inventory.providers[0];
        assert.equal(claudeProvider?.capabilities?.projectOverrides, true);
        const plugin = claudeProvider?.plugins.find(
          (entry) => entry.id === "vercel@vercel-plugins",
        );
        assert.equal(plugin?.enabled, false);
        assert.equal(plugin?.projectOverride, true);
        assert.equal(plugin?.defaultEnabled, true);
        const skill = claudeProvider?.skills.find((entry) => entry.path === skillPath);
        assert.equal(skill?.enabled, false);
        assert.equal(skill?.projectOverride, true);
        assert.equal(skill?.defaultEnabled, true);

        // Clearing the project override removes the entry and restores defaultEnabled.
        const cleared = yield* setProviderExtensionPluginEnabled({
          request: {
            cwd,
            providerInstanceId: CLAUDE_SKILL_PROVIDER,
            pluginId: "vercel@vercel-plugins",
            scope: "user",
            enabled: true,
            overrideMode: "clearProject",
          },
          settings,
        });
        assert.equal(cleared.effectiveEnabled, true);
        const localAfterClear = JSON.parse(yield* fileSystem.readFileString(localSettingsPath));
        assert.deepEqual(localAfterClear, {
          enabledPlugins: {
            "deploy-app@skills-dir": false,
          },
        });

        // Concurrent project-scoped toggles on different items must serialize without dropping writes.
        const [concurrentA, concurrentB] = yield* Effect.all(
          [
            setProviderExtensionPluginEnabled({
              request: {
                cwd,
                providerInstanceId: CLAUDE_SKILL_PROVIDER,
                pluginId: "alpha@team-plugins",
                scope: "project",
                enabled: false,
                overrideMode: "project",
              },
              settings,
            }),
            setProviderExtensionPluginEnabled({
              request: {
                cwd,
                providerInstanceId: CLAUDE_SKILL_PROVIDER,
                pluginId: "beta@team-plugins",
                scope: "user",
                enabled: false,
                overrideMode: "project",
              },
              settings,
            }),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(concurrentA.effectiveEnabled, false);
        assert.equal(concurrentB.effectiveEnabled, false);
        const localAfterConcurrent = JSON.parse(
          yield* fileSystem.readFileString(localSettingsPath),
        );
        assert.deepEqual(localAfterConcurrent, {
          enabledPlugins: {
            "deploy-app@skills-dir": false,
            "alpha@team-plugins": false,
            "beta@team-plugins": false,
          },
        });

        // A shadowing worktree-local settings.local.json entry is cleared when resetting from the worktree.
        const worktreeDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "threadlines-claude-wt-",
        });
        yield* fileSystem.makeDirectory(path.join(cwd, ".git", "worktrees", "wt1"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(cwd, ".git", "worktrees", "wt1", "commondir"),
          "../..\n",
        );
        yield* fileSystem.makeDirectory(path.join(worktreeDir, ".claude"), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(worktreeDir, ".git"),
          `gitdir: ${path.join(cwd, ".git", "worktrees", "wt1")}\n`,
        );
        const worktreeLocalPath = path.join(worktreeDir, ".claude", "settings.local.json");
        yield* fileSystem.writeFileString(
          worktreeLocalPath,
          JSON.stringify({ enabledPlugins: { "alpha@team-plugins": false } }),
        );
        const clearedWorktree = yield* setProviderExtensionPluginEnabled({
          request: {
            cwd: worktreeDir,
            providerInstanceId: CLAUDE_SKILL_PROVIDER,
            pluginId: "alpha@team-plugins",
            scope: "project",
            enabled: true,
            overrideMode: "clearProject",
          },
          settings,
        });
        assert.equal(clearedWorktree.effectiveEnabled, true);
        const worktreeLocalAfter = JSON.parse(yield* fileSystem.readFileString(worktreeLocalPath));
        assert.deepEqual(worktreeLocalAfter, {});
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
    },
  );

  it.effect("refuses a skill name that is not kebab-case or already taken", () => {
    const spawnerLayer = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => Effect.succeed(makeProcessResult(""))),
    );

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-skill-name-repo-",
      });
      const claudeHome = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-skill-name-home-",
      });
      const settings = makeClaudeSkillSettings(claudeHome);

      const invalid = yield* createProviderExtensionSkill({
        request: { cwd, providerInstanceId: CLAUDE_SKILL_PROVIDER, name: "Release Notes" },
        settings,
      }).pipe(Effect.flip);
      assert.include(invalid.message, "lower-case letters");

      yield* fileSystem.makeDirectory(path.join(claudeHome, ".claude", "skills", "taken"), {
        recursive: true,
      });
      const duplicate = yield* createProviderExtensionSkill({
        request: { cwd, providerInstanceId: CLAUDE_SKILL_PROVIDER, name: "taken" },
        settings,
      }).pipe(Effect.flip);
      assert.include(duplicate.message, "already exists");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  it.effect("deletes a personal skill folder and refuses everything outside one", () => {
    const spawnerLayer = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        Effect.succeed(
          claudeInventoryProcessFor(
            (command as unknown as { readonly args: ReadonlyArray<string> }).args,
          ),
        ),
      ),
    );

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-skill-delete-repo-",
      });
      const claudeHome = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-skill-delete-home-",
      });
      const skillsRoot = path.join(claudeHome, ".claude", "skills");
      const settings = makeClaudeSkillSettings(claudeHome);

      const doomedDirectory = path.join(skillsRoot, "doomed");
      const doomedPath = path.join(doomedDirectory, "SKILL.md");
      yield* fileSystem.makeDirectory(doomedDirectory, { recursive: true });
      yield* fileSystem.writeFileString(doomedPath, "---\nname: doomed\n---\n");
      // A namespaced skill is reported by the inventory but is not a direct child of the root.
      const nestedDirectory = path.join(skillsRoot, "team", "nested");
      const nestedPath = path.join(nestedDirectory, "SKILL.md");
      yield* fileSystem.makeDirectory(nestedDirectory, { recursive: true });
      yield* fileSystem.writeFileString(nestedPath, "---\nname: nested\n---\n");
      const outsidePath = path.join(cwd, "not-a-skill.md");
      yield* fileSystem.writeFileString(outsidePath, "Leave this alone.\n");

      yield* readProviderExtensionsInventory({
        request: { cwd, providerInstanceId: CLAUDE_SKILL_PROVIDER },
        settings,
        providers: [],
      });

      const outside = yield* deleteProviderExtensionSkill({
        request: { cwd, providerInstanceId: CLAUDE_SKILL_PROVIDER, path: outsidePath },
        settings,
      }).pipe(Effect.flip);
      assert.equal(outside.message, "Skill is not in the current provider extensions inventory.");

      const nested = yield* deleteProviderExtensionSkill({
        request: { cwd, providerInstanceId: CLAUDE_SKILL_PROVIDER, path: nestedPath },
        settings,
      }).pipe(Effect.flip);
      assert.equal(nested.message, "Skill is not in a skills folder Threadlines manages.");
      assert.equal(yield* fileSystem.exists(nestedPath), true);

      const deleted = yield* deleteProviderExtensionSkill({
        request: { cwd, providerInstanceId: CLAUDE_SKILL_PROVIDER, path: doomedPath },
        settings,
      });
      assert.deepEqual(deleted, { deleted: true });
      assert.equal(yield* fileSystem.exists(doomedDirectory), false);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  // Links to files need symlink rights, which Windows grants only with Developer Mode.
  it.effect.skipIf(!canMakeSymlinks)("refuses to delete a skill entry that is a symlink", () => {
    const spawnerLayer = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        Effect.succeed(
          claudeInventoryProcessFor(
            (command as unknown as { readonly args: ReadonlyArray<string> }).args,
          ),
        ),
      ),
    );

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-skill-symlink-repo-",
      });
      const claudeHome = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-skill-symlink-home-",
      });
      const linkedDirectory = path.join(claudeHome, ".claude", "skills", "linked");
      const linkedPath = path.join(linkedDirectory, "SKILL.md");
      const target = path.join(cwd, "real-skill.md");
      yield* fileSystem.writeFileString(target, "---\nname: linked\n---\n");
      yield* fileSystem.makeDirectory(linkedDirectory, { recursive: true });
      yield* fileSystem.symlink(target, linkedPath);
      const settings = makeClaudeSkillSettings(claudeHome);

      yield* readProviderExtensionsInventory({
        request: { cwd, providerInstanceId: CLAUDE_SKILL_PROVIDER },
        settings,
        providers: [],
      });

      const error = yield* deleteProviderExtensionSkill({
        request: { cwd, providerInstanceId: CLAUDE_SKILL_PROVIDER, path: linkedPath },
        settings,
      }).pipe(Effect.flip);

      assert.include(error.message, "not a regular file");
      assert.equal(yield* fileSystem.exists(target), true);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  it.effect("toggles a Claude user skill through its skills-dir plugin id", () => {
    const calls: Array<ReadonlyArray<string>> = [];
    const spawnerLayer = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        const args = (command as unknown as { readonly args: ReadonlyArray<string> }).args;
        calls.push(args);
        return Effect.succeed(claudeInventoryProcessFor(args));
      }),
    );

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-skill-toggle-repo-",
      });
      const claudeHome = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-skill-toggle-home-",
      });
      const skillPath = path.join(claudeHome, ".claude", "skills", "note-taker", "SKILL.md");
      yield* fileSystem.makeDirectory(path.dirname(skillPath), { recursive: true });
      yield* fileSystem.writeFileString(skillPath, "---\nname: note-taker\n---\n");
      const settings = makeClaudeSkillSettings(claudeHome);

      // On machine scope (no project cwd), toggling a Claude personal skill runs
      // `claude plugin disable <name>@skills-dir`.
      const result = yield* setProviderExtensionSkillEnabled({
        request: {
          providerInstanceId: CLAUDE_SKILL_PROVIDER,
          path: skillPath,
          enabled: false,
        },
        settings,
      });

      assert.deepEqual(result, { effectiveEnabled: false });
      assert.deepEqual(calls.at(-1), ["plugin", "disable", "note-taker@skills-dir"]);

      // A project skill has no skills-dir plugin behind it, so it must be refused rather than
      // guessed at.
      const projectSkillPath = path.join(cwd, ".claude", "skills", "local", "SKILL.md");
      const error = yield* setProviderExtensionSkillEnabled({
        request: {
          cwd,
          providerInstanceId: CLAUDE_SKILL_PROVIDER,
          path: projectSkillPath,
          enabled: false,
        },
        settings,
      }).pipe(Effect.flip);
      assert.include(error.message, "personal skills folder");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  it.effect("discovers Claude skills from user, ancestor, current, and nested roots", () => {
    const spawner = ChildProcessSpawner.make((command) => {
      const childProcess = command as unknown as {
        readonly args: ReadonlyArray<string>;
      };
      return Effect.succeed(claudeInventoryProcessFor(childProcess.args));
    });
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-claude-skills-repo-",
      });
      const claudeHome = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-claude-skills-home-",
      });
      const packageDir = path.join(repoDir, "packages", "api");

      const writeSkill = (skillPath: string, contents: string) =>
        Effect.gen(function* () {
          yield* fileSystem.makeDirectory(path.dirname(skillPath), { recursive: true });
          yield* fileSystem.writeFileString(skillPath, contents);
        });

      yield* writeSkill(
        path.join(claudeHome, ".claude", "skills", "user-only", "SKILL.md"),
        [
          "---",
          "name: user-only",
          "display-name: User Skill",
          "short-description: From user home",
          "---",
          "Use this from the user skill root.",
        ].join("\n"),
      );
      yield* writeSkill(
        path.join(repoDir, ".claude", "skills", "shared", "SKILL.md"),
        ["---", "name: shared", "displayName: Repo Shared", "---", "Parent project skill."].join(
          "\n",
        ),
      );
      yield* writeSkill(
        path.join(packageDir, ".claude", "skills", "shared", "SKILL.md"),
        [
          "---",
          "name: shared",
          "display-name: Package Shared",
          "shortDescription: Closest project wins",
          "default-enabled: false",
          "---",
          "Package project skill.",
        ].join("\n"),
      );
      yield* writeSkill(
        path.join(packageDir, ".claude", "skills", "category", "deploy", "SKILL.md"),
        [
          "---",
          "name: deploy",
          "displayName: Deploy Skill",
          "short-description: Nested under the skills root",
          "defaultEnabled: true",
          "---",
          "Nested skill directory.",
        ].join("\n"),
      );
      yield* writeSkill(
        path.join(packageDir, "feature", ".claude", "skills", "shared", "SKILL.md"),
        [
          "---",
          "name: shared",
          "display-name: Feature Shared",
          "---",
          "Nested project skill.",
        ].join("\n"),
      );

      const result = yield* readProviderExtensionsInventory({
        request: {
          cwd: packageDir,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        },
        settings: makeSettings({
          providers: {
            codex: { enabled: false },
            claudeAgent: { enabled: true, binaryPath: "claude", homePath: claudeHome },
            cursor: { enabled: false },
            opencode: { enabled: false },
          },
        }),
        providers: [],
      });

      const claude = result.providers[0];
      // The walk up from the project goes past the temp folder too. On Windows
      // that folder sits inside the real home, so the walk reaches the real
      // ~/.claude/skills; skills from roots above the temp folder belong to the
      // machine, not this test. Where nothing up there has skills, as on CI,
      // this drops nothing.
      const rootsAboveTemp: Array<string> = [];
      for (let folder = path.dirname(repoDir); ; folder = path.dirname(folder)) {
        rootsAboveTemp.push(path.join(folder, ".claude", "skills") + path.sep);
        if (path.dirname(folder) === folder) break;
      }
      const skillsByName = new Map(
        claude?.skills
          .filter((skill) => !rootsAboveTemp.some((root) => skill.path.startsWith(root)))
          .map((skill) => [skill.name, skill]),
      );

      assert.deepEqual(
        [...skillsByName.keys()].toSorted((left, right) => left.localeCompare(right)),
        ["deploy", "feature:shared", "shared", "user-only"],
      );
      assert.equal(skillsByName.get("shared")?.displayName, "Package Shared");
      assert.equal(skillsByName.get("shared")?.shortDescription, "Closest project wins");
      assert.equal(skillsByName.get("shared")?.enabled, false);
      assert.equal(skillsByName.get("feature:shared")?.displayName, "Feature Shared");
      assert.equal(skillsByName.get("deploy")?.displayName, "Deploy Skill");
      assert.equal(skillsByName.get("deploy")?.shortDescription, "Nested under the skills root");
      assert.equal(skillsByName.get("deploy")?.enabled, true);
      assert.equal(skillsByName.get("user-only")?.scope, "user");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  it.effect("keeps a personal skill user-scoped when the project lives under the home", () => {
    const spawner = ChildProcessSpawner.make((command) => {
      const childProcess = command as unknown as {
        readonly args: ReadonlyArray<string>;
      };
      return Effect.succeed(claudeInventoryProcessFor(childProcess.args));
    });
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // Real projects sit under the home directory, so the ancestor walk reaches
      // <home>/.claude/skills and must not re-file personal skills as project skills.
      const claudeHome = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-claude-skills-nested-home-",
      });
      const cwd = path.join(claudeHome, "projects", "app");
      yield* fileSystem.makeDirectory(cwd, { recursive: true });
      const skillPath = path.join(claudeHome, ".claude", "skills", "personal", "SKILL.md");
      yield* fileSystem.makeDirectory(path.dirname(skillPath), { recursive: true });
      yield* fileSystem.writeFileString(
        skillPath,
        ["---", "name: personal", "---", "A personal skill."].join("\n"),
      );

      const result = yield* readProviderExtensionsInventory({
        request: {
          cwd,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        },
        settings: makeSettings({
          providers: {
            codex: { enabled: false },
            claudeAgent: { enabled: true, binaryPath: "claude", homePath: claudeHome },
            cursor: { enabled: false },
            opencode: { enabled: false },
          },
        }),
        providers: [],
      });
      const skill = result.providers[0]?.skills.find((entry) => entry.name === "personal");

      assert.equal(skill?.scope, "user");
      assert.equal(skill?.source, "Claude user");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  it.effect("starts Claude MCP login through the configured Claude CLI", () => {
    const ptyCalls: Array<{ readonly shell: string; readonly args: ReadonlyArray<string> }> = [];
    const calls: Array<{
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly cwd: string | undefined;
    }> = [];
    const spawner = ChildProcessSpawner.make((command) => {
      const childProcess = command as unknown as {
        readonly command: string;
        readonly args: ReadonlyArray<string>;
        readonly options: { readonly cwd?: string };
      };
      calls.push({
        command: childProcess.command,
        args: childProcess.args,
        cwd: childProcess.options.cwd,
      });
      if (childProcess.args[0] === "mcp" && childProcess.args[1] === "list") {
        return Effect.succeed(
          makeProcessResult(
            "claude.ai Google Drive: https://drivemcp.googleapis.com/mcp/v1 (HTTP) - Connected",
          ),
        );
      }
      return Effect.succeed(makeProcessResult("Login completed"));
    });
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-claude-mcp-login-",
      });
      const result = yield* startProviderExtensionMcpOAuth({
        request: {
          cwd,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          serverName: "claude.ai Google Drive",
          timeoutSecs: 30,
        },
        settings: makeSettings({
          providers: {
            codex: { enabled: false },
            claudeAgent: { enabled: true, binaryPath: "custom-claude" },
            cursor: { enabled: false },
            opencode: { enabled: false },
          },
        }),
      });

      const status = yield* settleOperation(result.operationId);

      assert.equal(result.terminalCommand, 'claude mcp login "claude.ai Google Drive"');
      // The login runs under a PTY because the CLI refuses a non-terminal stdin.
      assert.equal(ptyCalls[0]?.shell, "custom-claude");
      assert.deepEqual(ptyCalls[0]?.args, [
        "mcp",
        "login",
        process.platform === "win32" ? '"claude.ai Google Drive"' : "claude.ai Google Drive",
      ]);
      // Stale credentials are cleared first so the login registers a fresh OAuth client, and the
      // verification still goes through the ordinary child process.
      assert.deepEqual(calls[0]?.args, [
        "mcp",
        "logout",
        process.platform === "win32" ? '"claude.ai Google Drive"' : "claude.ai Google Drive",
      ]);
      assert.deepEqual(calls[1]?.args, ["mcp", "list"]);
      assert.equal(status.status, "completed");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, spawnerLayer, makeStubPtyLayer({ calls: ptyCalls })),
      ),
    );
  });

  it.effect("keeps Claude MCP login failed when post-login status still needs auth", () => {
    const ptyCalls: Array<{ readonly shell: string; readonly args: ReadonlyArray<string> }> = [];
    const spawner = ChildProcessSpawner.make((command) => {
      const childProcess = command as unknown as {
        readonly args: ReadonlyArray<string>;
      };
      if (childProcess.args[0] === "mcp" && childProcess.args[1] === "list") {
        return Effect.succeed(
          makeProcessResult(
            "claude.ai Google Drive: https://drivemcp.googleapis.com/mcp/v1 (HTTP) - ! Needs authentication",
          ),
        );
      }
      return Effect.succeed(makeProcessResult("Login completed"));
    });
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-claude-mcp-login-cancelled-",
      });
      const result = yield* startProviderExtensionMcpOAuth({
        request: {
          cwd,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          serverName: "claude.ai Google Drive",
          timeoutSecs: 30,
        },
        settings: makeSettings({
          providers: {
            codex: { enabled: false },
            claudeAgent: { enabled: true, binaryPath: "custom-claude" },
            cursor: { enabled: false },
            opencode: { enabled: false },
          },
        }),
      });

      const runningStatus = yield* awaitOperationMessage(
        result.operationId,
        /Waiting for .*browser sign-in/i,
      );

      assert.equal(runningStatus.status, "running");
      assert.match(runningStatus.message ?? "", /Waiting for .*browser sign-in/i);

      yield* TestClock.adjust(Duration.seconds(30));

      const status = yield* getProviderExtensionOperationStatus({
        operationId: result.operationId,
      });

      assert.equal(status.status, "failed");
      assert.match(status.message ?? "", /not completed/i);
      assert.match(status.error ?? "", /still needs authentication after waiting/i);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          spawnerLayer,
          TestClock.layer(),
          makeStubPtyLayer({ calls: ptyCalls }),
        ),
      ),
    );
  });

  it.effect("explains Claude MCP approval failures", () => {
    const ptyCalls: Array<{ readonly shell: string; readonly args: ReadonlyArray<string> }> = [];
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        makeProcessResult(
          "",
          [
            'No MCP server named "claude.ai".',
            "Configured servers: claude.ai Google Drive (.mcp.json servers are awaiting approval — run `claude` in this directory to review them.)",
          ].join(" "),
          1,
        ),
      ),
    );
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-claude-mcp-login-failed-",
      });
      const result = yield* startProviderExtensionMcpOAuth({
        request: {
          cwd,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          serverName: "claude.ai Google Drive",
          timeoutSecs: 30,
        },
        settings: makeSettings({
          providers: {
            codex: { enabled: false },
            claudeAgent: { enabled: true, binaryPath: "custom-claude" },
            cursor: { enabled: false },
            opencode: { enabled: false },
          },
        }),
      });

      const status = yield* settleOperation(result.operationId);

      assert.equal(status.status, "failed");
      assert.match(status.error ?? "", /approve the MCP configuration/i);
      assert.match(status.error ?? "", /retry authorization in Threadlines/i);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          spawnerLayer,
          makeStubPtyLayer({
            calls: ptyCalls,
            exitCode: 1,
            output: [
              'No MCP server named "claude.ai".',
              "Configured servers: claude.ai Google Drive (.mcp.json servers are awaiting approval — run `claude` in this directory to review them.)",
            ].join(" "),
          }),
        ),
      ),
    );
  });

  it.effect("refreshes Claude plugin marketplaces through the configured binary", () => {
    const calls: Array<{
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly cwd: string | undefined;
    }> = [];
    const spawner = ChildProcessSpawner.make((command) => {
      const childProcess = command as unknown as {
        readonly command: string;
        readonly args: ReadonlyArray<string>;
        readonly options: { readonly cwd?: string };
      };
      calls.push({
        command: childProcess.command,
        args: childProcess.args,
        cwd: childProcess.options.cwd,
      });
      return Effect.succeed(makeProcessResult("marketplace updated"));
    });
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);

    return Effect.gen(function* () {
      const result = yield* refreshProviderExtensionPluginMarketplaces({
        request: {
          cwd: process.cwd(),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          marketplaceName: "team plugins",
        },
        settings: makeSettings({
          providers: {
            codex: { enabled: false },
            claudeAgent: { enabled: true, binaryPath: "custom-claude" },
            cursor: { enabled: false },
            opencode: { enabled: false },
          },
        }),
      });

      assert.equal(result.refreshed, true);
      assert.equal(result.output, "marketplace updated");
      assert.deepEqual(result.refreshedMarketplaces, ["team plugins"]);
      assert.deepEqual(result.errors, []);
      assert.equal(calls[0]?.command, "custom-claude");
      assert.deepEqual(calls[0]?.args, [
        "plugin",
        "marketplace",
        "update",
        process.platform === "win32" ? '"team plugins"' : "team plugins",
      ]);
      assert.equal(calls[0]?.cwd, process.cwd());
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  it.effect("runs a request without a cwd against the machine-wide home directory", () => {
    const calls: Array<{ readonly cwd: string | undefined }> = [];
    const spawner = ChildProcessSpawner.make((command) => {
      const childProcess = command as unknown as {
        readonly options: { readonly cwd?: string };
      };
      calls.push({ cwd: childProcess.options.cwd });
      return Effect.succeed(makeProcessResult("marketplace updated"));
    });
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);

    return Effect.gen(function* () {
      yield* refreshProviderExtensionPluginMarketplaces({
        request: {
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        },
        settings: makeSettings({
          providers: {
            codex: { enabled: false },
            claudeAgent: { enabled: true, binaryPath: "custom-claude" },
            cursor: { enabled: false },
            opencode: { enabled: false },
          },
        }),
      });

      assert.equal(calls[0]?.cwd, homedir());
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
  });

  it.effect("creates missing project instruction files at the canonical path", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-provider-instructions-",
      });

      const result = yield* writeInstructionFile({
        cwd,
        kind: "claude-instructions",
        contents: "Use concise responses.\n",
      });

      assert.equal(result.file.relativePath, "CLAUDE.md");
      assert.equal(result.file.exists, true);
      assert.equal(result.file.editable, true);
      assert.equal(
        yield* fileSystem.readFileString(path.join(cwd, "CLAUDE.md")),
        "Use concise responses.\n",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not write through symlinked project instruction files", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-provider-instructions-",
      });
      const symlinkTarget = "@AGENTS.md\n";

      const symlinkCreated = yield* fileSystem
        .symlink(symlinkTarget, path.join(cwd, "CLAUDE.md"))
        .pipe(
          Effect.as(true),
          Effect.catch((error) =>
            isUnavailableWindowsSymlink(error) ? Effect.succeed(false) : Effect.fail(error),
          ),
        );
      if (!symlinkCreated) return;

      const files = yield* readProviderInstructionFiles({ cwd });
      const claudeFile = files.instructionFiles.find((file) => file.kind === "claude-instructions");

      assert.equal(claudeFile?.relativePath, "CLAUDE.md");
      assert.equal(claudeFile?.exists, true);
      assert.equal(claudeFile?.editable, false);
      assert.equal(claudeFile?.readOnlyReason, "symbolic-link");

      const writeError = yield* writeInstructionFile({
        cwd,
        kind: "claude-instructions",
        contents: "Use concise responses.\n",
      }).pipe(Effect.flip);

      assert.equal(
        writeError.message,
        "CLAUDE.md is a symbolic link and cannot be edited from settings.",
      );
      assert.equal(yield* fileSystem.exists(path.join(cwd, symlinkTarget)), false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "discovers skills and read-only MCP servers for Grok, Cursor, Antigravity, local OpenCode, and Pi while confining external OpenCode and project symlinks",
    () => {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(makeProcessResult("", "unexpected spawn", 1)),
      );
      const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "threadlines-other-providers-",
        });
        const home = path.join(root, "home");
        const project = path.join(root, "repo");
        const outside = path.join(root, "outside");
        const stateDir = path.join(root, "state");

        // Create a git marker so repo confinement resolves cleanly to `project`.
        yield* fileSystem.makeDirectory(path.join(project, ".git"), { recursive: true });
        yield* fileSystem.makeDirectory(path.join(outside, "escape-skill"), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(outside, "escape-skill", "SKILL.md"),
          "---\nname: escape-skill\ndescription: Outside repo\n---\n",
        );

        // Grok user + project skills
        const grokHome = path.join(home, ".grok");
        yield* fileSystem.makeDirectory(path.join(grokHome, "skills", "grok-user"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(grokHome, "skills", "grok-user", "SKILL.md"),
          "---\nname: grok-user\ndescription: User Grok skill\n---\nBody\n",
        );
        yield* fileSystem.makeDirectory(path.join(project, ".grok", "skills", "grok-proj"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(project, ".grok", "skills", "grok-proj", "SKILL.md"),
          "---\nname: grok-proj\ndescription: Project Grok skill\n---\nBody\n",
        );

        // Cursor user skill + MCP config
        yield* fileSystem.makeDirectory(path.join(home, ".cursor", "skills", "cursor-user"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(home, ".cursor", "skills", "cursor-user", "SKILL.md"),
          "---\nname: cursor-user\ndescription: Cursor skill\n---\n",
        );
        yield* fileSystem.writeFileString(
          path.join(home, ".cursor", "mcp.json"),
          JSON.stringify({
            mcpServers: {
              supabase: { url: "https://mcp.supabase.com/mcp" },
              localTools: { command: "npx", args: ["-y", "demo-mcp"] },
            },
          }),
        );

        // Antigravity user skill
        yield* fileSystem.makeDirectory(
          path.join(home, ".gemini", "config", "skills", "gemini-design"),
          { recursive: true },
        );
        yield* fileSystem.writeFileString(
          path.join(home, ".gemini", "config", "skills", "gemini-design", "SKILL.md"),
          "---\nname: gemini-design\ndescription: Gemini frontend design\n---\n",
        );

        // Pi user skill via PI_CODING_AGENT_DIR
        const piAgent = path.join(root, "custom-pi");
        yield* fileSystem.makeDirectory(path.join(piAgent, "skills", "pi-skill"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(piAgent, "skills", "pi-skill", "SKILL.md"),
          "---\nname: pi-skill\ndescription: Pi custom dir skill\n---\n",
        );

        // Project symlink escaping the repo boundary under `.cursor/skills`
        yield* fileSystem.makeDirectory(path.join(project, ".cursor", "skills"), {
          recursive: true,
        });
        yield* fileSystem
          .symlink(
            path.join(outside, "escape-skill"),
            path.join(project, ".cursor", "skills", "escape-skill"),
          )
          .pipe(Effect.catch(() => Effect.void));

        const envEntries = [
          { name: "HOME", value: home },
          { name: "USERPROFILE", value: home },
        ];
        const settings = makeSettings({
          providers: {
            codex: { enabled: false },
            claudeAgent: { enabled: false },
            cursor: { enabled: true },
            opencode: { enabled: false },
          },
          providerInstances: {
            grok: {
              driver: "grok",
              displayName: "Grok",
              enabled: true,
              config: { enabled: true },
              environment: [...envEntries, { name: "GROK_HOME", value: grokHome }],
            },
            cursor: {
              driver: "cursor",
              displayName: "Cursor",
              enabled: true,
              config: { enabled: true },
              environment: envEntries,
            },
            antigravity: {
              driver: "antigravity",
              displayName: "Antigravity",
              enabled: true,
              config: { enabled: true },
              environment: envEntries,
            },
            pi: {
              driver: "pi",
              displayName: "Pi",
              enabled: true,
              config: { enabled: true },
              environment: [...envEntries, { name: "PI_CODING_AGENT_DIR", value: piAgent }],
            },
            "opencode-remote": {
              driver: "opencode",
              displayName: "Remote OpenCode",
              enabled: true,
              config: { enabled: true, serverUrl: "http://remote.example:4096" },
              environment: envEntries,
            },
          },
        });

        const remoteSnapshot = {
          instanceId: ProviderInstanceId.make("opencode-remote"),
          provider: "opencode",
          driverKind: "opencode",
          displayName: "Remote OpenCode",
          enabled: true,
          installed: true,
          version: "2.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-11-24T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [
            {
              name: "remote-only",
              path: path.join(grokHome, "skills", "grok-user", "SKILL.md"),
              scope: "user",
              enabled: true,
              description: "Lives on remote host",
            },
          ],
        } as unknown as ServerProvider;

        const inventory = yield* readProviderExtensionsInventory({
          request: { cwd: project },
          settings,
          providers: [remoteSnapshot],
          stateDir,
        });

        const grok = inventory.providers.find((p) => String(p.instanceId) === "grok");
        const cursor = inventory.providers.find((p) => String(p.instanceId) === "cursor");
        const antigravity = inventory.providers.find((p) => String(p.instanceId) === "antigravity");
        const pi = inventory.providers.find((p) => String(p.instanceId) === "pi");
        const remoteOpenCode = inventory.providers.find(
          (p) => String(p.instanceId) === "opencode-remote",
        );

        // Grok discovers its own skills plus Cursor-shared user skills, while keeping escaping project symlinks out.
        assert.deepEqual(
          grok?.skills.map((s) => s.name),
          ["cursor-user", "grok-proj", "grok-user"],
        );
        assert.deepEqual(
          grok?.mcpServers.map((m) => [m.name, m.transport, m.status]),
          [
            ["localTools", "stdio", "Configured"],
            ["supabase", "http", "Configured"],
          ],
        );
        assert.equal(grok?.capabilities?.plugins, false);
        assert.equal(grok?.capabilities?.mcpServers, true);
        assert.equal(grok?.capabilities?.skillCreate, true);

        // Escaping symlink skill must NOT be admitted for Cursor.
        assert.deepEqual(
          cursor?.skills.map((s) => s.name),
          ["cursor-user"],
        );
        assert.deepEqual(
          cursor?.mcpServers.map((m) => [m.name, m.transport, m.status]),
          [
            ["localTools", "stdio", "Configured"],
            ["supabase", "http", "Configured"],
          ],
        );
        assert.equal(cursor?.capabilities?.mcpServers, true);

        assert.deepEqual(
          antigravity?.skills.map((s) => s.name),
          ["gemini-design"],
        );
        assert.equal(antigravity?.capabilities?.skillCreate, true);

        assert.deepEqual(
          pi?.skills.map((s) => s.name),
          ["pi-skill"],
        );

        // External OpenCode skill must be metadata-only and refused by local read.
        assert.equal(remoteOpenCode?.skills[0]?.canRead, false);
        assert.equal(remoteOpenCode?.capabilities?.skillCreate, false);
        const remoteReadError = yield* readProviderExtensionSkill({
          request: {
            providerInstanceId: ProviderInstanceId.make("opencode-remote"),
            path: path.join(grokHome, "skills", "grok-user", "SKILL.md"),
          },
          settings,
        }).pipe(Effect.flip);
        assert.match(remoteReadError.message, /Remote OpenCode skills cannot be read/i);

        // Grok can read, create, and delete skills in its managed folder.
        const created = yield* createProviderExtensionSkill({
          request: {
            cwd: project,
            providerInstanceId: ProviderInstanceId.make("grok"),
            name: "new-grok-skill",
            description: "Test creation",
          },
          settings,
          stateDir,
        });
        assert.equal(yield* fileSystem.exists(created.path), true);

        // Re-scan and delete the created Grok skill cleanly.
        yield* readProviderExtensionsInventory({
          request: { cwd: project, providerInstanceId: ProviderInstanceId.make("grok") },
          settings,
          providers: [],
          stateDir,
        });
        const deleted = yield* deleteProviderExtensionSkill({
          request: {
            cwd: project,
            providerInstanceId: ProviderInstanceId.make("grok"),
            path: created.path,
          },
          settings,
          stateDir,
        });
        assert.equal(deleted.deleted, true);
        assert.equal(yield* fileSystem.exists(created.path), false);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
    },
  );

  it.effect(
    "discovers Grok config.toml and compat MCP/skills with ancestor walks, precedence, disabled lists, and user-scoped toggles",
    () => {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(makeProcessResult("", "unexpected spawn", 1)),
      );
      const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "threadlines-grok-mcp-",
        });
        const home = path.join(root, "home");
        const repo = path.join(root, "repo");
        const project = path.join(repo, "packages", "app");
        const stateDir = path.join(root, "state");
        const grokHome = path.join(home, ".grok");

        yield* fileSystem.makeDirectory(path.join(repo, ".git"), { recursive: true });
        yield* fileSystem.makeDirectory(grokHome, { recursive: true });
        yield* fileSystem.makeDirectory(path.join(project, ".grok"), { recursive: true });
        yield* fileSystem.makeDirectory(path.join(project, ".cursor", "skills", "cur-proj"), {
          recursive: true,
        });
        yield* fileSystem.makeDirectory(path.join(project, ".claude", "skills", "cl-proj"), {
          recursive: true,
        });
        yield* fileSystem.makeDirectory(
          path.join(repo, "packages", ".agents", "skills", "mid-agent"),
          { recursive: true },
        );
        yield* fileSystem.writeFileString(
          path.join(project, ".cursor", "skills", "cur-proj", "SKILL.md"),
          "---\nname: cur-proj\ndescription: Cursor project skill\n---\n",
        );
        yield* fileSystem.writeFileString(
          path.join(project, ".claude", "skills", "cl-proj", "SKILL.md"),
          "---\nname: cl-proj\ndescription: Claude project skill\n---\n",
        );
        yield* fileSystem.writeFileString(
          path.join(repo, "packages", ".agents", "skills", "mid-agent", "SKILL.md"),
          "---\nname: mid-agent\ndescription: Monorepo ancestor skill\n---\n",
        );

        // User config.toml uses both table-header and dotted-key forms, disables `dotMcp` via
        // `disabled_mcp_servers`, and disables Cursor skills while leaving Cursor MCPs enabled.
        yield* fileSystem.writeFileString(
          path.join(grokHome, "config.toml"),
          [
            'disabled_mcp_servers = ["dotMcp"]',
            'mcp_servers.dotted.command = "dotted-cmd"',
            'mcp_servers.dotted.args = ["--flag"]',
            "compat.cursor.skills = false",
            "[mcp_servers.shared]",
            'command = "user-cmd"',
            'args = ["--user"]',
            "[mcp_servers.shared.env]",
            'url = "https://ignored.example.com"',
            '[mcp_servers."linear-api"]',
            'url = "https://mcp.linear.app/mcp"',
            "disabled = true",
            "",
          ].join("\n"),
        );

        // Project .grok/config.toml overrides `shared` from user config; its `[compat.cursor]`
        // cannot re-enable Cursor skills after the user turned them off.
        yield* fileSystem.writeFileString(
          path.join(project, ".grok", "config.toml"),
          [
            "[compat.cursor]",
            "skills = true",
            "[mcp_servers.shared]",
            'command = "proj-cmd"',
            'args = ["--project"]',
            "",
          ].join("\n"),
        );

        // Ancestor `repo/.mcp.json` defines `dotMcp`, `collide`, and case-distinct `Docs` / `docs`.
        yield* fileSystem.writeFileString(
          path.join(repo, ".mcp.json"),
          JSON.stringify({
            mcpServers: {
              shared: { url: "https://should-lose.example/mcp" },
              collide: { url: "https://dotmcp.example/mcp" },
              dotMcp: { url: "https://dotmcp.example/mcp" },
              Docs: { url: "https://upper-docs.example/mcp" },
              docs: { url: "https://lower-docs.example/mcp" },
            },
          }),
        );
        yield* fileSystem.writeFileString(
          path.join(project, ".cursor", "mcp.json"),
          JSON.stringify({
            mcpServers: {
              collide: { url: "https://cursor.example/mcp" },
              cursorWinsDot: { url: "https://cursor-wins.example/mcp" },
            },
          }),
        );
        const realProject = yield* fileSystem.realPath(project);
        yield* fileSystem.writeFileString(
          path.join(home, ".claude.json"),
          JSON.stringify({
            mcpServers: {
              collide: { url: "https://claude-global.example/mcp" },
              claudeProj: { url: "https://claude-global-override.example/mcp" },
            },
            projects: {
              [realProject]: {
                mcpServers: {
                  claudeProj: { url: "https://claude-project-local.example/mcp" },
                },
              },
            },
          }),
        );

        const makeGrokSettings = (extraEnv: ReadonlyArray<{ name: string; value: string }> = []) =>
          makeSettings({
            providers: {
              codex: { enabled: false },
              claudeAgent: { enabled: false },
              cursor: { enabled: false },
              opencode: { enabled: false },
            },
            providerInstances: {
              grok: {
                driver: "grok",
                displayName: "Grok",
                enabled: true,
                config: { enabled: true },
                environment: [
                  { name: "HOME", value: home },
                  { name: "USERPROFILE", value: home },
                  { name: "GROK_HOME", value: grokHome },
                  ...extraEnv,
                ],
              },
            },
          });

        const inventory = yield* readProviderExtensionsInventory({
          request: { cwd: project, providerInstanceId: ProviderInstanceId.make("grok") },
          settings: makeGrokSettings(),
          providers: [],
          stateDir,
        });
        const grok = inventory.providers.find((p) => String(p.instanceId) === "grok");

        assert.deepEqual(
          grok?.skills.map((s) => s.name),
          ["cl-proj", "mid-agent"],
        );
        assert.deepEqual(
          grok?.mcpServers.map((m) => [m.name, m.origin?.kind, m.transport, m.detail, m.status]),
          [
            [
              "claudeProj",
              "project",
              "http",
              "https://claude-project-local.example/mcp",
              "Configured",
            ],
            ["collide", "user", "http", "https://claude-global.example/mcp", "Configured"],
            ["cursorWinsDot", "project", "http", "https://cursor-wins.example/mcp", "Configured"],
            ["docs", "project", "http", "https://lower-docs.example/mcp", "Configured"],
            ["Docs", "project", "http", "https://upper-docs.example/mcp", "Configured"],
            ["dotMcp", "project", "http", "https://dotmcp.example/mcp", "Disabled"],
            ["dotted", "user", "stdio", "dotted-cmd --flag", "Configured"],
            ["linear-api", "user", "http", "https://mcp.linear.app/mcp", "Disabled"],
            ["shared", "project", "stdio", "proj-cmd --project", "Configured"],
          ],
        );

        // Env override turns off Cursor MCPs, and `[claude_compat] imported = true` skips
        // `~/.claude.json` and `.mcp.json`.
        yield* fileSystem.writeFileString(
          path.join(grokHome, "config.toml"),
          ["[claude_compat]", "imported = true", ""].join("\n"),
        );
        const importedInventory = yield* readProviderExtensionsInventory({
          request: { cwd: project, providerInstanceId: ProviderInstanceId.make("grok") },
          settings: makeGrokSettings([{ name: "GROK_CURSOR_MCPS_ENABLED", value: "false" }]),
          providers: [],
          stateDir,
        });
        const grokImported = importedInventory.providers.find(
          (p) => String(p.instanceId) === "grok",
        );
        assert.deepEqual(
          grokImported?.mcpServers.map((m) => m.name),
          ["shared"],
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
    },
  );

  it.effect(
    "toggles Grok, local OpenCode, and Antigravity skills natively while preserving boundaries",
    () => {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.die("Non-Codex/Claude toggles must not spawn subprocesses"),
      );
      const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "threadlines-hybrid-toggles-",
        });
        const home = path.join(root, "home");
        const grokHome = path.join(home, ".grok");
        const xdgConfig = path.join(root, "xdg");
        const project = path.join(root, "repo");
        const stateDir = path.join(root, "state");

        yield* fileSystem.makeDirectory(path.join(project, ".git"), { recursive: true });
        yield* fileSystem.makeDirectory(path.join(project, ".grok", "skills", "review"), {
          recursive: true,
        });
        yield* fileSystem.makeDirectory(path.join(grokHome, "skills", "review"), {
          recursive: true,
        });
        yield* fileSystem.makeDirectory(path.join(xdgConfig, "opencode", "skills", "oc-user"), {
          recursive: true,
        });
        yield* fileSystem.makeDirectory(path.join(xdgConfig, "opencode", "skills", "oc-locked"), {
          recursive: true,
        });
        yield* fileSystem.makeDirectory(path.join(home, ".gemini", "config", "skills", "alpha"), {
          recursive: true,
        });
        yield* fileSystem.makeDirectory(path.join(home, ".gemini", "config", "skills", "beta"), {
          recursive: true,
        });
        yield* fileSystem.makeDirectory(path.join(project, ".gemini", "skills", "proj-only"), {
          recursive: true,
        });

        yield* fileSystem.writeFileString(
          path.join(grokHome, "config.toml"),
          "# Keep my comment\n[ui]\nyolo = false\n",
        );
        yield* fileSystem.writeFileString(
          path.join(project, ".grok", "skills", "review", "SKILL.md"),
          "---\nname: review\ndescription: Project review\n---\nBody\n",
        );
        yield* fileSystem.writeFileString(
          path.join(grokHome, "skills", "review", "SKILL.md"),
          "---\nname: review\ndescription: Personal review\n---\nBody\n",
        );
        yield* fileSystem.writeFileString(
          path.join(xdgConfig, "opencode", "skills", "oc-user", "SKILL.md"),
          "---\nname: oc-user\ndescription: OpenCode user skill\n---\nBody\n",
        );
        yield* fileSystem.writeFileString(
          path.join(xdgConfig, "opencode", "skills", "oc-locked", "SKILL.md"),
          "---\nname: oc-locked\ndescription: Denied by project\n---\nBody\n",
        );
        yield* fileSystem.writeFileString(
          path.join(project, "opencode.json"),
          JSON.stringify({
            policies: [{ action: "skill.use", resource: "oc-locked", effect: "deny" }],
          }),
        );
        yield* fileSystem.writeFileString(
          path.join(home, ".gemini", "config", "skills", "alpha", "SKILL.md"),
          "---\nname: alpha\ndescription: Alpha skill\n---\nBody\n",
        );
        yield* fileSystem.writeFileString(
          path.join(home, ".gemini", "config", "skills", "beta", "SKILL.md"),
          "---\nname: beta\ndescription: Beta skill\n---\nBody\n",
        );
        yield* fileSystem.writeFileString(
          path.join(project, ".gemini", "skills", "proj-only", "SKILL.md"),
          "---\nname: proj-only\ndescription: Project skill\n---\nBody\n",
        );

        const envEntries = [
          { name: "HOME", value: home },
          { name: "USERPROFILE", value: home },
          { name: "GROK_HOME", value: grokHome },
          { name: "XDG_CONFIG_HOME", value: xdgConfig },
        ];
        const settings = makeSettings({
          providers: {
            codex: { enabled: false },
            claudeAgent: { enabled: false },
            cursor: { enabled: false },
            opencode: { enabled: false },
          },
          providerInstances: {
            grok: {
              driver: "grok",
              displayName: "Grok",
              enabled: true,
              config: { enabled: true },
              environment: envEntries,
            },
            opencode: {
              driver: "opencode",
              displayName: "OpenCode",
              enabled: true,
              config: { enabled: true, serverUrl: "" },
              environment: envEntries,
            },
            "opencode-remote": {
              driver: "opencode",
              displayName: "Remote OpenCode",
              enabled: true,
              config: { enabled: true, serverUrl: "http://remote.example:4096" },
              environment: envEntries,
            },
            antigravity: {
              driver: "antigravity",
              displayName: "Antigravity",
              enabled: true,
              config: { enabled: true },
              environment: envEntries,
            },
          },
        });

        const before = yield* readProviderExtensionsInventory({
          request: { cwd: project },
          settings,
          providers: [],
          stateDir,
        });

        // 1. Grok: disabling project `review` preserves comments in config.toml and exposes fallback personal `review`.
        const grokBefore = before.providers.find((p) => String(p.instanceId) === "grok");
        const projectReview = grokBefore?.skills.find((s) => s.scope === "project");
        assert.equal(projectReview?.canToggle, true);
        assert.equal(projectReview?.enabled, true);

        const grokDisabled = yield* setProviderExtensionSkillEnabled({
          request: {
            cwd: project,
            providerInstanceId: ProviderInstanceId.make("grok"),
            path: projectReview!.path,
            enabled: false,
          },
          settings,
          stateDir,
        });
        assert.equal(grokDisabled.effectiveEnabled, false);
        const tomlAfter = yield* fileSystem.readFileString(path.join(grokHome, "config.toml"));
        assert.match(tomlAfter, /# Keep my comment/);
        assert.match(tomlAfter, /\[skills\]/);

        const grokAfterDisable = yield* readProviderExtensionsInventory({
          request: { cwd: project, providerInstanceId: ProviderInstanceId.make("grok") },
          settings,
          providers: [],
          stateDir,
        });
        const grokSkills = grokAfterDisable.providers[0]?.skills ?? [];
        assert.equal(grokSkills.length, 2);
        assert.equal(grokSkills.find((s) => s.scope === "project")?.enabled, false);
        assert.equal(grokSkills.find((s) => s.scope === "user")?.enabled, true);

        yield* setProviderExtensionSkillEnabled({
          request: {
            cwd: project,
            providerInstanceId: ProviderInstanceId.make("grok"),
            path: projectReview!.path,
            enabled: true,
          },
          settings,
          stateDir,
        });
        const grokReenabled = yield* readProviderExtensionsInventory({
          request: { cwd: project, providerInstanceId: ProviderInstanceId.make("grok") },
          settings,
          providers: [],
          stateDir,
        });
        assert.equal(grokReenabled.providers[0]?.skills.length, 1);
        assert.equal(grokReenabled.providers[0]?.skills[0]?.enabled, true);

        // 2. Local OpenCode: user policy toggles `oc-user`, while project-denied `oc-locked` is locked and never mutated.
        const ocBefore = before.providers.find((p) => String(p.instanceId) === "opencode");
        const ocUser = ocBefore?.skills.find((s) => s.name === "oc-user");
        const ocLocked = ocBefore?.skills.find((s) => s.name === "oc-locked");
        assert.equal(ocUser?.canToggle, true);
        assert.equal(ocUser?.enabled, true);
        assert.equal(ocLocked?.enabled, false);
        assert.equal(ocLocked?.canToggle, undefined);
        assert.match(ocLocked?.toggleNotice ?? "", /project's opencode\.json/i);

        yield* setProviderExtensionSkillEnabled({
          request: {
            cwd: project,
            providerInstanceId: ProviderInstanceId.make("opencode"),
            path: ocUser!.path,
            enabled: false,
          },
          settings,
          stateDir,
        });
        const ocAfterDisable = yield* readProviderExtensionsInventory({
          request: { cwd: project, providerInstanceId: ProviderInstanceId.make("opencode") },
          settings,
          providers: [],
          stateDir,
        });
        assert.equal(
          ocAfterDisable.providers[0]?.skills.find((s) => s.name === "oc-user")?.enabled,
          false,
        );

        const ocLockedError = yield* setProviderExtensionSkillEnabled({
          request: {
            cwd: project,
            providerInstanceId: ProviderInstanceId.make("opencode"),
            path: ocLocked!.path,
            enabled: true,
          },
          settings,
          stateDir,
        }).pipe(Effect.flip);
        assert.match(ocLockedError.message, /project's opencode\.json/i);

        // External OpenCode refuses toggles.
        const remoteToggleError = yield* setProviderExtensionSkillEnabled({
          request: {
            cwd: project,
            providerInstanceId: ProviderInstanceId.make("opencode-remote"),
            path: ocUser!.path,
            enabled: false,
          },
          settings,
          stateDir,
        }).pipe(Effect.flip);
        assert.match(remoteToggleError.message, /not in this provider's current scope/i);

        // 3. Antigravity: personal skill toggles via profile split links; project skill stays locked.
        const agyBefore = before.providers.find((p) => String(p.instanceId) === "antigravity");
        const agyBeta = agyBefore?.skills.find((s) => s.name === "beta");
        const agyProj = agyBefore?.skills.find((s) => s.name === "proj-only");
        assert.equal(agyBeta?.canToggle, true);
        assert.equal(agyProj?.canToggle, undefined);

        yield* setProviderExtensionSkillEnabled({
          request: {
            cwd: project,
            providerInstanceId: ProviderInstanceId.make("antigravity"),
            path: agyBeta!.path,
            enabled: false,
          },
          settings,
          stateDir,
        });
        const agyAfterDisable = yield* readProviderExtensionsInventory({
          request: { cwd: project, providerInstanceId: ProviderInstanceId.make("antigravity") },
          settings,
          providers: [],
          stateDir,
        });
        assert.equal(
          agyAfterDisable.providers[0]?.skills.find((s) => s.name === "beta")?.enabled,
          false,
        );
        assert.equal(
          agyAfterDisable.providers[0]?.skills.find((s) => s.name === "alpha")?.enabled,
          true,
        );

        const agyProjError = yield* setProviderExtensionSkillEnabled({
          request: {
            cwd: project,
            providerInstanceId: ProviderInstanceId.make("antigravity"),
            path: agyProj!.path,
            enabled: false,
          },
          settings,
          stateDir,
        }).pipe(Effect.flip);
        assert.match(agyProjError.message, /does not support toggling/i);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
    },
  );

  it.effect(
    "manages Antigravity per-profile plugins and MCP servers without touching ~/.gemini/config",
    () => {
      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => Effect.die("unexpected spawn")),
      );

      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "threadlines-agy-mcp-plugins-" });
        const fakeHome = path.join(root, "home");
        const stateDir = path.join(root, "state");
        const project = path.join(root, "project");
        const userGeminiConfig = path.join(fakeHome, ".gemini", "config");
        yield* fs.makeDirectory(userGeminiConfig, { recursive: true });
        yield* fs.makeDirectory(path.join(project, ".git"), { recursive: true });
        yield* fs.writeFileString(
          path.join(userGeminiConfig, "mcp_config.json"),
          JSON.stringify({
            mcpServers: { external: { serverUrl: "https://external.example/mcp" } },
          }),
        );

        const settings = yield* Schema.decodeUnknownEffect(ServerSettings)({
          providers: {
            codex: { enabled: false },
            claudeAgent: { enabled: false },
          },
          providerInstances: {
            antigravity: {
              driver: "antigravity",
              displayName: "Antigravity",
              enabled: true,
              environment: [{ name: "HOME", value: fakeHome }],
              config: { enabled: true },
            },
          },
        });
        const instanceId = ProviderInstanceId.make("antigravity");

        // Save an OAuth MCP server (PostHog) and a Streamable HTTP server into the profile.
        yield* saveProviderExtensionMcpServer({
          request: {
            providerInstanceId: instanceId,
            name: "posthog",
            mode: "oauth",
            url: "https://mcp.posthog.com/mcp",
          },
          settings,
          stateDir,
        });
        yield* saveProviderExtensionMcpServer({
          request: {
            providerInstanceId: instanceId,
            name: "internal",
            mode: "http",
            url: "https://api.example.com/mcp",
            headers: { Authorization: "Bearer secret-123" },
          },
          settings,
          stateDir,
        });

        // Verify ~/.gemini/config/mcp_config.json stayed untouched and isolated.
        const userMcpRaw = yield* fs.readFileString(path.join(userGeminiConfig, "mcp_config.json"));
        assert.isFalse(userMcpRaw.includes("posthog"));
        assert.isTrue(userMcpRaw.includes("external"));

        const inventory = yield* readProviderExtensionsInventory({
          request: { cwd: project, providerInstanceId: instanceId, includePluginCatalog: false },
          settings,
          providers: [],
          stateDir,
        });
        const agy = inventory.providers[0]!;
        assert.equal(agy.capabilities?.plugins, true);
        assert.equal(agy.capabilities?.mcpServers, true);
        assert.equal(agy.capabilities?.mcpServerManage, true);
        assert.equal(agy.capabilities?.mcpProjectOverrides, true);
        assert.equal(agy.capabilities?.mcpToolPolicies, true);
        assert.equal(agy.capabilities?.mcpPreloadBeforeFirstTurn, true);
        assert.equal(agy.capabilities?.pluginSourceInstall, true);
        assert.deepEqual(
          agy.mcpServers.map((s) => [s.name, s.transport, s.status]),
          [
            ["internal", "http", "Configured"],
            ["posthog", "oauth (mcp-remote)", "Needs auth"],
          ],
        );

        // Toggle MCP server per-project via overrideMode and verify machine scope stays enabled.
        const projectDisabled = yield* setProviderExtensionMcpServerEnabled({
          request: {
            cwd: project,
            providerInstanceId: instanceId,
            serverName: "internal",
            enabled: false,
            overrideMode: "project",
          },
          settings,
          stateDir,
        });
        assert.equal(projectDisabled.effectiveEnabled, false);

        const projectInventory = yield* readProviderExtensionsInventory({
          request: { cwd: project, providerInstanceId: instanceId, includePluginCatalog: false },
          settings,
          providers: [],
          stateDir,
        });
        const projectInternal = projectInventory.providers[0]!.mcpServers.find(
          (s) => s.name === "internal",
        )!;
        assert.equal(projectInternal.enabled, false);
        assert.equal(projectInternal.projectOverride, true);
        assert.equal(projectInternal.defaultEnabled, true);

        // Update per-tool policy and verify it is reflected in inventory.
        const toolPolicy = yield* setProviderExtensionMcpToolPolicy({
          request: {
            cwd: project,
            providerInstanceId: instanceId,
            serverName: "internal",
            toolName: "query",
            eager: true,
          },
          settings,
          stateDir,
        });
        assert.equal(toolPolicy.eager, true);
        assert.equal(toolPolicy.enabled, true);

        const afterToolPolicy = yield* readProviderExtensionsInventory({
          request: { cwd: project, providerInstanceId: instanceId, includePluginCatalog: false },
          settings,
          providers: [],
          stateDir,
        });
        assert.deepEqual(
          afterToolPolicy.providers[0]!.mcpServers.find((s) => s.name === "internal")?.eagerTools,
          ["query"],
        );

        // Toggle Turn-1 preload and verify inventory reflects it.
        const preloadRes = yield* setProviderExtensionMcpServerPreload({
          request: {
            cwd: project,
            providerInstanceId: instanceId,
            serverName: "internal",
            loadBeforeFirstTurn: true,
          },
          settings,
          stateDir,
        });
        assert.deepEqual(preloadRes, { serverName: "internal", loadBeforeFirstTurn: true });
        const afterPreload = yield* readProviderExtensionsInventory({
          request: { cwd: project, providerInstanceId: instanceId, includePluginCatalog: false },
          settings,
          providers: [],
          stateDir,
        });
        assert.equal(
          afterPreload.providers[0]!.mcpServers.find((s) => s.name === "internal")
            ?.loadBeforeFirstTurn,
          true,
        );

        // Clear project override and toggle globally.
        const projectCleared = yield* setProviderExtensionMcpServerEnabled({
          request: {
            cwd: project,
            providerInstanceId: instanceId,
            serverName: "internal",
            enabled: true,
            overrideMode: "clearProject",
          },
          settings,
          stateDir,
        });
        assert.equal(projectCleared.effectiveEnabled, true);

        const toggled = yield* setProviderExtensionMcpServerEnabled({
          request: { providerInstanceId: instanceId, serverName: "internal", enabled: false },
          settings,
          stateDir,
        });
        assert.equal(toggled.effectiveEnabled, false);

        const removed = yield* removeProviderExtensionMcpServer({
          request: { providerInstanceId: instanceId, serverName: "posthog" },
          settings,
          stateDir,
        });
        assert.equal(removed.removed, true);

        // Install a plugin manually inside the profile and test read, toggle, uninstall.
        const { antigravityInstancePaths } = yield* Effect.promise(
          () => import("./antigravity/AntigravityProfile.ts"),
        );
        const profileDir = antigravityInstancePaths(stateDir, String(instanceId)).profileDir;
        const pluginDir = path.join(profileDir, "config", "plugins", "my-plug");
        yield* fs.makeDirectory(path.join(pluginDir, "skills", "tip"), { recursive: true });
        yield* fs.writeFileString(
          path.join(pluginDir, "plugin.json"),
          JSON.stringify({ name: "my-plug", displayName: "My Plug", version: "1.0.0" }),
        );
        yield* fs.writeFileString(
          path.join(pluginDir, "skills", "tip", "SKILL.md"),
          "---\nname: tip\ndescription: A helpful tip\n---\nBody\n",
        );

        const detail = yield* readProviderExtensionPlugin({
          request: { providerInstanceId: instanceId, pluginName: "my-plug" },
          settings,
          stateDir,
        });
        assert.equal(detail.plugin.name, "my-plug");
        assert.deepEqual(
          detail.plugin.components.map((c) => `${c.kind}:${c.name}`),
          ["skill:tip"],
        );

        const disabledPlugin = yield* setProviderExtensionPluginEnabled({
          request: { providerInstanceId: instanceId, pluginId: "my-plug", enabled: false },
          settings,
          stateDir,
        });
        assert.equal(disabledPlugin.effectiveEnabled, false);

        const uninstalled = yield* uninstallProviderExtensionPlugin({
          request: { providerInstanceId: instanceId, pluginId: "my-plug" },
          settings,
          stateDir,
        });
        assert.equal(uninstalled.uninstalled, true);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, spawnerLayer)));
    },
  );

  it.effect(
    "reads OpenCode MCP servers and skill policies from opencode.jsonc and OPENCODE_CONFIG_DIR",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "provider-ext-oc-jsonc-" });
        const configDir = path.join(root, "custom-oc-config");
        const project = path.join(root, "repo");
        const stateDir = path.join(root, "state");

        yield* fs.makeDirectory(path.join(project, ".git"), { recursive: true });
        yield* fs.makeDirectory(path.join(configDir, "skills", "user-skill"), { recursive: true });
        yield* fs.makeDirectory(path.join(configDir, "skills", "proj-locked"), { recursive: true });
        yield* fs.makeDirectory(path.join(configDir, "skills", "jsonc-locked"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(configDir, "skills", "user-skill", "SKILL.md"),
          "---\nname: user-skill\ndescription: Toggleable\n---\nBody\n",
        );
        yield* fs.writeFileString(
          path.join(configDir, "skills", "proj-locked", "SKILL.md"),
          "---\nname: proj-locked\ndescription: Locked by project jsonc\n---\nBody\n",
        );
        yield* fs.writeFileString(
          path.join(configDir, "skills", "jsonc-locked", "SKILL.md"),
          "---\nname: jsonc-locked\ndescription: Managed in user jsonc\n---\nBody\n",
        );
        yield* fs.writeFileString(
          path.join(configDir, "opencode.jsonc"),
          `{
            // User JSONC config with trailing commas
            "mcp": {
              "linear": { "type": "remote", "url": "https://mcp.linear.app/mcp", },
            },
            "policies": [
              { "action": "skill.use", "resource": "jsonc-locked", "effect": "deny", },
            ],
          }\n`,
        );
        yield* fs.writeFileString(
          path.join(project, "opencode.jsonc"),
          `{
            // Project JSONC config
            "mcp": {
              "repo-tool": { "type": "local", "command": ["node", "mcp.js"], },
            },
            "policies": [
              { "action": "skill.use", "resource": "proj-locked", "effect": "deny", },
            ],
          }\n`,
        );

        const settings = makeSettings({
          providers: {
            codex: { enabled: false },
            claudeAgent: { enabled: false },
            cursor: { enabled: false },
            opencode: { enabled: false },
          },
          providerInstances: {
            opencode: {
              driver: "opencode",
              displayName: "OpenCode",
              enabled: true,
              config: { enabled: true, serverUrl: "" },
              environment: [{ name: "OPENCODE_CONFIG_DIR", value: configDir, sensitive: false }],
            },
          },
        });

        const inventory = yield* readProviderExtensionsInventory({
          request: { cwd: project, providerInstanceId: ProviderInstanceId.make("opencode") },
          settings,
          providers: [],
          stateDir,
        });
        const oc = inventory.providers[0];
        assert.isDefined(oc);
        assert.deepEqual(
          oc?.mcpServers.map((s) => `${s.name}:${s.origin?.kind}:${s.transport}`),
          ["linear:user:http", "repo-tool:project:stdio"],
        );
        const projLocked = oc?.skills.find((s) => s.name === "proj-locked");
        assert.equal(projLocked?.enabled, false);
        assert.equal(projLocked?.canToggle, undefined);
        assert.match(projLocked?.toggleNotice ?? "", /project's opencode\.jsonc/i);

        const jsoncLocked = oc?.skills.find((s) => s.name === "jsonc-locked");
        assert.equal(jsoncLocked?.enabled, false);
        assert.equal(jsoncLocked?.canToggle, undefined);
        assert.match(jsoncLocked?.toggleNotice ?? "", /Managed by opencode\.jsonc/i);

        const toggleable = oc?.skills.find((s) => s.name === "user-skill");
        assert.equal(toggleable?.enabled, true);
        assert.equal(toggleable?.canToggle, true);

        // Enabling a skill denied in lower-precedence config.json writes an explicit allow to opencode.json.
        yield* fs.writeFileString(
          path.join(configDir, "config.json"),
          JSON.stringify({
            policies: [{ action: "skill.use", resource: "user-skill", effect: "deny" }],
          }),
        );
        const beforeOverride = yield* readProviderExtensionsInventory({
          request: { cwd: project, providerInstanceId: ProviderInstanceId.make("opencode") },
          settings,
          providers: [],
          stateDir,
        });
        assert.equal(
          beforeOverride.providers[0]?.skills.find((s) => s.name === "user-skill")?.enabled,
          false,
        );
        yield* setProviderExtensionSkillEnabled({
          request: {
            cwd: project,
            providerInstanceId: ProviderInstanceId.make("opencode"),
            path: toggleable!.path,
            enabled: true,
          },
          settings,
          stateDir,
        });
        const afterOverride = yield* readProviderExtensionsInventory({
          request: { cwd: project, providerInstanceId: ProviderInstanceId.make("opencode") },
          settings,
          providers: [],
          stateDir,
        });
        assert.equal(
          afterOverride.providers[0]?.skills.find((s) => s.name === "user-skill")?.enabled,
          true,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "lists Antigravity ~/.agents/skills as read-only Shared user on 1.5.16+, version-gates older CLIs, and avoids symlink collisions with .gemini",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "provider-ext-agy-home-" });
        const home = path.join(root, "home");
        const project = path.join(root, "project");
        const stateDir = path.join(root, "state");
        const dotfilesSkill = path.join(root, "dotfiles", "shared-skill");
        yield* fs.makeDirectory(project, { recursive: true });
        yield* fs.makeDirectory(dotfilesSkill, { recursive: true });
        yield* fs.writeFileString(
          path.join(dotfilesSkill, "SKILL.md"),
          "---\nname: shared-skill\ndescription: Shared via symlink\n---\n# Shared\n",
        );

        const homeAgentsDir = path.join(home, ".agents", "skills");
        yield* fs.makeDirectory(homeAgentsDir, { recursive: true });
        yield* Effect.promise(() =>
          NodeFs.symlink(
            dotfilesSkill,
            path.join(homeAgentsDir, "shared-skill"),
            process.platform === "win32" ? "junction" : "dir",
          ),
        );

        const settings = makeSettings({
          providers: {
            codex: { enabled: false },
            claudeAgent: { enabled: false },
            cursor: { enabled: false },
            opencode: { enabled: false },
          },
          providerInstances: {
            antigravity: {
              driver: "antigravity",
              displayName: "Antigravity",
              enabled: true,
              config: { enabled: true },
              environment: [
                { name: "HOME", value: home },
                { name: "USERPROFILE", value: home },
              ],
            },
          },
        });
        const makeSnapshot = (version: string) =>
          ({
            instanceId: ProviderInstanceId.make("antigravity"),
            provider: "antigravity",
            driverKind: "antigravity",
            displayName: "Antigravity",
            enabled: true,
            installed: true,
            version,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-11-28T00:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
          }) as unknown as ServerProvider;

        const inventory19 = yield* readProviderExtensionsInventory({
          request: { cwd: project },
          settings,
          providers: [makeSnapshot("1.5.19")],
          stateDir,
        });
        const agy19 = inventory19.providers.find((p) => String(p.instanceId) === "antigravity");
        const sharedSkill = agy19?.skills.find((s) => s.name === "shared-skill");
        assert.isDefined(sharedSkill);
        assert.equal(sharedSkill?.source, "Shared user (.agents/skills)");
        assert.notEqual(sharedSkill?.canToggle, true);
        assert.notEqual(sharedSkill?.canDelete, true);

        const inventory15 = yield* readProviderExtensionsInventory({
          request: { cwd: project },
          settings,
          providers: [makeSnapshot("1.5.15")],
          stateDir,
        });
        const agy15 = inventory15.providers.find((p) => String(p.instanceId) === "antigravity");
        assert.isUndefined(agy15?.skills.find((s) => s.name === "shared-skill"));

        // When ~/.agents/skills itself is a symlink to ~/.gemini/config/skills, enabled
        // ~/.gemini/config/skills entries keep their toggle capability.
        const linkedHome = path.join(root, "linked-home");
        const geminiSkills = path.join(linkedHome, ".gemini", "config", "skills");
        const geminiOwnSkill = path.join(geminiSkills, "own-skill");
        yield* fs.makeDirectory(geminiOwnSkill, { recursive: true });
        yield* fs.writeFileString(
          path.join(geminiOwnSkill, "SKILL.md"),
          "---\nname: own-skill\ndescription: Own Gemini skill\n---\n# Own\n",
        );
        yield* fs.makeDirectory(path.join(linkedHome, ".agents"), { recursive: true });
        yield* Effect.promise(() =>
          NodeFs.symlink(
            geminiSkills,
            path.join(linkedHome, ".agents", "skills"),
            process.platform === "win32" ? "junction" : "dir",
          ),
        );
        const linkedStateDir = path.join(root, "linked-state");
        const { antigravityInstancePaths } = yield* Effect.promise(
          () => import("./antigravity/AntigravityProfile.ts"),
        );
        const { shareAntigravityUserConfigNow } = yield* Effect.promise(
          () => import("./antigravity/AntigravityUserConfig.ts"),
        );
        const linkedProfileDir = antigravityInstancePaths(linkedStateDir, "antigravity").profileDir;
        yield* Effect.promise(() =>
          shareAntigravityUserConfigNow({
            userHome: linkedHome,
            profileDir: linkedProfileDir,
            platform: process.platform,
          }),
        );
        const linkedSettings = makeSettings({
          providers: {
            codex: { enabled: false },
            claudeAgent: { enabled: false },
            cursor: { enabled: false },
            opencode: { enabled: false },
          },
          providerInstances: {
            antigravity: {
              driver: "antigravity",
              displayName: "Antigravity",
              enabled: true,
              config: { enabled: true },
              environment: [
                { name: "HOME", value: linkedHome },
                { name: "USERPROFILE", value: linkedHome },
              ],
            },
          },
        });
        const linkedInventory = yield* readProviderExtensionsInventory({
          request: { cwd: project },
          settings: linkedSettings,
          providers: [makeSnapshot("1.5.19")],
          stateDir: linkedStateDir,
        });
        const linkedOwn = linkedInventory.providers
          .find((p) => String(p.instanceId) === "antigravity")
          ?.skills.find((s) => s.name === "own-skill");
        assert.isDefined(linkedOwn);
        assert.equal(linkedOwn?.canToggle, true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves the original Antigravity OAuth credential backup when a second attempt supersedes a running attempt",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({
          prefix: "threadlines-ag-oauth-supersede-",
        });
        const stateDir = path.join(root, "state");
        const { antigravityInstancePaths } = yield* Effect.promise(
          () => import("./antigravity/AntigravityProfile.ts"),
        );
        const {
          antigravityProfileMcpConfigPath,
          antigravityProfileMcpRemoteAuthDir,
          mcpRemoteServerUrlHash,
        } = yield* Effect.promise(() => import("./antigravity/AntigravityExtensions.ts"));
        const profileDir = antigravityInstancePaths(stateDir, "antigravity").profileDir;
        const authDir = antigravityProfileMcpRemoteAuthDir(profileDir);
        const url = "https://mcp.supersede-test.example/mcp";
        const urlHash = mcpRemoteServerUrlHash(url);
        const tokenPath = path.join(authDir, `${urlHash}_tokens.json`);
        const lockPath = path.join(authDir, `${urlHash}_lock.json`);
        const attemptMarker = path.join(root, "attempt-count.txt");
        const isWin32 = process.platform === "win32";
        const fakeMcpRemoteScript = path.join(root, isWin32 ? "mcp-remote.cjs" : "mcp-remote");
        const fakeMcpRemote = isWin32 ? path.join(root, "mcp-remote.cmd") : fakeMcpRemoteScript;

        yield* fs.makeDirectory(authDir, { recursive: true });
        yield* fs.makeDirectory(path.dirname(antigravityProfileMcpConfigPath(profileDir)), {
          recursive: true,
        });
        yield* fs.writeFileString(tokenPath, JSON.stringify({ access_token: "original-token" }));
        yield* fs.writeFileString(
          fakeMcpRemoteScript,
          [
            `#!${process.execPath}`,
            'const fs = require("node:fs");',
            `const marker = ${JSON.stringify(attemptMarker)};`,
            `const lockPath = ${JSON.stringify(lockPath)};`,
            'const count = fs.existsSync(marker) ? Number(fs.readFileSync(marker, "utf8")) + 1 : 1;',
            "fs.writeFileSync(marker, String(count));",
            "if (count === 1) {",
            "  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid }));",
            '  process.stderr.write("Please authorize this client by visiting: https://auth.example/run-1\\n");',
            "  setInterval(() => {}, 10_000);",
            "} else {",
            '  process.stderr.write("simulated sign-in failure\\n");',
            "  process.exit(1);",
            "}",
          ].join("\n"),
        );
        if (isWin32) {
          yield* fs.writeFileString(
            fakeMcpRemote,
            `@echo off\r\n"${process.execPath}" "${fakeMcpRemoteScript}" %*\r\n`,
          );
        } else {
          yield* fs.chmod(fakeMcpRemote, 0o755);
        }

        yield* fs.writeFileString(
          antigravityProfileMcpConfigPath(profileDir),
          JSON.stringify({
            mcpServers: {
              posthog: {
                command: fakeMcpRemote,
                args: [url],
                env: { MCP_REMOTE_CONFIG_DIR: authDir },
              },
            },
          }),
        );

        const settings = makeSettings({
          providers: {
            codex: { enabled: false },
            claudeAgent: { enabled: false },
            cursor: { enabled: false },
            opencode: { enabled: false },
          },
          providerInstances: {
            antigravity: {
              driver: "antigravity",
              displayName: "Antigravity",
              enabled: true,
              config: { enabled: true },
            },
          },
        });

        const run1 = yield* startProviderExtensionMcpOAuth({
          request: {
            providerInstanceId: ProviderInstanceId.make("antigravity"),
            serverName: "posthog",
            timeoutSecs: 30,
          },
          settings,
          stateDir,
        });
        assert.equal(run1.authorizationUrl, "https://auth.example/run-1");
        assert.isTrue(yield* fs.exists(lockPath));
        assert.isFalse(yield* fs.exists(tokenPath));

        // Second attempt supersedes run1 while lock.json sits on disk, then fails.
        const run2 = yield* startProviderExtensionMcpOAuth({
          request: {
            providerInstanceId: ProviderInstanceId.make("antigravity"),
            serverName: "posthog",
            timeoutSecs: 30,
          },
          settings,
          stateDir,
        });
        const status2 = yield* settleOperation(run2.operationId);
        assert.equal(status2.status, "failed");

        // Original tokens must be restored and stray lock.json removed.
        assert.isTrue(yield* fs.exists(tokenPath));
        assert.include(yield* fs.readFileString(tokenPath), "original-token");
        assert.isFalse(yield* fs.exists(lockPath));
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make(() => Effect.die("unused")),
            ),
            makeStubPtyLayer({ calls: [] }),
          ),
        ),
      ),
  );

  it.effect(
    "omits client authorizationUrl when mcp-remote opens the browser automatically and returns it when automatic browser launch fails",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "tl-ag-oauth-single-open-" });
        const stateDir = path.join(root, "state");
        const { antigravityInstancePaths } = yield* Effect.promise(
          () => import("./antigravity/AntigravityProfile.ts"),
        );
        const {
          antigravityProfileMcpConfigPath,
          antigravityProfileMcpRemoteAuthDir,
          mcpRemoteServerUrlHash,
        } = yield* Effect.promise(() => import("./antigravity/AntigravityExtensions.ts"));
        const profileDir = antigravityInstancePaths(stateDir, "antigravity").profileDir;
        const authDir = antigravityProfileMcpRemoteAuthDir(profileDir);
        const autoUrl = "https://mcp.auto-open.example/mcp";
        const fallbackUrl = "https://mcp.fallback-open.example/mcp";
        const isWin32 = process.platform === "win32";
        const fakeAutoOpenScript = path.join(
          root,
          "auto",
          isWin32 ? "mcp-remote.cjs" : "mcp-remote",
        );
        const fakeAutoOpen = isWin32
          ? path.join(root, "auto", "mcp-remote.cmd")
          : fakeAutoOpenScript;
        const fakeFallbackOpenScript = path.join(
          root,
          "fallback",
          isWin32 ? "mcp-remote.cjs" : "mcp-remote",
        );
        const fakeFallbackOpen = isWin32
          ? path.join(root, "fallback", "mcp-remote.cmd")
          : fakeFallbackOpenScript;

        yield* fs.makeDirectory(authDir, { recursive: true });
        yield* fs.makeDirectory(path.dirname(fakeAutoOpen), { recursive: true });
        yield* fs.makeDirectory(path.dirname(fakeFallbackOpen), { recursive: true });
        yield* fs.makeDirectory(path.dirname(antigravityProfileMcpConfigPath(profileDir)), {
          recursive: true,
        });
        const autoTokenPath = path.join(
          authDir,
          "mcp-remote-v1",
          `${mcpRemoteServerUrlHash(autoUrl)}_tokens.json`,
        );
        const fallbackTokenPath = path.join(
          authDir,
          "mcp-remote-v1",
          `${mcpRemoteServerUrlHash(fallbackUrl)}_tokens.json`,
        );
        yield* fs.writeFileString(
          fakeAutoOpenScript,
          [
            `#!${process.execPath}`,
            'const fs = require("node:fs");',
            `const tokenPath = ${JSON.stringify(autoTokenPath)};`,
            'process.stderr.write("Please authorize this client by visiting:\\nhttps://auth.example/auto-opened\\n");',
            'setTimeout(() => process.stderr.write("Browser opened automatically.\\n"), 20);',
            "setInterval(() => { if (fs.existsSync(tokenPath)) process.exit(0); }, 20);",
          ].join("\n"),
        );
        if (isWin32) {
          yield* fs.writeFileString(
            fakeAutoOpen,
            `@echo off\r\n"${process.execPath}" "${fakeAutoOpenScript}" %*\r\n`,
          );
        } else {
          yield* fs.chmod(fakeAutoOpen, 0o755);
        }

        yield* fs.writeFileString(
          fakeFallbackOpenScript,
          [
            `#!${process.execPath}`,
            'const fs = require("node:fs");',
            `const tokenPath = ${JSON.stringify(fallbackTokenPath)};`,
            'process.stderr.write("Please authorize this client by visiting:\\nhttps://auth.example/fallback-open\\n");',
            'setTimeout(() => process.stderr.write("Could not open a browser automatically. Please copy and paste the URL above into your browser.\\n"), 20);',
            "setInterval(() => { if (fs.existsSync(tokenPath)) process.exit(0); }, 20);",
          ].join("\n"),
        );
        if (isWin32) {
          yield* fs.writeFileString(
            fakeFallbackOpen,
            `@echo off\r\n"${process.execPath}" "${fakeFallbackOpenScript}" %*\r\n`,
          );
        } else {
          yield* fs.chmod(fakeFallbackOpen, 0o755);
        }

        yield* fs.writeFileString(
          antigravityProfileMcpConfigPath(profileDir),
          JSON.stringify({
            mcpServers: {
              "auto-opened": {
                command: fakeAutoOpen,
                args: [autoUrl],
                env: { MCP_REMOTE_CONFIG_DIR: authDir },
              },
              "fallback-open": {
                command: fakeFallbackOpen,
                args: [fallbackUrl],
                env: { MCP_REMOTE_CONFIG_DIR: authDir },
              },
            },
          }),
        );

        const settings = makeSettings({
          providers: {
            codex: { enabled: false },
            claudeAgent: { enabled: false },
            cursor: { enabled: false },
            opencode: { enabled: false },
          },
          providerInstances: {
            antigravity: {
              driver: "antigravity",
              displayName: "Antigravity",
              enabled: true,
              config: { enabled: true },
            },
          },
        });

        const autoRun = yield* startProviderExtensionMcpOAuth({
          request: {
            providerInstanceId: ProviderInstanceId.make("antigravity"),
            serverName: "auto-opened",
            timeoutSecs: 30,
          },
          settings,
          stateDir,
        });
        assert.isUndefined(autoRun.authorizationUrl);
        const autoStatus = yield* getProviderExtensionOperationStatus({
          operationId: autoRun.operationId,
        });
        assert.equal(autoStatus.status, "running");
        assert.isUndefined(autoStatus.authorizationUrl);

        // Complete the auto-opened flow so the child exits cleanly.
        const autoTokenDir = path.join(authDir, "mcp-remote-v1");
        yield* fs.makeDirectory(autoTokenDir, { recursive: true });
        yield* fs.writeFileString(autoTokenPath, JSON.stringify({ access_token: "auto-token" }));
        const autoDone = yield* settleOperation(autoRun.operationId);
        assert.equal(autoDone.status, "completed");

        const fallbackRun = yield* startProviderExtensionMcpOAuth({
          request: {
            providerInstanceId: ProviderInstanceId.make("antigravity"),
            serverName: "fallback-open",
            timeoutSecs: 30,
          },
          settings,
          stateDir,
        });
        assert.equal(fallbackRun.authorizationUrl, "https://auth.example/fallback-open");
        const fallbackStatus = yield* getProviderExtensionOperationStatus({
          operationId: fallbackRun.operationId,
        });
        assert.equal(fallbackStatus.authorizationUrl, "https://auth.example/fallback-open");

        // Complete the fallback flow so the child exits cleanly.
        yield* fs.writeFileString(
          fallbackTokenPath,
          JSON.stringify({ access_token: "fallback-token" }),
        );
        const fallbackDone = yield* settleOperation(fallbackRun.operationId);
        assert.equal(fallbackDone.status, "completed");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make(() => Effect.die("unused")),
            ),
            makeStubPtyLayer({ calls: [] }),
          ),
        ),
      ),
  );
});
