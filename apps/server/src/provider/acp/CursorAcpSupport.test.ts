import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpClient, HttpClientResponse } from "effect/http";
import { describe, expect, it } from "vite-plus/test";
import type * as EffectAcpSchema from "effect-acp/schema";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type CursorSettings,
  type ServerProvider,
  type ServerProviderModel,
} from "@threadlines/contracts";
import { createModelCapabilities } from "@threadlines/shared/model";

import {
  buildAcpProviderSnapshot,
  acpCatalogIdentity,
  checkAcpProviderStatus,
  enrichAcpSnapshot,
  makeAcpCatalogCache,
  discoverAcpModelCapabilities,
  discoverAcpModels,
  getAcpFallbackModels,
} from "./AcpProvider.ts";
import { buildAcpModelsFromConfigOptions } from "./AcpProviderModels.ts";
import {
  buildCursorAcpSpawnInput,
  buildCursorCapabilitiesFromConfigOptions,
  CURSOR_ACP_DESCRIPTOR,
  CURSOR_MODEL_OPTION_MAPPING,
  type CursorTeamMemory,
  getCursorParameterizedModelPickerUnsupportedMessage,
  invalidateCursorTeamMemory,
  parseCursorAboutLatestVersion,
  parseCursorAboutOutput,
  parseCursorTeamListOutput,
  parseCursorVersionDate,
  probeCursor,
  resolveCursorAcpBaseModelId,
  resolveCursorAcpConfigUpdates,
} from "./CursorAcpSupport.ts";

const runNode = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
): Promise<A> => Effect.runPromise(effect.pipe(Effect.provide(NodeServices.layer)));

/** The Cursor descriptor has no model enrichment; the status check only needs the type. */
const TestHttpClientLive = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({}))),
  ),
);

const resolveMockAgentPath = Effect.fn("resolveMockAgentPath")(function* () {
  const path = yield* Path.Path;
  return yield* path.fromFileUrl(new URL("../../../scripts/acp-mock-agent.ts", import.meta.url));
});
const isWindows = process.platform === "win32";

function batchQuote(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function commandWrapperPath(
  path: { readonly join: (path: string, ...paths: ReadonlyArray<string>) => string },
  dir: string,
): string {
  return path.join(dir, isWindows ? "fake-agent.cmd" : "fake-agent.sh");
}

function commandWrapperEnv(extraEnv?: Record<string, string>): string {
  return Object.entries(extraEnv ?? {})
    .map(([key, value]) =>
      isWindows ? `set "${key}=${value}"` : `export ${key}=${JSON.stringify(value)}`,
    )
    .join("\n");
}

function selectDescriptor(
  id: string,
  label: string,
  options: ReadonlyArray<{ id: string; label: string; isDefault?: boolean }>,
) {
  return {
    id,
    label,
    type: "select" as const,
    options: [...options],
    ...(options.find((option) => option.isDefault)?.id
      ? { currentValue: options.find((option) => option.isDefault)?.id }
      : {}),
  };
}

function booleanDescriptor(id: string, label: string, currentValue?: boolean) {
  return {
    id,
    label,
    type: "boolean" as const,
    ...(typeof currentValue === "boolean" ? { currentValue } : {}),
  };
}

const makeMockAgentWrapper = Effect.fn("makeMockAgentWrapper")(function* (
  extraEnv?: Record<string, string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mockAgentPath = yield* resolveMockAgentPath();
  const dir = yield* fileSystem.makeTempDirectory({
    directory: NodeOS.tmpdir(),
    prefix: "cursor-provider-mock-",
  });
  const wrapperPath = commandWrapperPath(path, dir);
  // @effect-diagnostics-next-line preferSchemaOverJson:off
  const nodeCommand = JSON.stringify(process.execPath);
  // @effect-diagnostics-next-line preferSchemaOverJson:off
  const mockAgentPathJson = JSON.stringify(mockAgentPath);
  const envExports = commandWrapperEnv(extraEnv);
  const script = isWindows
    ? `@echo off
setlocal
${envExports}
${batchQuote(process.execPath)} ${batchQuote(mockAgentPath)} %*
`
    : `#!/bin/sh
${envExports}
exec ${nodeCommand} ${mockAgentPathJson} "$@"
`;
  yield* fileSystem.writeFileString(wrapperPath, script);
  yield* fileSystem.chmod(wrapperPath, 0o755);
  return wrapperPath;
});

const makeMockAgentWithAboutWrapper = Effect.fn("makeMockAgentWithAboutWrapper")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mockAgentPath = yield* resolveMockAgentPath();
  const dir = yield* fileSystem.makeTempDirectory({
    directory: NodeOS.tmpdir(),
    prefix: "cursor-provider-about-mock-",
  });
  const wrapperPath = commandWrapperPath(path, dir);
  // @effect-diagnostics-next-line preferSchemaOverJson:off
  const nodeCommand = JSON.stringify(process.execPath);
  // @effect-diagnostics-next-line preferSchemaOverJson:off
  const mockAgentPathJson = JSON.stringify(mockAgentPath);
  const script = isWindows
    ? `@echo off
if "%~1"=="about" (
  echo CLI Version         2026.04.09-f2b0fcd
  echo User Email          cursor@example.com
  exit /b 0
)
${batchQuote(process.execPath)} ${batchQuote(mockAgentPath)} %*
`
    : `#!/bin/sh
if [ "$1" = "about" ]; then
  printf 'CLI Version         2026.04.09-f2b0fcd\\n'
  printf 'User Email          cursor@example.com\\n'
  exit 0
fi
exec ${nodeCommand} ${mockAgentPathJson} "$@"
`;
  yield* fileSystem.writeFileString(wrapperPath, script);
  yield* fileSystem.chmod(wrapperPath, 0o755);
  return wrapperPath;
});

const waitForFileContent = Effect.fn("waitForFileContent")(function* (
  filePath: string,
  attempts = 40,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const content = yield* fileSystem
      .readFileString(filePath)
      .pipe(Effect.catch(() => Effect.void));
    if (content !== undefined) {
      if (content.trim().length > 0) {
        return content;
      }
    }
    yield* Effect.sleep("50 millis");
  }
  return yield* Effect.die(`Timed out waiting for file content at ${filePath}`);
});

const makeProviderStatusEnvFixture = Effect.fn("makeProviderStatusEnvFixture")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tempDir = yield* fileSystem.makeTempDirectory({
    directory: NodeOS.tmpdir(),
    prefix: "cursor-provider-status-env-",
  });
  return {
    requestLogPath: path.join(tempDir, "requests.ndjson"),
    wrapperPath: yield* makeMockAgentWithAboutWrapper(),
  };
});

const makeExitLogFixture = Effect.fn("makeExitLogFixture")(function* (
  prefix: string,
  environment: Record<string, string> = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tempDir = yield* fileSystem.makeTempDirectory({
    directory: NodeOS.tmpdir(),
    prefix,
  });
  const exitLogPath = path.join(tempDir, "exit.log");
  return {
    exitLogPath,
    wrapperPath: yield* makeMockAgentWrapper({
      T3_ACP_EXIT_LOG_PATH: exitLogPath,
      ...environment,
    }),
  };
});

const parameterizedGpt54ConfigOptions = [
  {
    type: "select",
    currentValue: "gpt-5.4-medium-fast",
    options: [{ name: "GPT-5.4", value: "gpt-5.4-medium-fast" }],
    category: "model",
    id: "model",
    name: "Model",
  },
  {
    type: "select",
    currentValue: "medium",
    options: [
      { name: "None", value: "none" },
      { name: "Low", value: "low" },
      { name: "Medium", value: "medium" },
      { name: "High", value: "high" },
      { name: "Extra High", value: "extra-high" },
    ],
    category: "thought_level",
    id: "reasoning",
    name: "Reasoning",
  },
  {
    type: "select",
    currentValue: "272k",
    options: [
      { name: "272K", value: "272k" },
      { name: "1M", value: "1m" },
    ],
    category: "model_config",
    id: "context",
    name: "Context",
  },
  {
    type: "select",
    currentValue: "false",
    options: [
      { name: "Off", value: "false" },
      { name: "Fast", value: "true" },
    ],
    category: "model_config",
    id: "fast",
    name: "Fast",
  },
] satisfies ReadonlyArray<EffectAcpSchema.SessionConfigOption>;

const parameterizedClaudeConfigOptions = [
  {
    type: "select",
    currentValue: "claude-4.6-opus-high-thinking",
    options: [{ name: "Opus 4.6", value: "claude-4.6-opus-high-thinking" }],
    category: "model",
    id: "model",
    name: "Model",
  },
  {
    type: "select",
    currentValue: "high",
    options: [
      { name: "Low", value: "low" },
      { name: "Medium", value: "medium" },
      { name: "High", value: "high" },
    ],
    category: "thought_level",
    id: "reasoning",
    name: "Reasoning",
  },
  {
    type: "boolean",
    currentValue: true,
    category: "model_config",
    id: "thinking",
    name: "Thinking",
  },
] satisfies ReadonlyArray<EffectAcpSchema.SessionConfigOption>;

const parameterizedClaudeModelOptionConfigOptions = [
  {
    type: "select",
    currentValue: "claude-opus-4-6",
    options: [{ name: "Opus 4.6", value: "claude-opus-4-6" }],
    category: "model",
    id: "model",
    name: "Model",
  },
  {
    type: "select",
    currentValue: "high",
    options: [
      { name: "Low", value: "low" },
      { name: "Medium", value: "medium" },
      { name: "High", value: "high" },
    ],
    category: "thought_level",
    id: "reasoning",
    name: "Reasoning",
  },
  {
    type: "select",
    currentValue: "max",
    options: [
      { name: "Low", value: "low" },
      { name: "Medium", value: "medium" },
      { name: "High", value: "high" },
      { name: "Max", value: "max" },
    ],
    category: "model_option",
    id: "effort",
    name: "Effort",
  },
  {
    type: "select",
    currentValue: "true",
    options: [
      { name: "Off", value: "false" },
      { name: "Fast", value: "true" },
    ],
    category: "model_config",
    id: "fast",
    name: "Fast",
  },
  {
    type: "select",
    currentValue: "true",
    options: [
      { name: "Off", value: "false" },
      { name: ":icon-brain:", value: "true" },
    ],
    category: "model_config",
    id: "thinking",
    name: "Thinking",
  },
] satisfies ReadonlyArray<EffectAcpSchema.SessionConfigOption>;

const sessionNewCursorConfigOptions = [
  {
    type: "select",
    currentValue: "agent",
    options: [
      { name: "Agent", value: "agent", description: "Full agent capabilities with tool access" },
    ],
    category: "mode",
    id: "mode",
    name: "Mode",
    description: "Controls how the agent executes tasks",
  },
  {
    type: "select",
    currentValue: "composer-2",
    options: [
      { name: "Auto", value: "default" },
      { name: "Composer 2", value: "composer-2" },
      { name: "GPT-5.4", value: "gpt-5.4" },
      { name: "Sonnet 4.6", value: "claude-sonnet-4-6" },
      { name: "Opus 4.6", value: "claude-opus-4-6" },
      { name: "Codex 5.3 Spark", value: "gpt-5.3-codex-spark" },
    ],
    category: "model",
    id: "model",
    name: "Model",
    description: "Controls which model is used for responses",
  },
  {
    type: "select",
    currentValue: "true",
    options: [
      { name: "Off", value: "false" },
      { name: "Fast", value: "true" },
    ],
    category: "model_config",
    id: "fast",
    name: "Fast",
    description: "Faster speeds.",
  },
] satisfies ReadonlyArray<EffectAcpSchema.SessionConfigOption>;

const baseCursorSettings: CursorSettings = {
  enabled: true,
  binaryPath: "agent",
  apiEndpoint: "",
  customModels: [],
};

const emptyCapabilities = createModelCapabilities({ optionDescriptors: [] });

describe("buildCursorAcpSpawnInput", () => {
  it("builds the default Cursor ACP command", () => {
    expect(buildCursorAcpSpawnInput(undefined, "/tmp/project")).toEqual({
      command: "cursor-agent",
      args: ["acp"],
      cwd: "/tmp/project",
    });
  });

  it("includes the configured api endpoint when present", () => {
    expect(
      buildCursorAcpSpawnInput(
        { binaryPath: "/usr/local/bin/agent", apiEndpoint: "http://localhost:3000" },
        "/tmp/project",
      ),
    ).toEqual({
      command: "/usr/local/bin/agent",
      args: ["-e", "http://localhost:3000", "acp"],
      cwd: "/tmp/project",
    });
  });
});

describe("getAcpFallbackModels", () => {
  it("does not publish any built-in cursor models before ACP discovery", () => {
    expect(
      getAcpFallbackModels(CURSOR_ACP_DESCRIPTOR, {
        customModels: ["internal/cursor-model"],
      }).map((model) => model.slug),
    ).toEqual(["internal/cursor-model"]);
  });
});

describe("buildAcpProviderSnapshot", () => {
  it("downgrades ready status to warning when ACP model discovery times out", () => {
    expect(
      buildAcpProviderSnapshot({
        descriptor: CURSOR_ACP_DESCRIPTOR,
        checkedAt: "2026-01-01T00:00:00.000Z",
        settings: baseCursorSettings,
        probe: {
          installed: true,
          version: "2026.04.09-f2b0fcd",
          status: "ready",
          auth: { status: "authenticated", type: "Team", label: "Cursor Team Subscription" },
        },
        discoveryWarning: "Cursor ACP model discovery timed out after 15000ms.",
      }),
    ).toMatchObject({
      status: "warning",
      message: "Cursor ACP model discovery timed out after 15000ms.",
      models: [],
    });
  });

  it("preserves provider error state while appending discovery warnings", () => {
    expect(
      buildAcpProviderSnapshot({
        descriptor: CURSOR_ACP_DESCRIPTOR,
        checkedAt: "2026-01-01T00:00:00.000Z",
        settings: {
          ...baseCursorSettings,
          customModels: ["claude-sonnet-4-6"],
        },
        probe: {
          installed: true,
          version: "2026.04.09-f2b0fcd",
          status: "error",
          auth: { status: "unauthenticated" },
          message:
            "Cursor Agent isn't signed in. Use Sign in, or run `cursor-agent login` in a terminal.",
        },
        discoveryWarning: "Cursor ACP model discovery failed. Check server logs for details.",
      }),
    ).toMatchObject({
      status: "error",
      message:
        "Cursor Agent isn't signed in. Use Sign in, or run `cursor-agent login` in a terminal. Cursor ACP model discovery failed. Check server logs for details.",
      models: [
        {
          slug: "claude-sonnet-4-6",
          isCustom: true,
        },
      ],
    });
  });
});

describe("buildCursorCapabilitiesFromConfigOptions", () => {
  it("derives model capabilities from parameterized Cursor ACP config options", () => {
    expect(buildCursorCapabilitiesFromConfigOptions(parameterizedGpt54ConfigOptions)).toEqual(
      createModelCapabilities({
        optionDescriptors: [
          selectDescriptor("reasoning", "Reasoning", [
            { id: "none", label: "None" },
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra High" },
          ]),
          selectDescriptor("contextWindow", "Context", [
            { id: "272k", label: "272K", isDefault: true },
            { id: "1m", label: "1M" },
          ]),
          booleanDescriptor("fastMode", "Fast", false),
        ],
      }),
    );
  });

  it("reads thought_level thinking toggles and reasoning_effort with minimal", () => {
    const configOptions = [
      {
        type: "select",
        currentValue: "true",
        options: [
          { name: "Off", value: "false" },
          { name: "On", value: "true" },
        ],
        category: "thought_level",
        id: "thinking",
        name: "Thinking",
      },
      {
        type: "select",
        currentValue: "high",
        options: [
          { name: "Minimal", value: "minimal" },
          { name: "Low", value: "low" },
          { name: "Medium", value: "medium" },
          { name: "High", value: "high" },
          { name: "Extra High", value: "xhigh" },
        ],
        category: "thought_level",
        id: "reasoning_effort",
        name: "Effort",
      },
    ] satisfies ReadonlyArray<EffectAcpSchema.SessionConfigOption>;

    expect(buildCursorCapabilitiesFromConfigOptions(configOptions)).toEqual(
      createModelCapabilities({
        optionDescriptors: [
          selectDescriptor("reasoning", "Effort", [
            { id: "minimal", label: "Minimal" },
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High", isDefault: true },
            { id: "xhigh", label: "Extra High" },
          ]),
          booleanDescriptor("thinking", "Thinking", true),
        ],
      }),
    );

    expect(
      resolveCursorAcpConfigUpdates(configOptions, [
        { id: "reasoning", value: "minimal" },
        { id: "thinking", value: false },
      ]),
    ).toEqual([
      { configId: "reasoning_effort", value: "minimal" },
      { configId: "thinking", value: "false" },
    ]);
  });

  it("detects boolean thinking toggles from model_config options", () => {
    expect(buildCursorCapabilitiesFromConfigOptions(parameterizedClaudeConfigOptions)).toEqual(
      createModelCapabilities({
        optionDescriptors: [
          selectDescriptor("reasoning", "Reasoning", [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High", isDefault: true },
          ]),
          booleanDescriptor("thinking", "Thinking", true),
        ],
      }),
    );
  });

  it("prefers the newer model_option effort control over legacy thought_level", () => {
    expect(
      buildCursorCapabilitiesFromConfigOptions(parameterizedClaudeModelOptionConfigOptions),
    ).toEqual(
      createModelCapabilities({
        optionDescriptors: [
          selectDescriptor("reasoning", "Effort", [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "max", label: "Max", isDefault: true },
          ]),
          booleanDescriptor("fastMode", "Fast", true),
          booleanDescriptor("thinking", "Thinking", true),
        ],
      }),
    );
  });
});

describe("buildAcpModelsFromConfigOptions (Cursor mapping)", () => {
  it("publishes ACP model choices immediately from session/new config options", () => {
    expect(
      buildAcpModelsFromConfigOptions({
        configOptions: sessionNewCursorConfigOptions,
        mapping: CURSOR_MODEL_OPTION_MAPPING,
        sharedCapabilities: false,
      }),
    ).toEqual([
      {
        slug: "default",
        name: "Auto",
        isCustom: false,
        capabilities: emptyCapabilities,
      },
      {
        slug: "composer-2",
        name: "Composer 2",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [booleanDescriptor("fastMode", "Fast", true)],
        }),
      },
      {
        slug: "gpt-5.4",
        name: "GPT-5.4",
        isCustom: false,
        capabilities: emptyCapabilities,
      },
      {
        slug: "claude-sonnet-4-6",
        name: "Sonnet 4.6",
        isCustom: false,
        capabilities: emptyCapabilities,
      },
      {
        slug: "claude-opus-4-6",
        name: "Opus 4.6",
        isCustom: false,
        capabilities: emptyCapabilities,
      },
      {
        slug: "gpt-5.3-codex-spark",
        name: "Codex 5.3 Spark",
        isCustom: false,
        capabilities: emptyCapabilities,
      },
    ]);
  });
});

describe("checkAcpProviderStatus (Cursor)", () => {
  it("passes the injected environment to ACP model discovery", async () => {
    const { requestLogPath, wrapperPath } = await runNode(makeProviderStatusEnvFixture());

    const provider = await Effect.runPromise(
      checkAcpProviderStatus(
        CURSOR_ACP_DESCRIPTOR,
        {
          enabled: true,
          binaryPath: wrapperPath,
          apiEndpoint: "",
          customModels: [],
        },
        {
          ...process.env,
          T3_ACP_REQUEST_LOG_PATH: requestLogPath,
        },
      ).pipe(Effect.provide([NodeServices.layer, TestHttpClientLive])),
    );

    expect(provider.models.map((model) => model.slug)).toEqual([
      "default",
      "composer-2",
      "gpt-5.4",
      "claude-opus-4-6",
    ]);
    await expect(runNode(waitForFileContent(requestLogPath))).resolves.toContain("initialize");
  });

  it("reuses the catalog on scheduled checks instead of opening another session", async () => {
    // Cursor and fx keep every session on disk, so each catalog read leaves one behind.
    const { requestLogPath, wrapperPath } = await runNode(makeProviderStatusEnvFixture());
    const cache = makeAcpCatalogCache();
    // Stands in for fx's Gateway prices: network metadata folded on at every check.
    const descriptor = {
      ...CURSOR_ACP_DESCRIPTOR,
      enrichDiscoveredModels: (models: ReadonlyArray<ServerProviderModel>) =>
        Effect.succeed(models.map((model) => ({ ...model, name: `${model.name} ($)` }))),
    };
    const check = (reuse: boolean) =>
      Effect.runPromise(
        checkAcpProviderStatus(
          descriptor,
          { enabled: true, binaryPath: wrapperPath, apiEndpoint: "", customModels: [] },
          { ...process.env, T3_ACP_REQUEST_LOG_PATH: requestLogPath },
          process.platform,
          { cache, reuse },
        ).pipe(Effect.provide([NodeServices.layer, TestHttpClientLive])),
      );
    const sessionsOpened = async () =>
      ((await runNode(waitForFileContent(requestLogPath))).match(/"session\/new"/g) ?? []).length;

    await check(false);
    expect(await sessionsOpened()).toBe(1);
    const scheduled = await check(true);
    expect(scheduled.models.map((model) => model.slug)).toEqual([
      "default",
      "composer-2",
      "gpt-5.4",
      "claude-opus-4-6",
    ]);
    // Prices are folded onto the reused catalog once, as on a fresh read.
    expect(scheduled.models.map((model) => model.name)).toEqual([
      "Auto ($)",
      "Composer 2 ($)",
      "GPT-5.4 ($)",
      "Opus 4.6 ($)",
    ]);
    expect(await sessionsOpened()).toBe(1);
    // A check that is asked for reads the catalog again.
    await check(false);
    expect(await sessionsOpened()).toBe(2);
  });
});

describe("discoverAcpModels (Cursor)", () => {
  it("keeps the ACP probe runtime alive long enough to discover models", async () => {
    const wrapperPath = await runNode(makeMockAgentWrapper());

    const models = await Effect.runPromise(
      discoverAcpModels(CURSOR_ACP_DESCRIPTOR, {
        enabled: true,
        binaryPath: wrapperPath,
        apiEndpoint: "",
        customModels: [],
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
    );

    expect(models.map((model) => model.slug)).toEqual([
      "default",
      "composer-2",
      "gpt-5.4",
      "claude-opus-4-6",
    ]);
  });

  it("closes the ACP probe runtime after discovery completes", async () => {
    if (process.platform === "win32") {
      return;
    }

    const { exitLogPath, wrapperPath } = await runNode(
      makeExitLogFixture("cursor-provider-exit-log-"),
    );

    await Effect.runPromise(
      discoverAcpModels(CURSOR_ACP_DESCRIPTOR, {
        enabled: true,
        binaryPath: wrapperPath,
        apiEndpoint: "",
        customModels: [],
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    const exitLog = await runNode(waitForFileContent(exitLogPath));
    expect(exitLog).toContain("SIGTERM");
  });
});

describe("discoverAcpModelCapabilities (Cursor)", () => {
  it("reads every model's options from Cursor's list without switching models", async () => {
    if (process.platform === "win32") {
      return;
    }

    // Cursor saves a model switch as the user's default model, so the mock
    // quits on any option change: a switch would leave the models bare.
    const { exitLogPath, wrapperPath } = await runNode(
      makeExitLogFixture("cursor-capabilities-exit-log-", {
        T3_ACP_EXIT_ON_SET_CONFIG_OPTION: "1",
      }),
    );
    const existingModels: ReadonlyArray<ServerProviderModel> = [
      { slug: "default", name: "Auto", isCustom: false, capabilities: emptyCapabilities },
      { slug: "composer-2", name: "Composer 2", isCustom: false, capabilities: emptyCapabilities },
      { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: emptyCapabilities },
      {
        slug: "claude-opus-4-6",
        name: "Opus 4.6",
        isCustom: false,
        capabilities: emptyCapabilities,
      },
    ];

    const models = await Effect.runPromise(
      discoverAcpModelCapabilities(
        CURSOR_ACP_DESCRIPTOR,
        {
          enabled: true,
          binaryPath: wrapperPath,
          apiEndpoint: "",
          customModels: [],
        },
        existingModels,
      ).pipe(Effect.provide(NodeServices.layer)),
    );

    expect(models.map((model) => model.slug)).toEqual([
      "default",
      "composer-2",
      "gpt-5.4",
      "claude-opus-4-6",
    ]);
    const optionIds = (slug: string) =>
      models
        .find((model) => model.slug === slug)
        ?.capabilities?.optionDescriptors?.map((descriptor) => descriptor.id);
    expect(optionIds("gpt-5.4")).toContain("reasoning");
    expect(optionIds("claude-opus-4-6")).toContain("reasoning");

    expect(optionIds("composer-2")).toEqual(["fastMode"]);
    // One probe session, closed when done, and no switch made it quit.
    const exitLog = await runNode(waitForFileContent(exitLogPath));
    expect(exitLog.match(/SIGTERM/g)?.length ?? 0).toBe(1);
    expect(exitLog).not.toContain("exit:7");
  });

  it("probes a catalog's options once, though a model with none stays bare", async () => {
    if (process.platform === "win32") {
      return;
    }

    const { exitLogPath, wrapperPath } = await runNode(
      makeExitLogFixture("cursor-enrich-once-exit-log-"),
    );
    const settings = { enabled: true, binaryPath: wrapperPath, apiEndpoint: "", customModels: [] };
    const cache = makeAcpCatalogCache();
    const draft = buildAcpProviderSnapshot({
      descriptor: CURSOR_ACP_DESCRIPTOR,
      checkedAt: "2026-10-22T00:00:00.000Z",
      settings,
      probe: {
        installed: true,
        version: "2026.04.09-f2b0fcd",
        status: "ready",
        auth: { status: "authenticated", email: "cursor@example.com" },
      },
      discoveredModels: ["default", "composer-2", "gpt-5.4"].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: emptyCapabilities,
      })),
    });
    const snapshot: ServerProvider = {
      ...draft,
      instanceId: ProviderInstanceId.make("cursor"),
      driver: ProviderDriverKind.make("cursor"),
    };
    cache.remember(acpCatalogIdentity(snapshot), snapshot.models, 0);
    const published: Array<ServerProvider> = [];
    const enrich = () =>
      Effect.runPromise(
        enrichAcpSnapshot({
          descriptor: CURSOR_ACP_DESCRIPTOR,
          settings,
          snapshot,
          maintenanceCapabilities: CURSOR_ACP_DESCRIPTOR.maintenance,
          publishSnapshot: (next) => Effect.sync(() => void published.push(next)),
          stampIdentity: (next) => next,
          httpClient: HttpClient.make((request) =>
            Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({}))),
          ),
          catalog: cache,
        }).pipe(Effect.provide(NodeServices.layer)),
      );

    await enrich();
    // Auto has no options of its own, so the snapshot still has a bare model.
    await enrich();

    const exitLog = await runNode(waitForFileContent(exitLogPath));
    expect(exitLog.match(/SIGTERM/g)?.length ?? 0).toBe(1);
    // The next scheduled check reuses the catalog with the options it found.
    const reused = cache.reusable(acpCatalogIdentity(snapshot), 1);
    expect(
      reused
        ?.find((model) => model.slug === "gpt-5.4")
        ?.capabilities?.optionDescriptors?.map((descriptor) => descriptor.id),
    ).toContain("reasoning");
  });
});

describe("parseCursorAboutOutput", () => {
  it("parses json about output and forwards subscription metadata", () => {
    expect(
      parseCursorAboutOutput({
        code: 0,
        stdout: JSON.stringify({
          cliVersion: "2026.04.09-f2b0fcd",
          subscriptionTier: "Team",
          userEmail: "jmarminge@gmail.com",
        }),
        stderr: "",
      }),
    ).toEqual({
      version: "2026.04.09-f2b0fcd",
      status: "ready",
      auth: {
        status: "authenticated",
        email: "jmarminge@gmail.com",
        type: "Team",
        label: "Cursor Team Subscription",
      },
    });
  });

  it("treats json about output with a logged-out email as unauthenticated", () => {
    expect(
      parseCursorAboutOutput({
        code: 0,
        stdout: JSON.stringify({
          cliVersion: "2026.04.09-f2b0fcd",
          subscriptionTier: "Team",
          userEmail: "Not logged in",
        }),
        stderr: "",
      }),
    ).toEqual({
      version: "2026.04.09-f2b0fcd",
      status: "error",
      auth: {
        status: "unauthenticated",
      },
      message:
        "Cursor Agent isn't signed in. Use Sign in, or run `cursor-agent login` in a terminal.",
    });
  });

  it("treats json about output with a null email as unauthenticated", () => {
    expect(
      parseCursorAboutOutput({
        code: 0,
        stdout: JSON.stringify({
          cliVersion: "2026.04.09-f2b0fcd",
          subscriptionTier: null,
          userEmail: null,
        }),
        stderr: "",
      }),
    ).toEqual({
      version: "2026.04.09-f2b0fcd",
      status: "error",
      auth: {
        status: "unauthenticated",
      },
      message:
        "Cursor Agent isn't signed in. Use Sign in, or run `cursor-agent login` in a terminal.",
    });
  });

  it("normalizes unified X Subscription tiers alongside legacy Cursor tiers", () => {
    for (const [rawTier, expectedLabel] of [
      ["SuperGrok", "Cursor SuperGrok Subscription"],
      ["pro_plus", "Cursor Pro+ Subscription"],
      ["Ultra", "Cursor Ultra Subscription"],
      ["Plus", "Cursor Plus Subscription"],
    ] as const) {
      expect(
        parseCursorAboutOutput({
          code: 0,
          stdout: JSON.stringify({
            cliVersion: "2026.11.30-6facbbb",
            subscriptionTier: rawTier,
            userEmail: "dev@example.com",
          }),
          stderr: "",
        }).auth,
      ).toEqual({
        status: "authenticated",
        email: "dev@example.com",
        type: rawTier,
        label: expectedLabel,
      });
    }
  });
});

describe("parseCursorAboutLatestVersion", () => {
  it("reads the newest release Cursor's own update check reports", () => {
    const about = JSON.stringify({
      cliVersion: "2026.08.25-3e8eec8",
      latestStatus: "update_available",
      latestVersion: "2026.09.18-9a7762b",
      subscriptionTier: "Free",
    });
    expect(parseCursorAboutLatestVersion(about)).toBe("2026.09.18-9a7762b");
    expect(parseCursorAboutLatestVersion("CLI Version  2026.08.25-3e8eec8")).toBeUndefined();
  });
});

describe("Cursor parameterized model picker version gating", () => {
  it("parses Cursor CLI version dates from build versions", () => {
    expect(parseCursorVersionDate("2026.04.08-c4e73a3")).toBe(20260408);
    expect(parseCursorVersionDate("2026.04.09")).toBe(20260409);
    expect(parseCursorVersionDate("not-a-version")).toBeUndefined();
  });

  it("returns no warning when the preview requirements are met", () => {
    expect(
      getCursorParameterizedModelPickerUnsupportedMessage({
        version: "2026.04.08-c4e73a3",
      }),
    ).toBeUndefined();
  });

  it("explains when the Cursor Agent version is too old", () => {
    expect(
      getCursorParameterizedModelPickerUnsupportedMessage({
        version: "2026.04.07-c4e73a3",
      }),
    ).toContain("too old");
  });
});

describe("resolveCursorAcpBaseModelId", () => {
  it("drops bracket traits without rewriting raw ACP model ids", () => {
    expect(resolveCursorAcpBaseModelId("gpt-5.4[reasoning=medium,context=272k]")).toBe("gpt-5.4");
    expect(resolveCursorAcpBaseModelId("gpt-5.4-medium-fast")).toBe("gpt-5.4-medium-fast");
    expect(resolveCursorAcpBaseModelId("claude-4.6-opus-high-thinking")).toBe(
      "claude-4.6-opus-high-thinking",
    );
    expect(resolveCursorAcpBaseModelId("composer-2")).toBe("composer-2");
    expect(resolveCursorAcpBaseModelId("auto")).toBe("auto");
  });
});

describe("resolveCursorAcpConfigUpdates", () => {
  it("maps Cursor model options onto separate ACP config option updates", () => {
    expect(
      resolveCursorAcpConfigUpdates(parameterizedGpt54ConfigOptions, [
        { id: "reasoning", value: "xhigh" },
        { id: "fastMode", value: true },
        { id: "contextWindow", value: "1m" },
      ]),
    ).toEqual([
      { configId: "reasoning", value: "extra-high" },
      { configId: "context", value: "1m" },
      { configId: "fast", value: "true" },
    ]);
  });

  it("maps boolean thinking toggles when the model exposes them separately", () => {
    expect(
      resolveCursorAcpConfigUpdates(parameterizedClaudeConfigOptions, [
        { id: "thinking", value: false },
      ]),
    ).toEqual([{ configId: "thinking", value: false }]);
  });

  it("maps explicit fastMode: false so the adapter can clear a prior fast selection", () => {
    expect(
      resolveCursorAcpConfigUpdates(parameterizedGpt54ConfigOptions, [
        { id: "fastMode", value: false },
      ]),
    ).toEqual([{ configId: "fast", value: "false" }]);
  });

  it("writes Cursor effort changes through the newer model_option config when available", () => {
    expect(
      resolveCursorAcpConfigUpdates(parameterizedClaudeModelOptionConfigOptions, [
        { id: "reasoning", value: "max" },
        { id: "thinking", value: false },
      ]),
    ).toEqual([
      { configId: "effort", value: "max" },
      { configId: "thinking", value: "false" },
    ]);
  });
});

describe("parseCursorTeamListOutput", () => {
  it("parses selectable teams and keeps an active non-selectable team so the user can switch away", () => {
    expect(
      parseCursorTeamListOutput({
        code: 0,
        stdout: JSON.stringify({
          teams: [
            {
              id: 101,
              name: "Expired Org",
              role: "member",
              isActive: true,
              isSelectable: false,
            },
            {
              id: 202,
              name: "Acme Corp",
              role: "owner",
              isActive: false,
              isSelectable: true,
            },
            {
              id: 303,
              name: "Inactive Unpaid",
              role: "member",
              isActive: false,
              isSelectable: false,
            },
          ],
        }),
        stderr: "",
      }),
    ).toEqual({
      kind: "ok",
      workspaces: [
        { id: "101", name: "Expired Org", kind: "team", current: true },
        { id: "202", name: "Acme Corp", kind: "team", current: false },
      ],
    });
  });

  it("returns an empty list when the account has no teams", () => {
    expect(
      parseCursorTeamListOutput({
        code: 0,
        stdout: JSON.stringify({ teams: [] }),
        stderr: "",
      }),
    ).toEqual({ kind: "ok", workspaces: [] });
  });

  it("classifies unknown subcommand errors from older Cursor CLIs as unsupported", () => {
    expect(
      parseCursorTeamListOutput({
        code: 1,
        stdout: "",
        stderr: "error: unknown command 'team'\n",
      }),
    ).toEqual({ kind: "unsupported" });
  });
});

describe("probeCursor teams and acpCatalogIdentity", () => {
  it("changes acpCatalogIdentity when the active workspace changes", () => {
    const authTeamA = {
      status: "authenticated" as const,
      email: "dev@example.com",
      workspaces: [
        { id: "101", name: "Alpha", kind: "team", current: true },
        { id: "202", name: "Beta", kind: "team", current: false },
      ],
    };
    const authTeamB = {
      status: "authenticated" as const,
      email: "dev@example.com",
      workspaces: [
        { id: "101", name: "Alpha", kind: "team", current: false },
        { id: "202", name: "Beta", kind: "team", current: true },
      ],
    };
    expect(acpCatalogIdentity({ version: "2026.12.02-8b70b6c", auth: authTeamA })).not.toBe(
      acpCatalogIdentity({ version: "2026.12.02-8b70b6c", auth: authTeamB }),
    );
  });

  it.skipIf(isWindows)(
    "attaches teams, preserves memory on transient errors, clears on account change, and skips re-probing unsupported versions",
    async () => {
      const fixture = await runNode(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectory({
            directory: NodeOS.tmpdir(),
            prefix: "cursor-team-probe-",
          });
          const statePath = path.join(dir, "state.json");
          const callsPath = path.join(dir, "calls.ndjson");
          const scriptPath = path.join(dir, "fake-cursor.cjs");
          const binPath = path.join(dir, "cursor-agent");
          yield* fs.writeFileString(
            scriptPath,
            [
              '"use strict";',
              'const fs = require("node:fs");',
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              `const statePath = ${JSON.stringify(statePath)};`,
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              `const callsPath = ${JSON.stringify(callsPath)};`,
              'const state = JSON.parse(fs.readFileSync(statePath, "utf8"));',
              "const args = process.argv.slice(2);",
              'fs.appendFileSync(callsPath, JSON.stringify(args) + "\\n");',
              'const cmdIdx = args[0] === "-e" ? 2 : 0;',
              'if (args[cmdIdx] === "about") {',
              '  if (state.aboutMode === "error") {',
              '    process.stderr.write("temporary failure\\n");',
              "    process.exit(1);",
              "  }",
              '  process.stdout.write(JSON.stringify({ cliVersion: state.version, userEmail: state.email, subscriptionTier: "Team" }));',
              "  process.exit(0);",
              "}",
              'if (args[cmdIdx] === "team" && args[cmdIdx + 1] === "list") {',
              "  if (state.teamDelayMs) {",
              "    setTimeout(() => {",
              "      process.stdout.write(JSON.stringify({ teams: state.teams }));",
              "      process.exit(0);",
              "    }, state.teamDelayMs);",
              "    return;",
              "  }",
              '  if (state.teamMode === "ok") {',
              "    process.stdout.write(JSON.stringify({ teams: state.teams }));",
              "    process.exit(0);",
              "  }",
              '  if (state.teamMode === "unsupported") {',
              "    process.stderr.write(\"error: unknown command 'team'\\n\");",
              "    process.exit(1);",
              "  }",
              '  process.stderr.write("network error\\n");',
              "  process.exit(1);",
              "}",
              "process.exit(1);",
            ].join("\n"),
          );
          yield* fs.writeFileString(
            binPath,
            `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
          );
          yield* fs.chmod(binPath, 0o755);
          return { binPath, statePath, callsPath };
        }),
      );

      const writeState = (state: Record<string, unknown>) =>
        runNode(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            yield* fs.writeFileString(fixture.statePath, JSON.stringify(state));
          }),
        );
      const readCalls = () =>
        runNode(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const raw = yield* fs.readFileString(fixture.callsPath);
            return raw
              .trim()
              .split("\n")
              .filter(Boolean)
              .map((line) => JSON.parse(line) as ReadonlyArray<string>);
          }),
        );

      const teamMemory: CursorTeamMemory = {};
      const settings = {
        enabled: true,
        binaryPath: fixture.binPath,
        apiEndpoint: "https://api.example.cursor.sh",
        customModels: [],
      };
      const runProbe = () =>
        Effect.runPromise(
          probeCursor(settings, process.env, teamMemory).pipe(Effect.provide(NodeServices.layer)),
        );

      // 1. Authenticated with two teams (forwards -e endpoint).
      await writeState({
        version: "2026.12.02-8b70b6c",
        email: "alice@example.com",
        teamMode: "ok",
        teams: [
          { id: 10, name: "Alpha", isActive: true, isSelectable: true },
          { id: 20, name: "Beta", isActive: false, isSelectable: true },
        ],
      });
      const first = await runProbe();
      expect(first.auth.workspaces).toEqual([
        { id: "10", name: "Alpha", kind: "team", current: true },
        { id: "20", name: "Beta", kind: "team", current: false },
      ]);
      const callsAfterFirst = await readCalls();
      expect(callsAfterFirst).toContainEqual([
        "-e",
        "https://api.example.cursor.sh",
        "about",
        "--format",
        "json",
      ]);
      expect(callsAfterFirst).toContainEqual([
        "-e",
        "https://api.example.cursor.sh",
        "team",
        "list",
        "--format",
        "json",
      ]);

      // 2. Transient `about` failure followed by confirmed `about` + failed `team list` still retains teams.
      await writeState({
        version: "2026.12.02-8b70b6c",
        email: "alice@example.com",
        aboutMode: "error",
        teamMode: "error",
      });
      await runProbe();
      await writeState({
        version: "2026.12.02-8b70b6c",
        email: "alice@example.com",
        teamMode: "error",
      });
      const transient = await runProbe();
      expect(transient.auth.workspaces).toEqual(first.auth.workspaces);

      // 3. Invalidation while a slow team probe is in flight prevents writing stale teams back.
      const teamCallsBeforeInFlight = (await readCalls()).filter((args) =>
        args.includes("team"),
      ).length;
      await writeState({
        version: "2026.12.02-8b70b6c",
        email: "alice@example.com",
        teamMode: "ok",
        teamDelayMs: 300,
        teams: [
          { id: 10, name: "Alpha", isActive: true, isSelectable: true },
          { id: 20, name: "Beta", isActive: false, isSelectable: true },
        ],
      });
      const inFlight = runProbe();
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const currentTeamCalls = (await readCalls()).filter((args) => args.includes("team")).length;
        if (currentTeamCalls > teamCallsBeforeInFlight) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      invalidateCursorTeamMemory(teamMemory);
      const staleResult = await inFlight;
      expect(staleResult.auth.workspaces).toBeUndefined();
      expect(teamMemory.last).toBeUndefined();

      // 3. Different email does not inherit the previous account's teams.
      await writeState({
        version: "2026.12.02-8b70b6c",
        email: "bob@example.com",
        teamMode: "error",
      });
      const switchedEmail = await runProbe();
      expect(switchedEmail.auth.workspaces).toBeUndefined();

      // 4. Older CLI reports unknown command; subsequent probe on the same version skips team list.
      await writeState({
        version: "2026.08.01-old",
        email: "bob@example.com",
        teamMode: "unsupported",
      });
      await runProbe();
      const teamCallsBefore = (await readCalls()).filter((args) => args.includes("team")).length;
      await runProbe();
      const teamCallsAfter = (await readCalls()).filter((args) => args.includes("team")).length;
      expect(teamCallsAfter).toBe(teamCallsBefore);
    },
  );
});
