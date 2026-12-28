import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, it, assert } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as CodexErrors from "effect-codex-app-server/errors";
import {
  ClaudeSettings,
  CodexSettings,
  DEFAULT_SERVER_SETTINGS,
  OpenCodeSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerSettings,
  type ServerProvider,
  type ServerProviderAccountUsage,
  type ServerProviderSlashCommand,
  type ServerSettings as ContractServerSettings,
} from "@threadlines/contracts";
import * as PlatformError from "effect/PlatformError";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { deepMerge } from "@threadlines/shared/Struct";
import { createModelCapabilities } from "@threadlines/shared/model";
import { applyServerSettingsPatch } from "@threadlines/shared/serverSettings";

import {
  checkCodexProviderStatus,
  parseCodexModelListResponse,
  codexGatewayConfigFromReads,
  withCodexConfigModel,
  type CodexAppServerProviderSnapshot,
  type CodexModelProviderMemory,
  type CodexSecurityNoticeMemory,
  type CodexWorkspaceMemory,
} from "./CodexProvider.ts";
import type { ClaudeReportedModel } from "./ClaudeModelDefaults.ts";
import {
  carryClaudeUsageAcrossChecks,
  checkClaudeProviderStatus,
  type ClaudeReportedModels,
  claudeReportedModelsFromCache,
  type ClaudeReportedModelsStore,
  makePendingClaudeProvider,
  readClaudeNormalAuthEmail,
  seedClaudeProviderUsage,
  stopClaudeCliAfterSignInRenewal,
} from "./ClaudeProvider.ts";
import {
  checkOpenCodeProviderStatus,
  loadOpenCodeCatalog,
  makePendingOpenCodeProvider,
  openCodeAccountUsage,
  openCodeModelMeta,
  withUnknownZenPrice,
  openCodeUsageLimitFromAccountUsage,
} from "./OpenCodeProvider.ts";
import type { OpenCodeClient } from "../opencode/OpenCodeClient.ts";
import { type ServerProviderDraft } from "../providerSnapshot.ts";
import {
  makeClaudeTokenUsageHistoryReader,
  parseClaudeStatsTokenUsage,
} from "./ClaudeTokenUsageHistory.ts";
import { CLAUDE_CODE_OAUTH_TOKEN_ENV, type ClaudeUsageCheck } from "./ClaudeUsage.ts";
import { NoOpProviderEventLoggers, ProviderEventLoggers } from "./ProviderEventLoggers.ts";
import { ProviderInstanceRegistryHydrationLive } from "./ProviderInstanceRegistryHydration.ts";
import {
  haveProvidersChanged,
  mergeProviderSnapshot,
  mergeProviderSnapshots,
  ProviderRegistryLive,
  selectProvidersByKind,
} from "./ProviderRegistry.ts";
import { ServerConfig } from "../../config.ts";
import { ServerSettingsService, type ServerSettingsShape } from "../../serverSettings.ts";
import {
  readProviderStatusCache,
  resolveProviderStatusCachePath,
  writeProviderStatusCache,
} from "../providerStatusCache.ts";
import type { ProviderInstance } from "../ProviderDriver.ts";
import type { OpenCodeServerManagerShape } from "../opencode/OpenCodeServerManager.ts";
import { ProviderInstanceRegistry } from "../Services/ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "../Services/ProviderRegistry.ts";
import { makeManualOnlyProviderMaintenanceCapabilities } from "../providerMaintenance.ts";
import { patchClaudeChatAuthState } from "../Drivers/ClaudeDriver.ts";
const decodeServerSettings = Schema.decodeSync(ServerSettings);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodedDefaultServerSettings = encodeServerSettings(DEFAULT_SERVER_SETTINGS);

const defaultClaudeSettings: ClaudeSettings = Schema.decodeSync(ClaudeSettings)({});
const defaultCodexSettings: CodexSettings = Schema.decodeSync(CodexSettings)({});
const disabledCodexSettings: CodexSettings = Schema.decodeSync(CodexSettings)({
  enabled: false,
});
const decodeOpenCodeSettings = Schema.decodeSync(OpenCodeSettings);

process.env.T3CODE_CURSOR_ENABLED = "1";

// ── Test helpers ────────────────────────────────────────────────────

const encoder = new TextEncoder();

const TestHttpClientLive = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }))),
  ),
);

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

function booleanDescriptor(id: string, label: string) {
  return {
    id,
    label,
    type: "boolean" as const,
  };
}

type TestClaudeCapabilities = {
  readonly email: string | undefined;
  readonly subscriptionType: string | undefined;
  readonly tokenSource: string | undefined;
  readonly models: ReadonlyArray<ClaudeReportedModel>;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
};

function claudeCapabilities(overrides: Partial<TestClaudeCapabilities> = {}) {
  return () =>
    Effect.succeed({
      email: undefined,
      subscriptionType: undefined,
      tokenSource: undefined,
      models: [],
      slashCommands: [],
      ...overrides,
    });
}

const noClaudeCapabilities = () =>
  Effect.sync(() => undefined as TestClaudeCapabilities | undefined);

function mockHandle(result: { stdout: string; stderr: string; code: number }) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.code)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(result.stdout)),
    stderr: Stream.make(encoder.encode(result.stderr)),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function mockSpawnerLayer(
  handler: (args: ReadonlyArray<string>) => {
    stdout: string;
    stderr: string;
    code: number;
  },
) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const cmd = command as unknown as { args: ReadonlyArray<string> };
      return Effect.succeed(mockHandle(handler(cmd.args)));
    }),
  );
}

function recordingMockSpawnerLayer(
  handler: (args: ReadonlyArray<string>) => {
    stdout: string;
    stderr: string;
    code: number;
  },
) {
  const commands: Array<{
    readonly args: ReadonlyArray<string>;
    readonly env: NodeJS.ProcessEnv | undefined;
  }> = [];
  const layer = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const cmd = command as unknown as {
        args: ReadonlyArray<string>;
        options?: {
          readonly env?: NodeJS.ProcessEnv;
        };
      };
      commands.push({ args: cmd.args, env: cmd.options?.env });
      return Effect.succeed(mockHandle(handler(cmd.args)));
    }),
  );
  return { layer, commands };
}

function mockCommandSpawnerLayer(
  handler: (
    command: string,
    args: ReadonlyArray<string>,
  ) => { stdout: string; stderr: string; code: number },
) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const cmd = command as unknown as {
        command: string;
        args: ReadonlyArray<string>;
      };
      return Effect.succeed(mockHandle(handler(cmd.command, cmd.args)));
    }),
  );
}

function failingSpawnerLayer(description: string) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() =>
      Effect.fail(
        PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          description,
        }),
      ),
    ),
  );
}

function hangingScopedSpawnerLayer(killCalls: Ref.Ref<number>) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() =>
      Effect.gen(function* () {
        const handle = ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.never,
          isRunning: Effect.succeed(true),
          kill: () => Ref.update(killCalls, (current) => current + 1),
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.never,
          stderr: Stream.never,
          all: Stream.never,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
        yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
        return handle;
      }),
    ),
  );
}

const codexModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    selectDescriptor("reasoningEffort", "Reasoning", [
      { id: "high", label: "High", isDefault: true },
      { id: "low", label: "Low" },
    ]),
    booleanDescriptor("fastMode", "Fast Mode"),
  ],
}) satisfies NonNullable<ServerProvider["models"][number]["capabilities"]>;

function makeCodexProbeSnapshot(
  input: Partial<CodexAppServerProviderSnapshot> = {},
): CodexAppServerProviderSnapshot {
  return {
    version: "1.0.0",
    account: {
      account: {
        type: "chatgpt",
        email: "test@example.com",
        planType: "pro",
      },
      requiresOpenaiAuth: false,
    },
    models: [
      {
        slug: "gpt-live-codex",
        name: "GPT Live Codex",
        isCustom: false,
        capabilities: codexModelCapabilities,
      },
    ],
    skills: [],
    ...input,
  };
}

function makeMutableServerSettingsService(
  initial: ContractServerSettings = DEFAULT_SERVER_SETTINGS,
) {
  return Effect.gen(function* () {
    const settingsRef = yield* Ref.make(initial);
    const changes = yield* PubSub.unbounded<ContractServerSettings>();

    return {
      start: Effect.void,
      ready: Effect.void,
      getSettings: Ref.get(settingsRef),
      readStored: Ref.get(settingsRef),
      updateSettings: (patch) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(settingsRef);
          const next = applyServerSettingsPatch(current, patch);
          encodeServerSettings(next);
          yield* Ref.set(settingsRef, next);
          yield* PubSub.publish(changes, next);
          return next;
        }),
      updateSettingsWith: (makePatch) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(settingsRef);
          const next = applyServerSettingsPatch(current, yield* makePatch(current));
          encodeServerSettings(next);
          yield* Ref.set(settingsRef, next);
          yield* PubSub.publish(changes, next);
          return next;
        }),
      updateSettingsChecked: () => Effect.die("unused"),
      get streamChanges() {
        return Stream.fromPubSub(changes);
      },
      subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
    } satisfies ServerSettingsShape;
  });
}

it.layer(Layer.mergeAll(NodeServices.layer, ServerSettingsService.layerTest(), TestHttpClientLive))(
  "ProviderRegistry",
  (it) => {
    describe("checkCodexProviderStatus", () => {
      it.effect("uses the app-server account and model list for provider status", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                skills: [
                  {
                    name: "github:gh-fix-ci",
                    path: "/Users/test/.codex/skills/gh-fix-ci/SKILL.md",
                    enabled: true,
                    displayName: "CI Debug",
                    shortDescription: "Debug failing GitHub Actions checks",
                  },
                ],
              }),
            ),
          );
          assert.strictEqual(status.status, "ready");
          assert.strictEqual(status.installed, true);
          assert.strictEqual(status.version, "1.0.0");
          assert.strictEqual(status.auth.status, "authenticated");
          assert.strictEqual(status.auth.type, "chatgpt");
          assert.strictEqual(status.auth.label, "ChatGPT Pro 20x Subscription");
          assert.strictEqual(status.auth.email, "test@example.com");
          assert.deepStrictEqual(status.models, [
            {
              slug: "gpt-live-codex",
              name: "GPT Live Codex",
              isCustom: false,
              capabilities: codexModelCapabilities,
            },
          ]);
          assert.deepStrictEqual(status.skills, [
            {
              name: "github:gh-fix-ci",
              path: "/Users/test/.codex/skills/gh-fix-ci/SKILL.md",
              enabled: true,
              displayName: "CI Debug",
              shortDescription: "Debug failing GitHub Actions checks",
            },
          ]);
        }),
      );

      it.effect("reports the workspaces of the ChatGPT login in use", () =>
        Effect.gen(function* () {
          const workspaceMemory: CodexWorkspaceMemory = {};
          const check = (snapshot: CodexAppServerProviderSnapshot) =>
            checkCodexProviderStatus(
              defaultCodexSettings,
              () => Effect.succeed(snapshot),
              process.env,
              workspaceMemory,
            );
          const status = yield* check(
            makeCodexProbeSnapshot({
              accountSessions: {
                activeSessionId: "session-work",
                sessions: [
                  {
                    sessionId: "session-home",
                    isActive: false,
                    lastUsedAt: 1,
                    selectedWorkspaceAccountId: "acct-home",
                    workspaces: [{ accountId: "acct-home", kind: "personal" }],
                  },
                  {
                    sessionId: "session-work",
                    isActive: true,
                    lastUsedAt: 2,
                    selectedWorkspaceAccountId: "acct-acme",
                    workspaces: [
                      { accountId: "acct-personal", kind: "personal", name: null },
                      { accountId: "acct-acme", kind: "workspace", name: " Acme " },
                    ],
                  },
                ],
              },
            }),
          );
          assert.deepStrictEqual(status.auth.workspaces, [
            { id: "acct-personal", kind: "personal", current: false },
            { id: "acct-acme", name: "Acme", kind: "workspace", current: true },
          ]);

          // A check that couldn't read them keeps the list, with the workspace
          // Codex says is selected now.
          const slow = yield* check(
            makeCodexProbeSnapshot({
              account: {
                ...makeCodexProbeSnapshot().account,
                workspaceRouting: {
                  chatgptAccountId: "acct-personal",
                  backendOrigin: "https://chatgpt.com",
                  accountRoutingOverride: "NO_CONSTRAINT",
                },
              },
            }),
          );
          assert.deepStrictEqual(slow.auth.workspaces, [
            { id: "acct-personal", kind: "personal", current: true },
            { id: "acct-acme", name: "Acme", kind: "workspace", current: false },
          ]);

          // Another account's check doesn't get them.
          const other = yield* check(
            makeCodexProbeSnapshot({
              account: {
                account: { type: "chatgpt", email: "other@example.com", planType: "pro" },
                requiresOpenaiAuth: false,
              },
            }),
          );
          assert.strictEqual(other.auth.workspaces, undefined);
        }),
      );

      it.effect(
        "keeps the saved login selection through a slow check and clears it on downgrade",
        () =>
          Effect.gen(function* () {
            const memory: CodexWorkspaceMemory = {};
            const check = (accountSessions?: CodexAppServerProviderSnapshot["accountSessions"]) =>
              checkCodexProviderStatus(
                defaultCodexSettings,
                () =>
                  Effect.succeed(
                    makeCodexProbeSnapshot({
                      account: {
                        ...makeCodexProbeSnapshot().account,
                        workspaceRouting: {
                          chatgptAccountId: "shared",
                          backendOrigin: "https://chatgpt.com",
                          accountRoutingOverride: "NO_CONSTRAINT",
                        },
                      },
                      ...(accountSessions ? { accountSessions } : {}),
                    }),
                  ),
                process.env,
                memory,
              );
            const sessions = ["one", "two"].map((sessionId) => ({
              sessionId,
              isActive: sessionId === "two",
              lastUsedAt: 1,
              selectedWorkspaceAccountId: "shared",
              workspaces: [{ accountId: "shared" }],
            }));
            const { auth } = yield* check({ sessions, supportsChatgptAccountSwitching: true });
            assert.strictEqual(auth.supportsChatgptAccountSwitching, true);
            assert.deepStrictEqual(
              auth.workspaces?.map((workspace) => workspace.current),
              [false, true],
            );
            const slow = yield* check();
            assert.deepStrictEqual(slow.auth.workspaces, auth.workspaces);
            assert.strictEqual(slow.auth.supportsChatgptAccountSwitching, true);
            const disabled = yield* check({ sessions: [], supportsChatgptAccountSwitching: false });
            assert.strictEqual(disabled.auth.workspaces, undefined);
            assert.strictEqual(disabled.auth.supportsChatgptAccountSwitching, undefined);
            const legacy = yield* check({ sessions });
            assert.strictEqual(legacy.auth.supportsChatgptAccountSwitching, undefined);
            assert.deepStrictEqual(legacy.auth.workspaces, [{ id: "shared", current: true }]);
            const empty = yield* check({ sessions: [] });
            assert.deepStrictEqual(empty.auth.workspaces, legacy.auth.workspaces);
          }),
      );

      it.effect("names the gateway Codex runs on beside the ChatGPT sign-in it still holds", () =>
        Effect.gen(function* () {
          const providers = (defaultProviderId: string) => ({
            canChangeDefault: true,
            defaultProviderId,
            data: [
              {
                id: "acme",
                name: " Acme\nGateway ",
                canEdit: true,
                baseUrl: "https://llm.acme.example/v1",
                settings: {
                  type: "customGateway" as const,
                  auth: { mode: "environmentVariable" as const, envKey: "ACME_API_KEY" },
                },
              },
              {
                id: "openai",
                name: "OpenAI",
                canEdit: false,
                settings: { type: "openai" as const },
              },
            ],
          });
          const onGateway = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.succeed(makeCodexProbeSnapshot({ modelProviders: providers("acme") })),
          );
          assert.deepStrictEqual(onGateway.auth.modelProvider, {
            id: "acme",
            name: "Acme Gateway",
          });
          // The sign-in is still there to sign out of or switch workspaces on.
          assert.strictEqual(onGateway.auth.status, "authenticated");
          assert.strictEqual(onGateway.auth.type, "chatgpt");

          const onOpenAi = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.succeed(makeCodexProbeSnapshot({ modelProviders: providers("openai") })),
          );
          assert.strictEqual(onOpenAi.auth.modelProvider, undefined);

          // No account at all: Codex is ready on the gateway alone.
          const gatewayOnly = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                account: { account: null, requiresOpenaiAuth: false },
                modelProviders: providers("acme"),
              }),
            ),
          );
          assert.strictEqual(gatewayOnly.status, "ready");
          assert.strictEqual(gatewayOnly.auth.status, "unknown");
          assert.deepStrictEqual(gatewayOnly.auth.modelProvider, {
            id: "acme",
            name: "Acme Gateway",
          });
        }),
      );

      it.effect("offers no ChatGPT limit reset on a gateway that counts its own spend", () =>
        Effect.gen(function* () {
          const memory: CodexModelProviderMemory = {};
          const resetsOn = (definition: Record<string, unknown> | undefined) =>
            checkCodexProviderStatus(
              defaultCodexSettings,
              () =>
                Effect.succeed(
                  makeCodexProbeSnapshot({
                    modelProviders: { canChangeDefault: true, defaultProviderId: "acme", data: [] },
                    gateway: {
                      providerId: "acme",
                      configRead: definition !== undefined,
                      definition,
                    },
                    rateLimits: {
                      rateLimits: { limitId: "codex", primary: { usedPercent: 100 } },
                      rateLimitResetCredits: { availableCount: 2 },
                    },
                  }),
                ),
              undefined,
              undefined,
              undefined,
              memory,
            ).pipe(Effect.map((status) => status.accountUsage?.rateLimitResetCredits));

          assert.strictEqual((yield* resetsOn({ name: "Acme" }))?.availableCount, 2);
          assert.strictEqual(
            yield* resetsOn({ name: "Acme", usage_url: "https://llm.acme.example/usage" }),
            undefined,
          );
          // A check that couldn't read the config goes by the last one that did.
          assert.strictEqual(yield* resetsOn(undefined), undefined);
        }),
      );

      it("makes the model Codex's config names the one default on a gateway", () => {
        const catalog = [
          { slug: "gpt-6.1-sol", name: "GPT-6.1-Sol", isCustom: false, isDefault: true },
          { slug: "gpt-6-astra", name: "GPT-6-Astra", isCustom: false, isHidden: true },
        ].map((model) => ({ ...model, capabilities: null }));

        // Not in Codex's list: added, and the only default.
        const added = withCodexConfigModel(catalog, " acme-coder-1 ");
        assert.deepStrictEqual(
          added.map((model) => [model.slug, model.isDefault === true, model.isCustom]),
          [
            ["gpt-6.1-sol", false, false],
            ["gpt-6-astra", false, false],
            ["acme-coder-1", true, false],
          ],
        );

        // Already listed, even hidden: shown, and the only default.
        const listed = withCodexConfigModel(catalog, "gpt-6-astra");
        assert.deepStrictEqual(
          listed.map((model) => [model.slug, model.isDefault === true, model.isHidden === true]),
          [
            ["gpt-6.1-sol", false, false],
            ["gpt-6-astra", true, false],
          ],
        );

        // Added by hand before: Codex's own from here on, so it can be the default.
        const custom = withCodexConfigModel(
          [
            ...catalog,
            { slug: "acme-coder-1", name: "acme-coder-1", isCustom: true, capabilities: null },
          ],
          "acme-coder-1",
        );
        assert.deepStrictEqual(
          custom
            .filter((model) => model.isDefault === true)
            .map((model) => [model.slug, model.isCustom]),
          [["acme-coder-1", false]],
        );

        // No model in the config: Codex's own list stands.
        assert.strictEqual(withCodexConfigModel(catalog, undefined), catalog);
      });

      it("reads the gateway's model and definition out of Codex's config", () => {
        const providers = {
          canChangeDefault: true,
          defaultProviderId: "acme",
          data: [
            {
              id: "acme",
              name: "Acme Gateway",
              canEdit: true,
              settings: {
                type: "customGateway" as const,
                auth: { mode: "externallyConfigured" as const, envKey: null },
              },
            },
            { id: "openai", name: "OpenAI", canEdit: false, settings: { type: "openai" as const } },
          ],
        };
        const definition = {
          name: "Acme Gateway",
          base_url: "https://llm.acme.example/v1",
          env_key: null,
          experimental_bearer_token: "sk-secret-token",
        };
        // As `config/read` answers: the keys Codex's schema names, and the rest as JSON.
        const config = {
          config: {
            model: "acme-coder-1",
            model_provider: "acme",
            model_providers: { acme: definition },
          },
          origins: {},
        };

        assert.deepStrictEqual(codexGatewayConfigFromReads(providers, config), {
          providerId: "acme",
          configRead: true,
          model: "acme-coder-1",
          definition,
        });
        // No answer from `config/read`: the provider is known, the rest is not.
        assert.deepStrictEqual(codexGatewayConfigFromReads(providers, undefined), {
          providerId: "acme",
          configRead: false,
        });
        // On OpenAI, or with no provider list at all, there is no gateway.
        assert.strictEqual(
          codexGatewayConfigFromReads({ ...providers, defaultProviderId: "openai" }, config),
          undefined,
        );
        assert.strictEqual(codexGatewayConfigFromReads(undefined, config), undefined);
      });

      it.effect("remembers the gateway until Codex itself says it is on OpenAI", () =>
        Effect.gen(function* () {
          const modelProviderMemory: CodexModelProviderMemory = {};
          const check = (probe: Parameters<typeof checkCodexProviderStatus>[1]) =>
            checkCodexProviderStatus(
              defaultCodexSettings,
              probe,
              {},
              undefined,
              undefined,
              modelProviderMemory,
            );
          const providers = (defaultProviderId: string) => ({
            canChangeDefault: true,
            defaultProviderId,
            data: [
              {
                id: "acme",
                name: "Acme Gateway",
                canEdit: true,
                settings: {
                  type: "customGateway" as const,
                  auth: { mode: "environmentVariable" as const, envKey: "ACME_API_KEY" },
                },
              },
              {
                id: "openai",
                name: "OpenAI",
                canEdit: false,
                settings: { type: "openai" as const },
              },
            ],
          });
          const defaultModels = (status: Pick<ServerProvider, "models">) =>
            status.models.filter((model) => model.isDefault === true).map((model) => model.slug);
          const onGateway = makeCodexProbeSnapshot({
            modelProviders: providers("acme"),
            gateway: {
              providerId: "acme",
              configRead: true,
              model: "acme-coder-1",
              definition: { base_url: "https://llm.acme.example/v1", env_key: "ACME_API_KEY" },
            },
          });

          const first = yield* check(() => Effect.succeed(onGateway));
          assert.deepStrictEqual(defaultModels(first), ["acme-coder-1"]);
          assert.strictEqual(
            modelProviderMemory.last?.launch?.config,
            [
              'model_provider = "acme"',
              'model_providers = {"acme" = {"base_url" = "https://llm.acme.example/v1", "env_key" = "ACME_API_KEY"}}',
              "",
            ].join("\n"),
          );

          // Codex did not say which providers it has: nothing is known to have changed.
          const noProviderList = yield* check(() => Effect.succeed(makeCodexProbeSnapshot()));
          assert.deepStrictEqual(defaultModels(noProviderList), ["acme-coder-1"]);
          assert.strictEqual(modelProviderMemory.last?.launch?.providerId, "acme");

          // It named the gateway but did not answer with its config: what was
          // known of that gateway stands.
          const noConfig = yield* check(() =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                modelProviders: providers("acme"),
                gateway: { providerId: "acme", configRead: false },
              }),
            ),
          );
          assert.deepStrictEqual(defaultModels(noConfig), ["acme-coder-1"]);
          assert.strictEqual(modelProviderMemory.last?.launch?.providerId, "acme");

          // A check that could not reach Codex at all says nothing either.
          yield* check(() =>
            Effect.fail(
              new CodexErrors.CodexAppServerSpawnError({ command: "codex", cause: "missing" }),
            ),
          );
          assert.strictEqual(modelProviderMemory.last?.launch?.providerId, "acme");

          // Codex's own answer that it is on OpenAI forgets the gateway.
          const onOpenAi = yield* check(() =>
            Effect.succeed(makeCodexProbeSnapshot({ modelProviders: providers("openai") })),
          );
          assert.strictEqual(modelProviderMemory.last, undefined);
          assert.strictEqual(
            onOpenAi.models.some((model) => model.slug === "acme-coder-1"),
            false,
          );

          // A gateway Codex has not named for a while is not assumed to be
          // there still: the user may have removed it behind a Codex that can
          // no longer be asked.
          yield* check(() => Effect.succeed(onGateway));
          yield* TestClock.adjust("16 minutes");
          const lapsed = yield* check(() => Effect.succeed(makeCodexProbeSnapshot()));
          assert.strictEqual(modelProviderMemory.last, undefined);
          assert.strictEqual(
            lapsed.models.some((model) => model.slug === "acme-coder-1"),
            false,
          );
        }),
      );

      it.effect("shows OpenAI's security notice only to the account it is for", () =>
        Effect.gen(function* () {
          const securityNoticeMemory: CodexSecurityNoticeMemory = {};
          const check = (snapshot: CodexAppServerProviderSnapshot) =>
            checkCodexProviderStatus(
              defaultCodexSettings,
              () => Effect.succeed(snapshot),
              process.env,
              undefined,
              securityNoticeMemory,
            );
          const accountIn = (workspaceId: string) => ({
            ...makeCodexProbeSnapshot().account,
            userId: "user-1",
            workspaceRouting: {
              chatgptAccountId: workspaceId,
              backendOrigin: "https://chatgpt.com",
              accountRoutingOverride: "NO_CONSTRAINT",
            },
          });
          const notice = (overrides?: { accountId?: string; url?: string }) => ({
            notice: {
              accountId: overrides?.accountId ?? "acct-work",
              userId: "user-1",
              title: " Turn on\ntwo-step sign-in ",
              description: "Your workspace requires it by Dec 1.",
              action: {
                label: "Set up",
                url: overrides?.url ?? "https://chatgpt.com/settings/security",
              },
            },
          });

          const shown = yield* check(
            makeCodexProbeSnapshot({ account: accountIn("acct-work"), securitySetup: notice() }),
          );
          const expected = {
            title: "Turn on two-step sign-in",
            description: "Your workspace requires it by Dec 1.",
            action: { label: "Set up", url: "https://chatgpt.com/settings/security" },
          };
          assert.deepStrictEqual(shown.auth.securityNotice, expected);

          // A check OpenAI didn't answer keeps it for the same user and workspace.
          const slow = yield* check(makeCodexProbeSnapshot({ account: accountIn("acct-work") }));
          assert.deepStrictEqual(slow.auth.securityNotice, expected);

          // After a workspace switch an unanswered check shows nothing: the
          // notice was the other workspace's.
          const switched = yield* check(
            makeCodexProbeSnapshot({ account: accountIn("acct-home") }),
          );
          assert.strictEqual(switched.auth.securityNotice, undefined);
          const back = yield* check(makeCodexProbeSnapshot({ account: accountIn("acct-work") }));
          assert.strictEqual(back.auth.securityNotice, undefined);

          // A check that could not read the account at all forgets it too: a
          // sign-out may sit behind the failure.
          yield* check(
            makeCodexProbeSnapshot({ account: accountIn("acct-work"), securitySetup: notice() }),
          );
          yield* checkCodexProviderStatus(
            defaultCodexSettings,
            () =>
              Effect.fail(
                new CodexErrors.CodexAppServerSpawnError({ command: "codex", cause: "missing" }),
              ),
            process.env,
            undefined,
            securityNoticeMemory,
          );
          const afterFailedCheck = yield* check(
            makeCodexProbeSnapshot({ account: accountIn("acct-work") }),
          );
          assert.strictEqual(afterFailedCheck.auth.securityNotice, undefined);

          // A notice bound to another account is not this one's to act on.
          const foreign = yield* check(
            makeCodexProbeSnapshot({
              account: accountIn("acct-work"),
              securitySetup: notice({ accountId: "acct-other" }),
            }),
          );
          assert.strictEqual(foreign.auth.securityNotice, undefined);

          // A link that leaves OpenAI's sites is dropped; the words stay.
          for (const url of [
            "https://chatgpt.com.evil.example/settings",
            "http://chatgpt.com/settings",
            "javascript:alert(1)",
            "https://user@chatgpt.com/settings",
          ]) {
            const unsafe = yield* check(
              makeCodexProbeSnapshot({
                account: accountIn("acct-work"),
                securitySetup: notice({ url }),
              }),
            );
            assert.deepStrictEqual(unsafe.auth.securityNotice, {
              title: expected.title,
              description: expected.description,
            });
          }

          // OpenAI's answer that nothing is needed clears it.
          const cleared = yield* check(
            makeCodexProbeSnapshot({
              account: accountIn("acct-work"),
              securitySetup: { notice: null },
            }),
          );
          assert.strictEqual(cleared.auth.securityNotice, undefined);
          const afterCleared = yield* check(
            makeCodexProbeSnapshot({ account: accountIn("acct-work") }),
          );
          assert.strictEqual(afterCleared.auth.securityNotice, undefined);
        }),
      );

      it("maps Codex app-server model metadata into provider models", () => {
        const response: Parameters<typeof parseCodexModelListResponse>[0] = {
          data: [
            {
              defaultReasoningEffort: "medium",
              defaultServiceTier: "priority",
              description: "Latest Codex model for agentic coding.",
              displayName: "gpt-5.5-codex",
              hidden: true,
              id: "model_catalog:gpt-5.5",
              inputModalities: ["text"],
              isDefault: true,
              model: "gpt-5.5",
              serviceTiers: [
                {
                  id: "priority",
                  name: "Priority",
                  description: "Use priority capacity when available.",
                },
              ],
              supportedReasoningEfforts: [
                { reasoningEffort: "low", description: "Faster, lighter reasoning." },
                { reasoningEffort: "medium", description: "Balanced reasoning." },
              ],
              supportsPersonality: true,
              upgrade: "Use GPT-5.5 for best results.",
              upgradeInfo: {
                model: "gpt-5.6",
                modelLink: "https://example.test/models/gpt-5.6",
                upgradeCopy: "Try the newer Codex model.",
                migrationMarkdown: "No prompt changes required.",
                retirementAt: 1_792_004_400,
              },
            },
          ],
        };

        assert.deepStrictEqual(parseCodexModelListResponse(response), [
          {
            slug: "gpt-5.5",
            name: "GPT-5.5-Codex",
            description: "Latest Codex model for agentic coding.",
            isCustom: false,
            isDefault: true,
            isHidden: true,
            upgrade: "Use GPT-5.5 for best results.",
            upgradeInfo: {
              model: "gpt-5.6",
              modelLink: "https://example.test/models/gpt-5.6",
              upgradeCopy: "Try the newer Codex model.",
              migrationMarkdown: "No prompt changes required.",
              retiresAt: "2026-10-14T19:00:00.000Z",
            },
            capabilities: {
              inputModalities: ["text"],
              supportsPersonality: true,
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  options: [
                    {
                      id: "low",
                      label: "Low",
                      description: "Faster, lighter reasoning.",
                    },
                    {
                      id: "medium",
                      label: "Medium",
                      description: "Balanced reasoning.",
                      isDefault: true,
                    },
                  ],
                  currentValue: "medium",
                },
                {
                  id: "serviceTier",
                  label: "Speed",
                  description: "Use priority capacity when available.",
                  type: "select",
                  options: [
                    { id: "default", label: "Standard" },
                    {
                      id: "priority",
                      label: "Priority",
                      description: "Use priority capacity when available.",
                      isDefault: true,
                    },
                  ],
                  currentValue: "priority",
                },
              ],
            },
          },
        ]);
      });

      it.effect("returns unauthenticated when app-server requires OpenAI auth", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                account: {
                  account: null,
                  requiresOpenaiAuth: true,
                },
              }),
            ),
          );

          assert.strictEqual(status.status, "error");
          assert.strictEqual(status.auth.status, "unauthenticated");
          assert.strictEqual(
            status.message,
            "Codex CLI is not authenticated. Run `codex login` and try again.",
          );
        }),
      );

      it.effect(
        "returns ready with unknown auth when app-server does not require OpenAI auth",
        () =>
          Effect.gen(function* () {
            const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
              Effect.succeed(
                makeCodexProbeSnapshot({
                  account: {
                    account: null,
                    requiresOpenaiAuth: false,
                  },
                }),
              ),
            );

            assert.strictEqual(status.status, "ready");
            assert.strictEqual(status.auth.status, "unknown");
          }),
      );

      it.effect("returns an api key label for codex api key auth", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                account: {
                  account: { type: "apiKey" },
                  requiresOpenaiAuth: false,
                },
              }),
            ),
          );

          assert.strictEqual(status.status, "ready");
          assert.strictEqual(status.auth.status, "authenticated");
          assert.strictEqual(status.auth.type, "apiKey");
          assert.strictEqual(status.auth.label, "OpenAI API Key");
        }),
      );

      it.effect("returns an Amazon Bedrock label for codex Bedrock auth", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                account: {
                  account: { type: "amazonBedrock" },
                  requiresOpenaiAuth: false,
                },
              }),
            ),
          );

          assert.strictEqual(status.status, "ready");
          assert.strictEqual(status.auth.status, "authenticated");
          assert.strictEqual(status.auth.type, "amazonBedrock");
          assert.strictEqual(status.auth.label, "Amazon Bedrock");
        }),
      );

      it.effect("normalizes Codex app-server rate limits into account usage", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                rateLimits: {
                  rateLimits: {
                    limitId: "codex",
                    limitName: "Codex",
                    planType: "enterprise",
                    rateLimitReachedType: null,
                    credits: {
                      hasCredits: true,
                      unlimited: false,
                      balance: "$5.00",
                    },
                    individualLimit: {
                      limit: "$100.00",
                      used: "$40.00",
                      remainingPercent: 60,
                      resetsAt: 1_800_086_400,
                    },
                    primary: {
                      usedPercent: 42,
                      resetsAt: 1_800_000_000,
                      windowDurationMins: 300,
                    },
                    secondary: {
                      usedPercent: 10,
                      resetsAt: null,
                      windowDurationMins: 1440,
                    },
                  },
                  rateLimitsByLimitId: null,
                  rateLimitResetCredits: {
                    availableCount: 2,
                    credits: [
                      {
                        id: "reset-1",
                        resetType: "codexRateLimits",
                        status: "available",
                        grantedAt: 1_800_000_000,
                        expiresAt: 1_802_592_000,
                        title: "Full reset",
                        description: "Ready to redeem",
                      },
                    ],
                  },
                },
              }),
            ),
          );

          assert.deepStrictEqual(status.accountUsage, {
            source: "codex-rate-limits",
            checkedAt: status.checkedAt,
            primaryLimitId: "codex",
            rateLimitResetCredits: {
              availableCount: 2,
              accountId: "fdf2c37703955d01",
              credits: [
                {
                  id: "reset-1",
                  resetType: "codexRateLimits",
                  status: "available",
                  grantedAt: 1_800_000_000,
                  expiresAt: 1_802_592_000,
                  title: "Full reset",
                  description: "Ready to redeem",
                },
              ],
            },
            limits: [
              {
                limitId: "codex",
                limitName: "Codex",
                planType: "enterprise",
                credits: {
                  hasCredits: true,
                  unlimited: false,
                  balance: "$5.00",
                },
                individualLimit: {
                  limit: "$100.00",
                  used: "$40.00",
                  remainingPercent: 60,
                  resetsAt: 1_800_086_400,
                },
                primary: {
                  usedPercent: 42,
                  remainingPercent: 58,
                  resetsAt: 1_800_000_000,
                  windowDurationMins: 300,
                },
                secondary: {
                  usedPercent: 10,
                  remainingPercent: 90,
                  windowDurationMins: 1440,
                },
              },
            ],
          });
        }),
      );

      it.effect("preserves zero Codex rate-limit reset credits when app-server reports them", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                rateLimits: {
                  rateLimits: {
                    limitId: "codex",
                    limitName: "Codex",
                    planType: "pro",
                    rateLimitReachedType: null,
                    credits: null,
                    individualLimit: null,
                    primary: {
                      usedPercent: 42,
                      resetsAt: 1_800_000_000,
                      windowDurationMins: 300,
                    },
                    secondary: null,
                  },
                  rateLimitsByLimitId: null,
                  rateLimitResetCredits: {
                    availableCount: 0,
                  },
                },
              }),
            ),
          );

          assert.deepStrictEqual(status.accountUsage?.rateLimitResetCredits, {
            availableCount: 0,
            accountId: "fdf2c37703955d01",
          });
        }),
      );

      it.effect("normalizes Codex app-server token usage history", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                tokenUsage: {
                  dailyUsageBuckets: [
                    { startDate: "2026-06-16", tokens: 1200 },
                    { startDate: "2026-06-17", tokens: 3400 },
                    { startDate: "", tokens: 900 },
                    { startDate: "2026-06-18", tokens: -1 },
                  ],
                  summary: {
                    currentStreakDays: 2,
                    lifetimeTokens: 4600,
                    longestRunningTurnSec: 660,
                    longestStreakDays: 5,
                    peakDailyTokens: 3400,
                  },
                },
              }),
            ),
          );

          assert.deepStrictEqual(status.accountUsage?.tokenUsage, {
            checkedAt: status.checkedAt,
            scope: "account",
            dailyBuckets: [
              { startDate: "2026-06-16", tokens: 1200 },
              { startDate: "2026-06-17", tokens: 3400 },
            ],
            summary: {
              currentStreakDays: 2,
              lifetimeTokens: 4600,
              longestRunningTurnSec: 660,
              longestStreakDays: 5,
              peakDailyTokens: 3400,
            },
          });
        }),
      );

      it.effect("retains a calendar year of sparse Codex token usage", () =>
        Effect.gen(function* () {
          const firstBucketMs = Date.UTC(2025, 5, 28);
          const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                tokenUsage: {
                  dailyUsageBuckets: Array.from({ length: 368 }, (_, index) => ({
                    startDate: new Date(firstBucketMs + index * 86_400_000)
                      .toISOString()
                      .slice(0, 10),
                    tokens: index + 1,
                  })),
                  summary: {},
                },
              }),
            ),
          );

          const buckets = status.accountUsage?.tokenUsage?.dailyBuckets ?? [];
          assert.strictEqual(buckets.length, 366);
          assert.strictEqual(buckets[0]?.startDate, "2025-06-30");
          assert.strictEqual(buckets.at(-1)?.startDate, "2026-06-30");
        }),
      );

      it.effect("does not expose Codex monthly spend controls for non-enterprise plans", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                rateLimits: {
                  rateLimits: {
                    limitId: "codex",
                    limitName: "Codex",
                    planType: "pro",
                    rateLimitReachedType: null,
                    credits: null,
                    individualLimit: {
                      limit: "$100.00",
                      used: "$40.00",
                      remainingPercent: 60,
                      resetsAt: 1_800_086_400,
                    },
                    primary: {
                      usedPercent: 42,
                      resetsAt: 1_800_000_000,
                      windowDurationMins: 300,
                    },
                    secondary: null,
                  },
                  rateLimitsByLimitId: null,
                },
              }),
            ),
          );

          assert.deepStrictEqual(status.accountUsage?.limits[0], {
            limitId: "codex",
            limitName: "Codex",
            planType: "pro",
            primary: {
              usedPercent: 42,
              remainingPercent: 58,
              resetsAt: 1_800_000_000,
              windowDurationMins: 300,
            },
          });
        }),
      );

      it.effect("returns unavailable when codex is missing", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.fail(
              new CodexErrors.CodexAppServerSpawnError({
                command: "codex app-server",
                cause: new Error("spawn codex ENOENT"),
              }),
            ),
          );
          assert.strictEqual(status.status, "error");
          assert.strictEqual(status.installed, false);
          assert.strictEqual(status.auth.status, "unknown");
          assert.strictEqual(
            status.message,
            "Codex CLI (`codex`) is not installed or not on PATH. Install it from https://developers.openai.com/codex/cli and run `codex login`.",
          );
        }),
      );

      it.effect("says the CLI cannot start when the app server and `--version` both die", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.fail(new CodexErrors.CodexAppServerProcessExitedError({ code: 1 })),
          );
          assert.strictEqual(status.installed, true);
          assert.strictEqual(status.runnable, false);
          assert.strictEqual(
            status.message,
            "Codex is installed but cannot start. Missing optional dependency @openai/codex-darwin-arm64. Reinstall Codex: npm install -g @openai/codex@latest",
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer(() => ({
              stdout: "",
              stderr: [
                "file:///opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js:108",
                "  throw new Error(",
                "        ^",
                "",
                "Error: Missing optional dependency @openai/codex-darwin-arm64. Reinstall Codex: npm install -g @openai/codex@latest",
                "    at findCodexExecutable (file:///opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js:108:9)",
                "",
                "Node.js v22.23.4",
              ].join("\n"),
              code: 1,
            })),
          ),
        ),
      );

      it.effect("keeps the app server's own failure when the CLI itself still runs", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.fail(new CodexErrors.CodexAppServerProcessExitedError({ code: 1 })),
          );
          assert.strictEqual(status.installed, true);
          assert.strictEqual(status.runnable, undefined);
          assert.strictEqual(
            status.message,
            "Codex app-server provider probe failed: Codex App Server process exited with code 1.",
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer(() => ({ stdout: "codex-cli 0.167.1\n", stderr: "", code: 0 })),
          ),
        ),
      );

      it.effect("closes the app-server probe scope when provider status times out", () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const binaryDir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-codex-status-timeout-",
          });
          const binaryName = process.platform === "win32" ? "codex.CMD" : "codex";
          const binaryPath = path.join(binaryDir, binaryName);

          yield* fileSystem.writeFileString(
            binaryPath,
            process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n",
          );
          yield* fileSystem.chmod(binaryPath, 0o755);

          const killCalls = yield* Ref.make(0);
          const statusFiber = yield* checkCodexProviderStatus(defaultCodexSettings, undefined, {
            PATH: binaryDir,
            PATHEXT: ".COM;.EXE;.BAT;.CMD",
          }).pipe(Effect.provide(hangingScopedSpawnerLayer(killCalls)), Effect.forkChild);

          yield* Effect.yieldNow;
          yield* TestClock.adjust("61 seconds");
          yield* Effect.yieldNow;

          const status = yield* Fiber.join(statusFiber);
          assert.strictEqual(status.status, "warning");
          assert.strictEqual(status.statusReason, "provider_probe_timeout");
          assert.strictEqual(
            status.message,
            "Codex status check timed out after 60 seconds. Existing sessions may still work; refresh provider status if this keeps happening.",
          );
          assert.strictEqual(yield* Ref.get(killCalls), 1);
        }),
      );
    });

    describe("ProviderRegistryLive", () => {
      it("treats equal provider snapshots as unchanged", () => {
        const providers = [
          {
            instanceId: ProviderInstanceId.make("codex"),
            driver: ProviderDriverKind.make("codex"),
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-03-25T00:00:00.000Z",
            version: "1.0.0",
            models: [],
            slashCommands: [],
            skills: [],
          },
          {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: ProviderDriverKind.make("claudeAgent"),
            status: "warning",
            enabled: true,
            installed: true,
            auth: { status: "unknown" },
            checkedAt: "2026-03-25T00:00:00.000Z",
            version: "1.0.0",
            models: [],
            slashCommands: [],
            skills: [],
          },
        ] as const satisfies ReadonlyArray<ServerProvider>;

        assert.strictEqual(haveProvidersChanged(providers, [...providers]), false);
      });

      it("preserves previously discovered provider models when a refresh returns none", () => {
        const previousProvider = {
          instanceId: ProviderInstanceId.make("cursor"),
          driver: ProviderDriverKind.make("cursor"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-04-14T00:00:00.000Z",
          version: "2026.04.09-f2b0fcd",
          models: [
            {
              slug: "claude-opus-4-6",
              name: "Opus 4.6",
              isCustom: false,
              capabilities: createModelCapabilities({
                optionDescriptors: [
                  selectDescriptor("reasoning", "Reasoning", [
                    { id: "high", label: "High", isDefault: true },
                  ]),
                  booleanDescriptor("fastMode", "Fast Mode"),
                  booleanDescriptor("thinking", "Thinking"),
                ],
              }),
            },
          ],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const refreshedProvider = {
          ...previousProvider,
          checkedAt: "2026-04-14T00:01:00.000Z",
          models: [],
        } satisfies ServerProvider;

        assert.deepStrictEqual(mergeProviderSnapshot(previousProvider, refreshedProvider).models, [
          ...previousProvider.models,
        ]);
      });

      it("keeps the newer provider snapshot when updates arrive out of order", () => {
        const newerProvider = {
          instanceId: ProviderInstanceId.make("cursor"),
          driver: ProviderDriverKind.make("cursor"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-04-14T00:01:00.000Z",
          version: "2026.04.09-f2b0fcd",
          models: [
            {
              slug: "claude-opus-4-6",
              name: "Opus 4.6",
              isCustom: false,
              capabilities: createModelCapabilities({
                optionDescriptors: [
                  selectDescriptor("reasoning", "Reasoning", [
                    { id: "high", label: "High", isDefault: true },
                  ]),
                ],
              }),
            },
          ],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const olderProvider = {
          ...newerProvider,
          checkedAt: "2026-04-14T00:00:00.000Z",
          models: [],
        } satisfies ServerProvider;

        assert.deepStrictEqual(mergeProviderSnapshot(newerProvider, olderProvider), newerProvider);
      });

      it("preserves same-account usage when a refresh returns no usage snapshot", () => {
        const usage: ServerProviderAccountUsage = {
          source: "claude-oauth-usage",
          checkedAt: "2026-06-10T15:00:00.000Z",
          primaryLimitId: "claude",
          limits: [
            {
              limitId: "claude",
              primary: {
                usedPercent: 100,
                remainingPercent: 0,
                windowDurationMins: 300,
              },
              secondary: {
                usedPercent: 9,
                remainingPercent: 91,
                windowDurationMins: 10_080,
              },
            },
          ],
        };
        const previousProvider = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: {
            status: "authenticated",
            email: "same@example.com",
            type: "pro",
          },
          checkedAt: "2026-06-10T15:00:00.000Z",
          version: "2.1.170",
          accountUsage: usage,
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const { accountUsage: _accountUsage, ...refreshedProviderBase } = previousProvider;
        const refreshedProvider = {
          ...refreshedProviderBase,
          checkedAt: "2026-06-10T15:05:00.000Z",
        } satisfies ServerProvider;

        assert.deepStrictEqual(
          mergeProviderSnapshot(previousProvider, refreshedProvider).accountUsage,
          usage,
        );
      });

      it("only restores Codex usage for the same selected workspace of a login", () => {
        const signedIn = (...current: string[]) =>
          ({
            instanceId: ProviderInstanceId.make("codex"),
            driver: ProviderDriverKind.make("codex"),
            status: "ready",
            enabled: true,
            installed: true,
            auth: {
              status: "authenticated",
              type: "chatgpt",
              email: "same@example.com",
              workspaces: ["personal", "team"].map((id) => ({ id, current: current.includes(id) })),
            },
            checkedAt: "2026-06-10T15:01:00.000Z",
            version: "0.147.0",
            models: [],
            slashCommands: [],
            skills: [],
          }) as const satisfies ServerProvider;
        const previous = {
          ...signedIn("personal"),
          checkedAt: "2026-06-10T15:00:00.000Z",
          accountUsage: {
            source: "codex-rate-limits",
            checkedAt: "2026-06-10T15:00:00.000Z",
            primaryLimitId: "codex",
            limits: [
              {
                limitId: "codex",
                secondary: {
                  usedPercent: 9,
                  remainingPercent: 91,
                  windowDurationMins: 10_080,
                  resetsAt: 1_781_168_400,
                },
              },
            ],
          },
        } as const satisfies ServerProvider;

        const { workspaces: _workspaces, ...login } = previous.auth;
        const unlisted = { ...signedIn(), auth: login };
        for (const next of [signedIn("team"), signedIn(), signedIn("personal", "team"), unlisted]) {
          const merged = mergeProviderSnapshot(previous, next);
          assert.strictEqual(merged.accountUsage, undefined);
          assert.strictEqual(merged.auth.capabilities?.usage, undefined);
        }
        const same = mergeProviderSnapshot(previous, signedIn("personal"));
        assert.deepStrictEqual(same.accountUsage, previous.accountUsage);
        assert.strictEqual(same.auth.capabilities?.usage?.status, "verified");

        // Older Codex versions may report no workspace list at all.
        const previousUnlisted = { ...previous, auth: login };
        assert.deepStrictEqual(
          mergeProviderSnapshot(previousUnlisted, unlisted).accountUsage,
          previous.accountUsage,
        );
        assert.strictEqual(
          mergeProviderSnapshot(previousUnlisted, signedIn("team")).accountUsage,
          undefined,
        );
      });

      it.each<{
        readonly name: string;
        /** What the checks after the one that knew the plan report. */
        readonly later: readonly Partial<ServerProvider["auth"]>[];
        readonly plan: boolean | undefined;
      }>([
        {
          name: "keeps a known plan for the same account",
          later: [{ email: "Me@example.com" }],
          plan: false,
        },
        {
          name: "forgets a known plan after a failed check, which names no account",
          later: [{ status: "unknown" }, { email: "me@example.com" }],
          plan: undefined,
        },
        {
          name: "forgets a known plan when the account goes unnamed",
          later: [{}],
          plan: undefined,
        },
        {
          name: "forgets the plan of another account",
          later: [{ email: "you@example.com" }],
          plan: undefined,
        },
        {
          name: "forgets the plan after a sign-out",
          later: [{ status: "unauthenticated" }, { email: "me@example.com" }],
          plan: undefined,
        },
      ])("$name when a check can't tell whether there is one", ({ later, plan }) => {
        const signedIn = (auth: Partial<ServerProvider["auth"]>): ServerProvider => ({
          instanceId: ProviderInstanceId.make("muse"),
          driver: ProviderDriverKind.make("muse"),
          enabled: true,
          installed: true,
          version: "1.4.28",
          status: "ready",
          auth: { status: "authenticated", type: "metaAccount", ...auth },
          checkedAt: "2026-10-15T12:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
        });

        const merged = later
          .map(signedIn)
          .reduce(
            mergeProviderSnapshot,
            signedIn({ email: "me@example.com", subscriptionActive: false }),
          );

        assert.strictEqual(merged.auth.subscriptionActive, plan);
      });

      it("never carries one account's usage to another with no email to compare", () => {
        const usage: ServerProviderAccountUsage = {
          source: "grok-billing",
          checkedAt: "2026-06-10T15:00:00.000Z",
          limits: [
            {
              limitId: "antigravity",
              scoped: [{ scopeLabel: "Gemini", usedPercent: 40, remainingPercent: 60 }],
            },
          ],
        };
        const signedIn = (accountId: string) =>
          ({
            instanceId: ProviderInstanceId.make("antigravity"),
            driver: ProviderDriverKind.make("antigravity"),
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated", type: "oauth-personal", accountId },
            checkedAt: "2026-06-10T15:05:00.000Z",
            version: "1.5.26",
            models: [],
            slashCommands: [],
            skills: [],
          }) as const satisfies ServerProvider;
        const previous = {
          ...signedIn("account-a"),
          checkedAt: "2026-06-10T15:00:00.000Z",
          accountUsage: usage,
        };

        assert.strictEqual(
          mergeProviderSnapshot(previous, signedIn("account-b")).accountUsage,
          undefined,
        );
        assert.deepStrictEqual(
          mergeProviderSnapshot(previous, signedIn("account-a")).accountUsage,
          usage,
        );
      });

      it("merges sparse token history across same-account usage refreshes", () => {
        const providerBase = {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: {
            status: "authenticated",
            email: "same@example.com",
            type: "chatgpt",
          },
          version: "0.147.0",
          models: [],
          slashCommands: [],
          skills: [],
        } as const;
        const previousProvider = {
          ...providerBase,
          checkedAt: "2026-08-11T12:00:00.000Z",
          accountUsage: {
            source: "codex-rate-limits",
            checkedAt: "2026-08-11T12:00:00.000Z",
            limits: [],
            tokenUsage: {
              checkedAt: "2026-08-11T12:00:00.000Z",
              dailyBuckets: [
                { startDate: "2025-08-11", tokens: 10 },
                { startDate: "2025-08-12", tokens: 20 },
                { startDate: "2026-02-08", tokens: 30 },
                { startDate: "2026-08-01", tokens: 40 },
              ],
              summary: { lifetimeTokens: 100 },
            },
          },
        } as const satisfies ServerProvider;
        const nextProvider = {
          ...providerBase,
          checkedAt: "2026-08-12T12:00:00.000Z",
          accountUsage: {
            source: "codex-rate-limits",
            checkedAt: "2026-08-12T12:00:00.000Z",
            limits: [],
            tokenUsage: {
              checkedAt: "2026-08-12T12:00:00.000Z",
              dailyBuckets: [
                { startDate: "2026-08-01", tokens: 45 },
                { startDate: "2026-08-11", tokens: 50 },
              ],
              summary: { lifetimeTokens: 115 },
            },
          },
        } as const satisfies ServerProvider;

        assert.deepStrictEqual(
          mergeProviderSnapshot(previousProvider, nextProvider).accountUsage?.tokenUsage,
          {
            checkedAt: "2026-08-12T12:00:00.000Z",
            dailyBuckets: [
              { startDate: "2025-08-12", tokens: 20 },
              { startDate: "2026-02-08", tokens: 30 },
              { startDate: "2026-08-01", tokens: 45 },
              { startDate: "2026-08-11", tokens: 50 },
            ],
            summary: { lifetimeTokens: 115 },
          },
        );
      });

      it("keeps same-account token history when a refresh only reports limits", () => {
        const usage: ServerProviderAccountUsage = {
          source: "codex-rate-limits",
          checkedAt: "2026-08-11T12:00:00.000Z",
          limits: [],
          tokenUsage: {
            checkedAt: "2026-08-11T12:00:00.000Z",
            dailyBuckets: [{ startDate: "2026-08-10", tokens: 42 }],
            summary: { lifetimeTokens: 42 },
          },
        };
        const previousProvider = {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated", email: "same@example.com", type: "chatgpt" },
          checkedAt: "2026-08-11T12:00:00.000Z",
          version: "0.147.0",
          models: [],
          slashCommands: [],
          skills: [],
          accountUsage: usage,
        } as const satisfies ServerProvider;
        const nextProvider = {
          ...previousProvider,
          checkedAt: "2026-08-12T12:00:00.000Z",
          accountUsage: {
            source: "codex-rate-limits",
            checkedAt: "2026-08-12T12:00:00.000Z",
            limits: [],
          },
        } as const satisfies ServerProvider;

        assert.deepStrictEqual(
          mergeProviderSnapshot(previousProvider, nextProvider).accountUsage?.tokenUsage,
          usage.tokenUsage,
        );
      });

      it("preserves authoritative live chat auth across local-only provider probes", () => {
        const providerBase = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          version: "2.1.211",
          models: [],
          slashCommands: [],
          skills: [],
        } as const;
        const failedLiveProvider = {
          ...providerBase,
          status: "warning",
          auth: {
            status: "unauthenticated",
            type: "max",
            capabilities: {
              chat: {
                status: "unavailable",
                detail: "Claude rejected the chat credential.",
              },
            },
          },
          checkedAt: "2026-07-15T22:00:00.000Z",
          message: "Claude sign-in expired. Sign in again, then retry.",
        } as const satisfies ServerProvider;
        const localProbe = {
          ...providerBase,
          status: "ready",
          auth: {
            status: "authenticated",
            type: "max",
            capabilities: {
              chat: {
                status: "configured",
                detail: "Claude sign-in was found locally.",
              },
            },
          },
          checkedAt: "2026-07-15T22:05:00.000Z",
        } as const satisfies ServerProvider;

        const mergedFailure = mergeProviderSnapshot(failedLiveProvider, localProbe);
        assert.strictEqual(mergedFailure.status, "warning");
        assert.strictEqual(mergedFailure.auth.status, "unauthenticated");
        assert.strictEqual(mergedFailure.auth.capabilities?.chat?.status, "unavailable");
        assert.strictEqual(
          mergedFailure.message,
          "Claude sign-in expired. Sign in again, then retry.",
        );

        const successfulLiveProvider = patchClaudeChatAuthState(mergedFailure, "verified");
        assert.isNotNull(successfulLiveProvider);
        if (!successfulLiveProvider) return;
        const mergedSuccess = mergeProviderSnapshot(mergedFailure, successfulLiveProvider);
        assert.strictEqual(mergedSuccess.status, "ready");
        assert.strictEqual(mergedSuccess.auth.status, "authenticated");
        assert.strictEqual(mergedSuccess.auth.capabilities?.chat?.status, "verified");

        const laterLocalProbe = {
          ...localProbe,
          checkedAt: "2026-07-15T22:10:00.000Z",
        } satisfies ServerProvider;
        const mergedLaterProbe = mergeProviderSnapshot(mergedSuccess, laterLocalProbe);
        assert.strictEqual(mergedLaterProbe.auth.capabilities?.chat?.status, "verified");

        const timedOutAfterLiveChat = {
          ...mergedLaterProbe,
          checkedAt: "2026-07-15T22:15:00.000Z",
          status: "warning",
          statusReason: "provider_probe_timeout",
          message:
            "Claude status check timed out after 30 seconds. Existing sessions may still work; Threadlines will retry in the background.",
        } as const satisfies ServerProvider;
        const repairedByNextAssistantMessage = patchClaudeChatAuthState(
          timedOutAfterLiveChat,
          "verified",
        );
        assert.isNotNull(repairedByNextAssistantMessage);
        assert.strictEqual(repairedByNextAssistantMessage?.status, "ready");
        assert.strictEqual(repairedByNextAssistantMessage?.statusReason, undefined);
        assert.strictEqual(repairedByNextAssistantMessage?.message, undefined);
      });

      it("keeps the usage state a driver reports while restoring its numbers", () => {
        const usage: ServerProviderAccountUsage = {
          source: "claude-oauth-usage",
          checkedAt: "2026-06-10T15:00:00.000Z",
          primaryLimitId: "claude",
          limits: [{ limitId: "claude", primary: { usedPercent: 40, remainingPercent: 60 } }],
        };
        const previousProvider = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: {
            status: "authenticated",
            type: "max",
            capabilities: { usage: { status: "verified", detail: "Usage verified." } },
          },
          checkedAt: "2026-06-10T15:00:00.000Z",
          version: "2.1.289",
          accountUsage: usage,
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const { accountUsage: _accountUsage, ...withoutUsage } = previousProvider;
        const signedOut = { status: "unavailable", reason: "signed_out" } as const;
        const merged = mergeProviderSnapshot(previousProvider, {
          ...withoutUsage,
          auth: { ...withoutUsage.auth, capabilities: { usage: signedOut } },
          checkedAt: "2026-06-10T15:05:00.000Z",
        });

        assert.deepStrictEqual(merged.accountUsage, usage);
        assert.deepStrictEqual(merged.auth.capabilities?.usage, signedOut);
      });

      it("does not preserve usage when the usage auth email changes", () => {
        const usage: ServerProviderAccountUsage = {
          source: "claude-oauth-usage",
          checkedAt: "2026-06-10T15:00:00.000Z",
          primaryLimitId: "claude",
          limits: [
            {
              limitId: "claude",
              primary: {
                usedPercent: 40,
                remainingPercent: 60,
                windowDurationMins: 300,
              },
            },
          ],
        };
        const previousProvider = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: {
            status: "authenticated",
            type: "longLivedOAuthToken",
            usageEmail: "previous@example.com",
          },
          checkedAt: "2026-06-10T15:00:00.000Z",
          version: "2.1.197",
          accountUsage: usage,
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const { accountUsage: _accountUsage, ...refreshedProviderBase } = previousProvider;
        const refreshedProvider = {
          ...refreshedProviderBase,
          auth: {
            ...refreshedProviderBase.auth,
            usageEmail: "next@example.com",
          },
          checkedAt: "2026-06-10T15:05:00.000Z",
        } satisfies ServerProvider;

        assert.strictEqual(
          mergeProviderSnapshot(previousProvider, refreshedProvider).accountUsage,
          undefined,
        );
      });

      it("fills missing capabilities from the previous provider snapshot", () => {
        const previousProvider = {
          instanceId: ProviderInstanceId.make("cursor"),
          driver: ProviderDriverKind.make("cursor"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-04-14T00:00:00.000Z",
          version: "2026.04.09-f2b0fcd",
          models: [
            {
              slug: "claude-opus-4-6",
              name: "Opus 4.6",
              isCustom: false,
              capabilities: createModelCapabilities({
                optionDescriptors: [
                  selectDescriptor("reasoning", "Reasoning", [
                    { id: "high", label: "High", isDefault: true },
                  ]),
                  booleanDescriptor("fastMode", "Fast Mode"),
                  booleanDescriptor("thinking", "Thinking"),
                ],
              }),
            },
          ],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const refreshedProvider = {
          ...previousProvider,
          checkedAt: "2026-04-14T00:01:00.000Z",
          models: [
            {
              slug: "claude-opus-4-6",
              name: "Opus 4.6",
              isCustom: false,
              capabilities: createModelCapabilities({
                optionDescriptors: [],
              }),
            },
          ],
        } satisfies ServerProvider;

        assert.deepStrictEqual(mergeProviderSnapshot(previousProvider, refreshedProvider).models, [
          ...previousProvider.models,
        ]);
      });

      it("drops stale cached Claude models when a refreshed curated list is available", () => {
        const previousProvider = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-05-28T18:00:00.000Z",
          version: "2.1.154",
          models: [
            {
              slug: "default",
              name: "Opus 4.8 - Most capable for complex work",
              isCustom: false,
              capabilities: createModelCapabilities({
                optionDescriptors: [
                  selectDescriptor("effort", "Reasoning", [
                    { id: "high", label: "High", isDefault: true },
                  ]),
                ],
              }),
            },
            {
              slug: "sonnet",
              name: "Sonnet 4.6 - Best for everyday tasks",
              isCustom: false,
              capabilities: createModelCapabilities({
                optionDescriptors: [
                  selectDescriptor("effort", "Reasoning", [
                    { id: "high", label: "High", isDefault: true },
                  ]),
                ],
              }),
            },
          ],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const refreshedProvider = {
          ...previousProvider,
          checkedAt: "2026-05-28T18:01:00.000Z",
          models: [
            {
              slug: "claude-opus-4-8",
              name: "Claude Opus 4.8",
              isCustom: false,
              capabilities: createModelCapabilities({
                optionDescriptors: [
                  selectDescriptor("effort", "Reasoning", [
                    { id: "high", label: "High", isDefault: true },
                  ]),
                ],
              }),
            },
            {
              slug: "claude-sonnet-4-6",
              name: "Claude Sonnet 4.6",
              isCustom: false,
              capabilities: createModelCapabilities({
                optionDescriptors: [
                  selectDescriptor("effort", "Reasoning", [
                    { id: "high", label: "High", isDefault: true },
                  ]),
                ],
              }),
            },
          ],
        } satisfies ServerProvider;

        assert.deepStrictEqual(
          mergeProviderSnapshot(previousProvider, refreshedProvider).models.map(
            (model) => model.slug,
          ),
          ["claude-opus-4-8", "claude-sonnet-4-6"],
        );
      });

      it("preserves live Claude models but drops removed custom models on fallback refreshes", () => {
        const previousProvider = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-07-24T18:00:00.000Z",
          version: "2.1.219",
          modelCatalogSource: "live",
          models: [
            {
              slug: "claude-opus-6",
              name: "Claude Opus 6",
              isCustom: false,
              capabilities: createModelCapabilities({ optionDescriptors: [] }),
            },
            {
              slug: "removed-custom",
              name: "removed-custom",
              isCustom: true,
              capabilities: createModelCapabilities({ optionDescriptors: [] }),
            },
          ],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const refreshedProvider = {
          ...previousProvider,
          status: "warning",
          auth: { status: "unknown" },
          checkedAt: "2026-07-24T18:01:00.000Z",
          modelCatalogSource: "fallback",
          models: [
            {
              slug: "claude-opus-5",
              name: "Claude Opus 5",
              isCustom: false,
              capabilities: createModelCapabilities({ optionDescriptors: [] }),
            },
            {
              slug: "current-custom",
              name: "current-custom",
              isCustom: true,
              capabilities: createModelCapabilities({ optionDescriptors: [] }),
            },
          ],
        } as const satisfies ServerProvider;

        assert.deepStrictEqual(
          mergeProviderSnapshot(previousProvider, refreshedProvider).models.map(
            (model) => model.slug,
          ),
          ["claude-opus-5", "current-custom", "claude-opus-6"],
        );
      });

      it("drops stale cached Codex models when a refreshed app-server list is available", () => {
        const previousProvider = {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-06-16T12:00:00.000Z",
          version: "0.140.0",
          models: [
            {
              slug: "gpt-5.5",
              name: "GPT-5.5",
              isCustom: false,
              capabilities: createModelCapabilities({
                optionDescriptors: [
                  selectDescriptor("reasoningEffort", "Reasoning", [
                    { id: "medium", label: "Medium", isDefault: true },
                  ]),
                ],
              }),
            },
            {
              slug: "gpt-5.2",
              name: "GPT-5.2",
              isCustom: false,
              capabilities: createModelCapabilities({
                optionDescriptors: [
                  selectDescriptor("reasoningEffort", "Reasoning", [
                    { id: "medium", label: "Medium", isDefault: true },
                  ]),
                ],
              }),
            },
          ],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const refreshedProvider = {
          ...previousProvider,
          checkedAt: "2026-06-16T12:01:00.000Z",
          models: [
            {
              slug: "gpt-5.5",
              name: "GPT-5.5",
              description: "Frontier model for complex coding, research, and real-world work.",
              isCustom: false,
              isDefault: true,
              capabilities: createModelCapabilities({
                inputModalities: ["text", "image"],
                supportsPersonality: true,
                optionDescriptors: [
                  selectDescriptor("reasoningEffort", "Reasoning", [
                    { id: "medium", label: "Medium", isDefault: true },
                  ]),
                ],
              }),
            },
            {
              slug: "gpt-5.4",
              name: "GPT-5.4",
              isCustom: false,
              capabilities: createModelCapabilities({
                inputModalities: ["text", "image"],
                optionDescriptors: [
                  selectDescriptor("reasoningEffort", "Reasoning", [
                    { id: "medium", label: "Medium", isDefault: true },
                  ]),
                ],
              }),
            },
          ],
        } satisfies ServerProvider;

        assert.deepStrictEqual(
          mergeProviderSnapshot(previousProvider, refreshedProvider).models.map(
            (model) => model.slug,
          ),
          ["gpt-5.5", "gpt-5.4"],
        );
      });

      it("drops models an ACP provider retired from its live list", () => {
        const previousProvider = {
          instanceId: ProviderInstanceId.make("fx"),
          driver: ProviderDriverKind.make("fx"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-09-06T12:00:00.000Z",
          version: "0.0.7",
          modelCatalogSource: "live",
          models: [
            { slug: "moonshotai/kimi-k3", name: "kimi-k3", isCustom: false, capabilities: null },
            {
              slug: "minimax/minimax-m2.7-free",
              name: "minimax-m2.7-free",
              isCustom: false,
              capabilities: null,
            },
            {
              slug: "my/custom-model",
              name: "my/custom-model",
              isCustom: true,
              capabilities: null,
            },
          ],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const refreshedProvider = {
          ...previousProvider,
          checkedAt: "2026-09-23T04:05:00.000Z",
          version: "0.0.10",
          models: [
            { slug: "moonshotai/kimi-k3", name: "kimi-k3", isCustom: false, capabilities: null },
            {
              slug: "my/custom-model",
              name: "my/custom-model",
              isCustom: true,
              capabilities: null,
            },
          ],
        } satisfies ServerProvider;

        assert.deepStrictEqual(
          mergeProviderSnapshot(previousProvider, refreshedProvider).models.map(
            (model) => model.slug,
          ),
          ["moonshotai/kimi-k3", "my/custom-model"],
        );
      });

      it.effect("does not run provider probes during layer construction", () =>
        Effect.gen(function* () {
          const codexDriver = ProviderDriverKind.make("codex");
          const codexInstanceId = ProviderInstanceId.make("codex");
          const initialProvider = {
            instanceId: codexInstanceId,
            driver: codexDriver,
            status: "warning",
            enabled: true,
            installed: false,
            auth: { status: "unknown" },
            checkedAt: "2026-06-10T00:00:00.000Z",
            version: null,
            message: "Checking Codex provider status.",
            models: [],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          const refreshCalls = yield* Ref.make(0);
          const instance = {
            instanceId: codexInstanceId,
            driverKind: codexDriver,
            continuationIdentity: {
              driverKind: codexDriver,
              continuationKey: "codex:instance:codex",
            },
            displayName: undefined,
            enabled: true,
            snapshot: {
              maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
                provider: codexDriver,
                packageName: null,
              }),
              getSnapshot: Effect.succeed(initialProvider),
              refresh: Ref.update(refreshCalls, (count) => count + 1).pipe(
                Effect.andThen(Effect.never),
              ),
              streamChanges: Stream.empty,
              patchSnapshot: () => Effect.void,
            },
            adapter: {} as ProviderInstance["adapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          } satisfies ProviderInstance;
          const instanceRegistryLayer = Layer.succeed(ProviderInstanceRegistry, {
            getInstance: (instanceId) =>
              Effect.succeed(instanceId === codexInstanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
              PubSub.subscribe(pubsub),
            ),
          });
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            ProviderRegistryLive.pipe(
              Layer.provideMerge(instanceRegistryLayer),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-background-refresh-",
                }),
              ),
              Layer.provideMerge(NodeServices.layer),
            ),
          ).pipe(Scope.provide(scope));
          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry;
            assert.deepStrictEqual(yield* registry.getProviders, [initialProvider]);
            assert.strictEqual(yield* Ref.get(refreshCalls), 0);
          }).pipe(Effect.provide(runtimeServices));
        }),
      );

      it.effect("consumes provider rate-limit reset credits and refreshes the instance", () =>
        Effect.gen(function* () {
          const codexDriver = ProviderDriverKind.make("codex");
          const codexInstanceId = ProviderInstanceId.make("codex");
          const beforeProvider = {
            instanceId: codexInstanceId,
            driver: codexDriver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-06-17T10:00:00.000Z",
            version: "0.141.0-alpha.5",
            models: [],
            slashCommands: [],
            skills: [],
            accountUsage: {
              source: "codex-rate-limits",
              checkedAt: "2026-06-17T10:00:00.000Z",
              rateLimitResetCredits: { availableCount: 1 },
              limits: [],
            },
          } as const satisfies ServerProvider;
          const afterProvider = {
            ...beforeProvider,
            checkedAt: "2026-06-17T10:01:00.000Z",
            accountUsage: {
              ...beforeProvider.accountUsage,
              checkedAt: "2026-06-17T10:01:00.000Z",
              rateLimitResetCredits: { availableCount: 0 },
            },
          } as const satisfies ServerProvider;
          const consumedCreditsRef = yield* Ref.make<
            ReadonlyArray<{ readonly idempotencyKey: string; readonly creditId?: string }>
          >([]);
          const refreshCallsRef = yield* Ref.make(0);
          const instance = {
            instanceId: codexInstanceId,
            driverKind: codexDriver,
            continuationIdentity: {
              driverKind: codexDriver,
              continuationKey: "codex:instance:codex",
            },
            displayName: undefined,
            enabled: true,
            snapshot: {
              maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
                provider: codexDriver,
                packageName: null,
              }),
              getSnapshot: Effect.succeed(beforeProvider),
              refresh: Ref.update(refreshCallsRef, (count) => count + 1).pipe(
                Effect.as(afterProvider),
              ),
              streamChanges: Stream.empty,
              patchSnapshot: () => Effect.void,
            },
            adapter: {} as ProviderInstance["adapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
            accountUsage: {
              consumeRateLimitResetCredit: ({ idempotencyKey, creditId }) =>
                Ref.update(consumedCreditsRef, (credits) => [
                  ...credits,
                  { idempotencyKey, ...(creditId ? { creditId } : {}) },
                ]).pipe(Effect.as({ outcome: "reset" as const })),
            },
          } satisfies ProviderInstance;
          const instanceRegistryLayer = Layer.succeed(ProviderInstanceRegistry, {
            getInstance: (instanceId) =>
              Effect.succeed(instanceId === codexInstanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
              PubSub.subscribe(pubsub),
            ),
          });
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            ProviderRegistryLive.pipe(
              Layer.provideMerge(instanceRegistryLayer),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-reset-credit-",
                }),
              ),
              Layer.provideMerge(NodeServices.layer),
            ),
          ).pipe(Scope.provide(scope));

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry;
            const result = yield* registry.consumeRateLimitResetCredit({
              instanceId: codexInstanceId,
              idempotencyKey: "reset-attempt-1",
              creditId: "reset-1",
            });

            assert.strictEqual(result.outcome, "reset");
            assert.deepStrictEqual(result.providers, [afterProvider]);
            assert.deepStrictEqual(yield* Ref.get(consumedCreditsRef), [
              { idempotencyKey: "reset-attempt-1", creditId: "reset-1" },
            ]);
            assert.strictEqual(yield* Ref.get(refreshCallsRef), 1);
          }).pipe(Effect.provide(runtimeServices));
        }),
      );

      it.effect("drops stale cached Codex models during boot hydration", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-provider-registry-codex-cache-prune-",
          });
          const cacheDir = path.join(baseDir, "caches");
          yield* fs.makeDirectory(cacheDir, { recursive: true });

          const codexDriver = ProviderDriverKind.make("codex");
          const codexInstanceId = ProviderInstanceId.make("codex");
          const liveProvider = {
            instanceId: codexInstanceId,
            driver: codexDriver,
            status: "warning",
            enabled: true,
            installed: false,
            auth: { status: "unknown" },
            checkedAt: "2026-06-16T12:01:00.000Z",
            version: null,
            message: "Checking Codex provider status.",
            models: [
              {
                slug: "gpt-5.5",
                name: "GPT-5.5",
                isCustom: false,
                capabilities: createModelCapabilities({
                  optionDescriptors: [
                    selectDescriptor("reasoningEffort", "Reasoning", [
                      { id: "medium", label: "Medium", isDefault: true },
                    ]),
                  ],
                }),
              },
            ],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          const cachedProvider = {
            ...liveProvider,
            status: "ready",
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-06-16T12:00:00.000Z",
            version: "0.140.0",
            message: "Cached ready status.",
            models: [
              ...liveProvider.models,
              {
                slug: "gpt-5.2",
                name: "GPT-5.2",
                isCustom: false,
                capabilities: createModelCapabilities({
                  optionDescriptors: [
                    selectDescriptor("reasoningEffort", "Reasoning", [
                      { id: "medium", label: "Medium", isDefault: true },
                    ]),
                  ],
                }),
              },
            ],
          } as const satisfies ServerProvider;
          const cachePath = yield* resolveProviderStatusCachePath({
            cacheDir,
            instanceId: codexInstanceId,
          });
          yield* writeProviderStatusCache({ filePath: cachePath, provider: cachedProvider });

          const instance = {
            instanceId: codexInstanceId,
            driverKind: codexDriver,
            continuationIdentity: {
              driverKind: codexDriver,
              continuationKey: "codex:instance:codex",
            },
            displayName: undefined,
            enabled: true,
            snapshot: {
              maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
                provider: codexDriver,
                packageName: null,
              }),
              getSnapshot: Effect.succeed(liveProvider),
              refresh: Effect.never,
              streamChanges: Stream.empty,
              patchSnapshot: () => Effect.void,
            },
            adapter: {} as ProviderInstance["adapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          } satisfies ProviderInstance;
          const instanceRegistryLayer = Layer.succeed(ProviderInstanceRegistry, {
            getInstance: (instanceId) =>
              Effect.succeed(instanceId === codexInstanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
              PubSub.subscribe(pubsub),
            ),
          });
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            ProviderRegistryLive.pipe(
              Layer.provideMerge(instanceRegistryLayer),
              Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
              Layer.provideMerge(NodeServices.layer),
            ),
          ).pipe(Scope.provide(scope));

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry;
            assert.deepStrictEqual(
              (yield* registry.getProviders)[0]?.models.map((model) => model.slug),
              ["gpt-5.5"],
            );
          }).pipe(Effect.provide(runtimeServices));
        }),
      );

      it.effect(
        "keeps hydrated cached status, auth, skills, usage, and disk cache across boot pending snapshots until the first live probe finishes",
        () =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const baseDir = yield* fs.makeTempDirectoryScoped({
              prefix: "t3-provider-registry-boot-cache-preserve-",
            });
            const cacheDir = path.join(baseDir, "caches");
            yield* fs.makeDirectory(cacheDir, { recursive: true });

            const codexDriver = ProviderDriverKind.make("codex");
            const codexInstanceId = ProviderInstanceId.make("codex");
            const claudeDriver = ProviderDriverKind.make("claudeAgent");
            const claudeInstanceId = ProviderInstanceId.make("claudeAgent");

            const cachedCodex = {
              instanceId: codexInstanceId,
              driver: codexDriver,
              status: "ready",
              enabled: true,
              installed: true,
              auth: { status: "authenticated", type: "chatgpt", email: "user@example.com" },
              checkedAt: "2026-12-18T10:00:00.000Z",
              version: "0.177.1",
              models: [
                {
                  slug: "acme-coder-1",
                  name: "acme-coder-1",
                  isCustom: false,
                  isDefault: true,
                  capabilities: createModelCapabilities({ optionDescriptors: [] }),
                },
                {
                  slug: "gpt-5.5",
                  name: "GPT-5.5",
                  isCustom: false,
                  capabilities: createModelCapabilities({ optionDescriptors: [] }),
                },
              ],
              slashCommands: [{ name: "review", description: "Review changes" }],
              skills: [
                {
                  name: "ci:fix",
                  path: "/tmp/skills/ci-fix/SKILL.md",
                  enabled: true,
                  displayName: "Fix CI",
                },
              ],
              accountUsage: {
                source: "codex-rate-limits",
                checkedAt: "2026-12-18T10:00:00.000Z",
                limits: [
                  {
                    limitId: "codex",
                    primary: {
                      usedPercent: 42,
                      remainingPercent: 58,
                      checkedAt: "2026-12-18T10:00:00.000Z",
                    },
                  },
                ],
              },
            } as const satisfies ServerProvider;

            const pendingCodex = {
              instanceId: codexInstanceId,
              driver: codexDriver,
              status: "warning",
              statusReason: "provider_probe_pending",
              enabled: true,
              installed: false,
              auth: { status: "unknown" },
              checkedAt: "2026-12-19T04:00:00.000Z",
              version: null,
              message: "Checking Codex provider status.",
              models: [
                {
                  slug: "acme-coder-1",
                  name: "acme-coder-1",
                  isCustom: true,
                  capabilities: createModelCapabilities({ optionDescriptors: [] }),
                },
              ],
              slashCommands: [],
              skills: [],
            } as const satisfies ServerProvider;

            const finishedCodex = {
              ...cachedCodex,
              checkedAt: "2026-12-19T04:00:02.000Z",
              version: "0.177.2",
            } as const satisfies ServerProvider;

            // Uncached Claude instance starts pending and should not create a cache file.
            const pendingClaude = {
              ...(yield* makePendingClaudeProvider(defaultClaudeSettings)),
              instanceId: claudeInstanceId,
              driver: claudeDriver,
              checkedAt: "2026-12-19T04:00:00.000Z",
            } satisfies ServerProvider;

            const codexCachePath = yield* resolveProviderStatusCachePath({
              cacheDir,
              instanceId: codexInstanceId,
            });
            const claudeCachePath = yield* resolveProviderStatusCachePath({
              cacheDir,
              instanceId: claudeInstanceId,
            });
            yield* writeProviderStatusCache({ filePath: codexCachePath, provider: cachedCodex });

            const releaseCodexCheck = yield* Deferred.make<void>();
            const codexInstance = {
              instanceId: codexInstanceId,
              driverKind: codexDriver,
              continuationIdentity: {
                driverKind: codexDriver,
                continuationKey: "codex:instance:codex",
              },
              displayName: undefined,
              enabled: true,
              snapshot: {
                maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
                  provider: codexDriver,
                  packageName: null,
                }),
                getSnapshot: Effect.succeed(pendingCodex),
                refresh: Effect.succeed(finishedCodex),
                streamChanges: Stream.never,
                streamSnapshots: Stream.concat(
                  Stream.make(pendingCodex),
                  Stream.fromEffect(
                    Deferred.await(releaseCodexCheck).pipe(Effect.as(finishedCodex)),
                  ),
                ),
                patchSnapshot: () => Effect.void,
              },
              adapter: {} as ProviderInstance["adapter"],
              textGeneration: {} as ProviderInstance["textGeneration"],
            } satisfies ProviderInstance;

            const claudeInstance = {
              instanceId: claudeInstanceId,
              driverKind: claudeDriver,
              continuationIdentity: {
                driverKind: claudeDriver,
                continuationKey: "claudeAgent:instance:claudeAgent",
              },
              displayName: undefined,
              enabled: true,
              snapshot: {
                maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
                  provider: claudeDriver,
                  packageName: null,
                }),
                getSnapshot: Effect.succeed(pendingClaude),
                refresh: Effect.never,
                streamChanges: Stream.never,
                streamSnapshots: Stream.concat(Stream.make(pendingClaude), Stream.never),
                patchSnapshot: () => Effect.void,
              },
              adapter: {} as ProviderInstance["adapter"],
              textGeneration: {} as ProviderInstance["textGeneration"],
            } satisfies ProviderInstance;

            const instanceRegistryLayer = Layer.succeed(ProviderInstanceRegistry, {
              getInstance: (instanceId) =>
                Effect.succeed(
                  instanceId === codexInstanceId
                    ? codexInstance
                    : instanceId === claudeInstanceId
                      ? claudeInstance
                      : undefined,
                ),
              listInstances: Effect.succeed([codexInstance, claudeInstance]),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
                PubSub.subscribe(pubsub),
              ),
            });
            const scope = yield* Scope.make();
            yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
            const runtimeServices = yield* Layer.build(
              ProviderRegistryLive.pipe(
                Layer.provideMerge(instanceRegistryLayer),
                Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
                Layer.provideMerge(NodeServices.layer),
              ),
            ).pipe(Scope.provide(scope));

            yield* Effect.gen(function* () {
              const registry = yield* ProviderRegistry;
              const atBoot = yield* registry.getProviders;
              const bootCodex = atBoot.find((entry) => entry.instanceId === codexInstanceId);
              const bootClaude = atBoot.find((entry) => entry.instanceId === claudeInstanceId);

              // Cached Codex wins over the newer pending placeholder while keeping
              // provider_probe_pending so guards wait for the live check.
              assert.strictEqual(bootCodex?.status, "ready");
              assert.strictEqual(bootCodex?.statusReason, "provider_probe_pending");
              assert.strictEqual(bootCodex?.installed, true);
              assert.strictEqual(bootCodex?.version, "0.177.1");
              assert.deepStrictEqual(bootCodex?.auth, cachedCodex.auth);
              assert.strictEqual(bootCodex?.checkedAt, cachedCodex.checkedAt);
              assert.deepStrictEqual(bootCodex?.skills, cachedCodex.skills);
              assert.deepStrictEqual(bootCodex?.slashCommands, cachedCodex.slashCommands);
              assert.deepStrictEqual(bootCodex?.accountUsage, cachedCodex.accountUsage);
              assert.strictEqual(bootCodex?.message, undefined);
              assert.deepStrictEqual(
                bootCodex?.models.map((model) => [
                  model.slug,
                  model.isDefault === true,
                  model.isCustom,
                ]),
                [
                  ["acme-coder-1", true, false],
                  ["gpt-5.5", false, false],
                ],
              );

              // Uncached Claude fills the gap with its pending placeholder.
              assert.strictEqual(bootClaude?.statusReason, "provider_probe_pending");
              assert.strictEqual(bootClaude?.auth.status, "unknown");

              // Neither boot upsert nor streamSnapshots overwrites or creates cache files for pending snapshots.
              assert.deepStrictEqual(yield* readProviderStatusCache(codexCachePath), cachedCodex);
              assert.strictEqual(yield* readProviderStatusCache(claudeCachePath), undefined);

              // Once the live probe finishes, it clears provider_probe_pending and persists to disk.
              const finishedPublished = yield* registry.streamChanges.pipe(
                Stream.filter((providers) =>
                  providers.some(
                    (entry) =>
                      entry.instanceId === codexInstanceId &&
                      entry.version === finishedCodex.version &&
                      entry.statusReason === undefined,
                  ),
                ),
                Stream.runHead,
                Effect.forkChild({ startImmediately: true }),
              );
              yield* Deferred.succeed(releaseCodexCheck, undefined);
              yield* Fiber.join(finishedPublished);

              const afterCheck = (yield* registry.getProviders).find(
                (entry) => entry.instanceId === codexInstanceId,
              );
              assert.strictEqual(afterCheck?.statusReason, undefined);
              assert.strictEqual(afterCheck?.version, "0.177.2");
              assert.deepStrictEqual(
                (yield* readProviderStatusCache(codexCachePath))?.version,
                "0.177.2",
              );
            }).pipe(Effect.provide(runtimeServices));
          }),
      );

      it.effect(
        "recovers from a cached Claude live-chat auth failure once the first boot probe succeeds",
        () =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const baseDir = yield* fs.makeTempDirectoryScoped({
              prefix: "t3-provider-registry-boot-cached-auth-recovery-",
            });
            const cacheDir = path.join(baseDir, "caches");
            yield* fs.makeDirectory(cacheDir, { recursive: true });

            const claudeDriver = ProviderDriverKind.make("claudeAgent");
            const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
            const cachedFailedClaude = {
              instanceId: claudeInstanceId,
              driver: claudeDriver,
              status: "warning",
              enabled: true,
              installed: true,
              version: "2.1.289",
              checkedAt: "2026-12-18T10:00:00.000Z",
              auth: {
                status: "unauthenticated",
                type: "max",
                email: "user@example.com",
                capabilities: {
                  chat: {
                    status: "unavailable",
                    detail: "Chat sign-in expired. Sign in again.",
                  },
                },
              },
              message: "Claude sign-in expired. Sign in again, then retry.",
              models: [],
              slashCommands: [],
              skills: [],
            } as const satisfies ServerProvider;
            const pendingClaude = {
              ...(yield* makePendingClaudeProvider(defaultClaudeSettings)),
              instanceId: claudeInstanceId,
              driver: claudeDriver,
              checkedAt: "2026-12-19T04:00:00.000Z",
            } satisfies ServerProvider;
            const recoveredClaude = {
              ...cachedFailedClaude,
              status: "ready",
              checkedAt: "2026-12-19T04:00:02.000Z",
              auth: {
                status: "authenticated",
                type: "max",
                email: "user@example.com",
                capabilities: {
                  chat: {
                    status: "configured",
                    detail: "Sign-in found; verified on the next chat.",
                  },
                },
              },
              message: undefined,
            } as const satisfies ServerProvider;

            const cachePath = yield* resolveProviderStatusCachePath({
              cacheDir,
              instanceId: claudeInstanceId,
            });
            yield* writeProviderStatusCache({ filePath: cachePath, provider: cachedFailedClaude });

            const releaseCheck = yield* Deferred.make<void>();
            const claudeInstance = {
              instanceId: claudeInstanceId,
              driverKind: claudeDriver,
              continuationIdentity: {
                driverKind: claudeDriver,
                continuationKey: "claudeAgent:instance:claudeAgent",
              },
              displayName: undefined,
              enabled: true,
              snapshot: {
                maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
                  provider: claudeDriver,
                  packageName: null,
                }),
                getSnapshot: Effect.succeed(pendingClaude),
                refresh: Effect.succeed(recoveredClaude),
                streamChanges: Stream.never,
                streamSnapshots: Stream.concat(
                  Stream.make(pendingClaude),
                  Stream.fromEffect(Deferred.await(releaseCheck).pipe(Effect.as(recoveredClaude))),
                ),
                patchSnapshot: () => Effect.void,
              },
              adapter: {} as ProviderInstance["adapter"],
              textGeneration: {} as ProviderInstance["textGeneration"],
            } satisfies ProviderInstance;

            const instanceRegistryLayer = Layer.succeed(ProviderInstanceRegistry, {
              getInstance: (instanceId) =>
                Effect.succeed(instanceId === claudeInstanceId ? claudeInstance : undefined),
              listInstances: Effect.succeed([claudeInstance]),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
                PubSub.subscribe(pubsub),
              ),
            });
            const scope = yield* Scope.make();
            yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
            const runtimeServices = yield* Layer.build(
              ProviderRegistryLive.pipe(
                Layer.provideMerge(instanceRegistryLayer),
                Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
                Layer.provideMerge(NodeServices.layer),
              ),
            ).pipe(Scope.provide(scope));

            yield* Effect.gen(function* () {
              const registry = yield* ProviderRegistry;
              const atBoot = (yield* registry.getProviders)[0];
              assert.strictEqual(atBoot?.statusReason, "provider_probe_pending");
              assert.strictEqual(atBoot?.auth.capabilities?.chat, undefined);

              const recoveredPublished = yield* registry.streamChanges.pipe(
                Stream.filter((providers) =>
                  providers.some(
                    (entry) =>
                      entry.instanceId === claudeInstanceId &&
                      entry.statusReason === undefined &&
                      entry.status === "ready",
                  ),
                ),
                Stream.runHead,
                Effect.forkChild({ startImmediately: true }),
              );
              yield* Deferred.succeed(releaseCheck, undefined);
              yield* Fiber.join(recoveredPublished);

              const afterCheck = (yield* registry.getProviders)[0];
              assert.strictEqual(afterCheck?.status, "ready");
              assert.strictEqual(afterCheck?.auth.status, "authenticated");
              assert.strictEqual(afterCheck?.auth.capabilities?.chat?.status, "configured");
              assert.strictEqual((yield* readProviderStatusCache(cachePath))?.status, "ready");
            }).pipe(Effect.provide(runtimeServices));
          }),
      );

      it("handles pending transitions for live auth failures, rebuilds, driver swaps, and backward clock steps", () => {
        const claudeDriver = ProviderDriverKind.make("claudeAgent");
        const codexDriver = ProviderDriverKind.make("codex");
        const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
        const hydratedCached = {
          instanceId: claudeInstanceId,
          driver: claudeDriver,
          status: "ready",
          statusReason: "provider_probe_pending",
          enabled: true,
          installed: true,
          auth: { status: "authenticated", type: "max", email: "user@example.com" },
          checkedAt: "2026-12-19T12:00:00.000Z",
          version: "2.1.289",
          models: [],
          slashCommands: [{ name: "review", description: "Review changes" }],
          skills: [
            {
              name: "ci:fix",
              path: "/tmp/skills/ci-fix/SKILL.md",
              enabled: true,
              displayName: "Fix CI",
            },
          ],
        } as const satisfies ServerProvider;

        // A live-chat auth failure patched onto the driver's unhydrated pending
        // snapshot updates status/auth/message without dropping hydrated
        // install state, version, commands, or skills.
        const unhydratedPendingLiveAuthFailure = {
          instanceId: claudeInstanceId,
          driver: claudeDriver,
          status: "warning",
          statusReason: "provider_probe_pending",
          enabled: true,
          installed: false,
          version: null,
          checkedAt: "2026-12-19T12:05:00.000Z",
          auth: {
            status: "unauthenticated",
            capabilities: {
              chat: { status: "unavailable", detail: "Chat sign-in expired. Sign in again." },
            },
          },
          message: "Claude sign-in expired. Sign in again, then retry.",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const afterFailure = mergeProviderSnapshot(
          hydratedCached,
          unhydratedPendingLiveAuthFailure,
        );
        assert.strictEqual(afterFailure.auth.status, "unauthenticated");
        assert.strictEqual(afterFailure.auth.capabilities?.chat?.status, "unavailable");
        assert.strictEqual(afterFailure.installed, true);
        assert.strictEqual(afterFailure.version, "2.1.289");
        assert.deepStrictEqual(afterFailure.slashCommands, hydratedCached.slashCommands);
        assert.deepStrictEqual(afterFailure.skills, hydratedCached.skills);

        // A later live reply clearing that failure on the same pending snapshot
        // clears auth back to unknown while keeping hydrated install facts.
        const clearedLiveFailure = {
          ...unhydratedPendingLiveAuthFailure,
          auth: { status: "unknown" },
          message: undefined,
        } as const satisfies ServerProvider;
        const afterCleared = mergeProviderSnapshot(afterFailure, clearedLiveFailure);
        assert.strictEqual(afterCleared.auth.status, "unknown");
        assert.strictEqual(afterCleared.auth.capabilities?.chat, undefined);
        assert.strictEqual(afterCleared.installed, true);
        assert.strictEqual(afterCleared.version, "2.1.289");
        assert.deepStrictEqual(afterCleared.slashCommands, hydratedCached.slashCommands);
        assert.deepStrictEqual(afterCleared.skills, hydratedCached.skills);

        // A cached or pre-rebuild live auth failure must not block a fresh
        // configured probe on the same account after restart or rebuild.
        const liveSessionAuthFailure = {
          ...hydratedCached,
          status: "warning",
          statusReason: undefined,
          auth: {
            status: "unauthenticated",
            type: "max",
            email: "user@example.com",
            capabilities: {
              chat: { status: "unavailable", detail: "Chat sign-in expired. Sign in again." },
            },
          },
          message: "Claude sign-in expired. Sign in again, then retry.",
        } as const satisfies ServerProvider;
        const rebuiltPending = {
          ...unhydratedPendingLiveAuthFailure,
          auth: { status: "unknown" },
          message: "Claude provider status has not been checked in this session yet.",
          checkedAt: "2026-12-19T12:06:00.000Z",
        } as const satisfies ServerProvider;
        const afterRebuild = mergeProviderSnapshot(liveSessionAuthFailure, rebuiltPending);
        assert.strictEqual(afterRebuild.auth.capabilities?.chat, undefined);
        const freshConfiguredProbe = {
          ...hydratedCached,
          status: "ready",
          statusReason: undefined,
          checkedAt: "2026-12-19T12:06:02.000Z",
          auth: {
            status: "authenticated",
            type: "max",
            email: "user@example.com",
            capabilities: {
              chat: { status: "configured", detail: "Sign-in found; verified on the next chat." },
            },
          },
        } as const satisfies ServerProvider;
        const recoveredAfterRebuild = mergeProviderSnapshot(afterRebuild, freshConfiguredProbe);
        assert.strictEqual(recoveredAfterRebuild.status, "ready");
        assert.strictEqual(recoveredAfterRebuild.auth.status, "authenticated");
        assert.strictEqual(recoveredAfterRebuild.auth.capabilities?.chat?.status, "configured");

        // A Claude rebuild that intentionally omitted accountUsage (such as a
        // shared-history folder dropping its token calendar) must not resurrect it.
        const liveWithCalendar = {
          ...hydratedCached,
          statusReason: undefined,
          accountUsage: {
            source: "claude-oauth-usage",
            checkedAt: "2026-12-19T12:00:00.000Z",
            limits: [],
            tokenUsage: {
              checkedAt: "2026-12-19T12:00:00.000Z",
              scope: "local",
              dailyBuckets: [{ startDate: "2026-12-18", tokens: 500 }],
              summary: { lifetimeTokens: 500, peakDailyTokens: 500 },
            },
          },
        } as const satisfies ServerProvider;
        const rebuiltSharedHistory = mergeProviderSnapshot(liveWithCalendar, rebuiltPending);
        assert.strictEqual(rebuiltSharedHistory.accountUsage, undefined);

        // Reassigning an instance id to a different driver never carries over
        // the previous driver's auth, skills, or models.
        const codexUnderSameId = {
          instanceId: claudeInstanceId,
          driver: codexDriver,
          status: "warning",
          statusReason: "provider_probe_pending",
          enabled: true,
          installed: false,
          version: null,
          auth: { status: "unknown" },
          checkedAt: "2026-12-19T12:07:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const afterDriverSwap = mergeProviderSnapshot(liveWithCalendar, codexUnderSameId);
        assert.deepStrictEqual(afterDriverSwap, codexUnderSameId);

        // Enabling a disabled provider transitions immediately to the pending check.
        const disabled = {
          ...hydratedCached,
          enabled: false,
          installed: false,
          status: "disabled",
          statusReason: undefined,
          auth: { status: "unknown" },
          version: null,
        } as const satisfies ServerProvider;
        const enabledPending = {
          ...hydratedCached,
          installed: false,
          status: "warning",
          auth: { status: "unknown" },
          checkedAt: "2026-12-19T12:05:00.000Z",
          version: null,
        } as const satisfies ServerProvider;
        const afterEnable = mergeProviderSnapshot(disabled, enabledPending);
        assert.strictEqual(afterEnable.enabled, true);
        assert.strictEqual(afterEnable.statusReason, "provider_probe_pending");

        // A finished probe supersedes a pending hydrated snapshot even if its checkedAt is earlier.
        const finishedAfterClockStep = {
          ...hydratedCached,
          statusReason: undefined,
          checkedAt: "2026-12-19T11:00:00.000Z",
          version: "2.1.290",
        } as const satisfies ServerProvider;
        const afterClockStep = mergeProviderSnapshot(hydratedCached, finishedAfterClockStep);
        assert.strictEqual(afterClockStep.statusReason, undefined);
        assert.strictEqual(afterClockStep.version, "2.1.290");
      });

      it("persists merged provider snapshots for the providers that were refreshed", () => {
        const previousProviders = [
          {
            instanceId: ProviderInstanceId.make("cursor"),
            driver: ProviderDriverKind.make("cursor"),
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-04-14T00:00:00.000Z",
            version: "2026.04.09-f2b0fcd",
            models: [
              {
                slug: "claude-opus-4-6",
                name: "Opus 4.6",
                isCustom: false,
                capabilities: createModelCapabilities({
                  optionDescriptors: [
                    selectDescriptor("reasoning", "Reasoning", [
                      { id: "high", label: "High", isDefault: true },
                    ]),
                    booleanDescriptor("fastMode", "Fast Mode"),
                    booleanDescriptor("thinking", "Thinking"),
                  ],
                }),
              },
            ],
            slashCommands: [],
            skills: [],
          },
          {
            instanceId: ProviderInstanceId.make("codex"),
            driver: ProviderDriverKind.make("codex"),
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-04-14T00:00:00.000Z",
            version: "1.0.0",
            models: [],
            slashCommands: [],
            skills: [],
          },
        ] as const satisfies ReadonlyArray<ServerProvider>;
        const refreshedCursor = {
          ...previousProviders[0],
          checkedAt: "2026-04-14T00:01:00.000Z",
          models: [],
        } satisfies ServerProvider;

        const mergedProviders = mergeProviderSnapshots(previousProviders, [refreshedCursor]);
        const persistedProviders = selectProvidersByKind(
          mergedProviders,
          new Set([ProviderDriverKind.make("cursor")]),
        );

        assert.deepStrictEqual(persistedProviders, [
          {
            ...refreshedCursor,
            models: [...previousProviders[0].models],
          },
        ]);
      });

      it.effect("persists the merged snapshot when a live update has empty models", () =>
        Effect.gen(function* () {
          const cursorDriver = ProviderDriverKind.make("cursor");
          const cursorInstanceId = ProviderInstanceId.make("cursor");
          const initialProvider = {
            instanceId: cursorInstanceId,
            driver: cursorDriver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-04-14T00:00:00.000Z",
            version: "2026.04.09-f2b0fcd",
            models: [
              {
                slug: "claude-opus-4-6",
                name: "Opus 4.6",
                isCustom: false,
                capabilities: createModelCapabilities({
                  optionDescriptors: [
                    selectDescriptor("reasoning", "Reasoning", [
                      { id: "high", label: "High", isDefault: true },
                    ]),
                  ],
                }),
              },
            ],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          const refreshedProvider = {
            ...initialProvider,
            checkedAt: "2026-04-14T00:01:00.000Z",
            models: [],
          } satisfies ServerProvider;
          const releaseLiveUpdate = yield* Deferred.make<void>();
          const instance = {
            instanceId: cursorInstanceId,
            driverKind: cursorDriver,
            continuationIdentity: {
              driverKind: cursorDriver,
              continuationKey: "cursor:instance:cursor",
            },
            displayName: undefined,
            enabled: true,
            snapshot: {
              maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
                provider: cursorDriver,
                packageName: null,
              }),
              getSnapshot: Effect.succeed(initialProvider),
              refresh: Effect.succeed(refreshedProvider),
              streamChanges: Stream.fromEffect(
                Deferred.await(releaseLiveUpdate).pipe(Effect.as(refreshedProvider)),
              ).pipe(Stream.concat(Stream.never)),
              patchSnapshot: () => Effect.void,
            },
            adapter: {} as ProviderInstance["adapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          } satisfies ProviderInstance;
          const instanceRegistryLayer = Layer.succeed(ProviderInstanceRegistry, {
            getInstance: (instanceId) =>
              Effect.succeed(instanceId === cursorInstanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
              PubSub.subscribe(pubsub),
            ),
          });
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            ProviderRegistryLive.pipe(
              Layer.provideMerge(instanceRegistryLayer),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-merged-persist-",
                }),
              ),
              Layer.provideMerge(NodeServices.layer),
            ),
          ).pipe(Scope.provide(scope));

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry;
            const config = yield* ServerConfig;
            const filePath = yield* resolveProviderStatusCachePath({
              cacheDir: config.providerStatusCacheDir,
              instanceId: cursorInstanceId,
            });

            assert.deepStrictEqual((yield* registry.getProviders)[0]?.models, [
              ...initialProvider.models,
            ]);
            // The registry writes a snapshot to disk before it publishes it, so
            // once the refresh is published its file is written. Waiting for
            // that beats polling a real file write on the test clock, which a
            // busy runner outlasted. The waiter subscribes before it returns.
            const refreshPublished = yield* registry.streamChanges.pipe(
              Stream.filter((providers) =>
                providers.some((provider) => provider.checkedAt === refreshedProvider.checkedAt),
              ),
              Stream.runHead,
              Effect.forkChild({ startImmediately: true }),
            );
            yield* Deferred.succeed(releaseLiveUpdate, undefined);
            yield* Fiber.join(refreshPublished);

            assert.deepStrictEqual(yield* readProviderStatusCache(filePath), {
              ...refreshedProvider,
              models: [...initialProvider.models],
            });
          }).pipe(Effect.provide(runtimeServices));
        }),
      );

      it.effect("ends with a finished install when a check was still being saved", () =>
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("opencode");
          const instanceId = ProviderInstanceId.make("opencode");
          const missing = {
            instanceId,
            driver,
            status: "error",
            enabled: true,
            installed: false,
            auth: { status: "unknown" },
            checkedAt: "2026-04-14T00:00:00.000Z",
            version: null,
            models: [],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          const found = {
            ...missing,
            status: "ready",
            installed: true,
            checkedAt: "2026-04-14T00:01:00.000Z",
            version: "2.0.0",
          } as const satisfies ServerProvider;
          const releaseCheck = yield* Deferred.make<void>();
          const checkBeingSaved = yield* Deferred.make<void>();
          const releaseSave = yield* Deferred.make<void>();
          const instance = {
            instanceId,
            driverKind: driver,
            continuationIdentity: { driverKind: driver, continuationKey: "opencode:instance" },
            displayName: undefined,
            enabled: true,
            snapshot: {
              maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
                provider: driver,
                packageName: null,
              }),
              getSnapshot: Effect.succeed(missing),
              refresh: Effect.succeed(found),
              streamChanges: Stream.fromEffect(
                Deferred.await(releaseCheck).pipe(Effect.as(found)),
              ).pipe(Stream.concat(Stream.never)),
              patchSnapshot: () => Effect.void,
            },
            adapter: {} as ProviderInstance["adapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          } satisfies ProviderInstance;
          // Saving the check's result takes until the test lets it finish.
          const slowSave = Layer.effect(
            FileSystem.FileSystem,
            Effect.gen(function* () {
              const fileSystem = yield* FileSystem.FileSystem;
              return {
                ...fileSystem,
                rename: (from: string, to: string) =>
                  Effect.gen(function* () {
                    if (yield* Deferred.isDone(releaseCheck)) {
                      yield* Deferred.succeed(checkBeingSaved, undefined);
                      yield* Deferred.await(releaseSave);
                    }
                    yield* fileSystem.rename(from, to);
                  }),
              };
            }),
          );
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            ProviderRegistryLive.pipe(
              Layer.provideMerge(
                Layer.succeed(ProviderInstanceRegistry, {
                  getInstance: (id) => Effect.succeed(id === instanceId ? instance : undefined),
                  listInstances: Effect.succeed([instance]),
                  listUnavailable: Effect.succeed([]),
                  streamChanges: Stream.empty,
                  subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
                    PubSub.subscribe(pubsub),
                  ),
                }),
              ),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-publish-order-",
                }),
              ),
              Layer.provideMerge(slowSave),
              Layer.provideMerge(NodeServices.layer),
            ),
          ).pipe(Scope.provide(scope));

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry;
            const setState = (status: "running" | "succeeded") =>
              registry.setProviderMaintenanceActionState({
                instanceId,
                action: "install",
                state: {
                  status,
                  startedAt: "2026-04-14T00:00:30.000Z",
                  finishedAt: status === "running" ? null : "2026-04-14T00:01:01.000Z",
                  message: null,
                  output: null,
                },
              });
            yield* setState("running");
            // The two things a client is told: what the check found, then the end
            // of the install. Told in either order, neither may say "running" now.
            const told = yield* registry.streamChanges.pipe(
              Stream.map((providers) => providers[0]?.updateState?.status),
              Stream.take(2),
              Stream.runCollect,
              Effect.forkChild({ startImmediately: true }),
            );
            yield* Deferred.succeed(releaseCheck, undefined);
            yield* Deferred.await(checkBeingSaved);
            const finished = yield* setState("succeeded").pipe(
              Effect.forkChild({ startImmediately: true }),
            );
            yield* Effect.yieldNow;
            yield* Deferred.succeed(releaseSave, undefined);
            yield* Fiber.join(finished);

            assert.deepStrictEqual(Array.from(yield* Fiber.join(told)), ["succeeded", "succeeded"]);
          }).pipe(Effect.provide(runtimeServices));
        }),
      );

      it.effect("returns the cached provider list when a manual refresh fails", () =>
        Effect.gen(function* () {
          const codexDriver = ProviderDriverKind.make("codex");
          const codexInstanceId = ProviderInstanceId.make("codex");
          const cachedProvider = {
            instanceId: codexInstanceId,
            driver: codexDriver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-04-29T10:00:00.000Z",
            version: "1.0.0",
            models: [],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          const instance = {
            instanceId: codexInstanceId,
            driverKind: codexDriver,
            continuationIdentity: {
              driverKind: codexDriver,
              continuationKey: "codex:instance:codex",
            },
            displayName: undefined,
            enabled: true,
            snapshot: {
              maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
                provider: codexDriver,
                packageName: null,
              }),
              getSnapshot: Effect.succeed(cachedProvider),
              refresh: Effect.die(new Error("simulated refresh failure")),
              streamChanges: Stream.empty,
              patchSnapshot: () => Effect.void,
            },
            adapter: {} as ProviderInstance["adapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          } satisfies ProviderInstance;
          const instanceRegistryLayer = Layer.succeed(ProviderInstanceRegistry, {
            getInstance: (instanceId) =>
              Effect.succeed(instanceId === codexInstanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
              PubSub.subscribe(pubsub),
            ),
          });
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            ProviderRegistryLive.pipe(
              Layer.provideMerge(instanceRegistryLayer),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-refresh-failure-",
                }),
              ),
              Layer.provideMerge(NodeServices.layer),
            ),
          ).pipe(Scope.provide(scope));

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry;

            assert.deepStrictEqual(yield* registry.getProviders, [cachedProvider]);
            assert.deepStrictEqual(yield* registry.refresh(codexDriver), [cachedProvider]);
            assert.deepStrictEqual(yield* registry.refreshInstance(codexInstanceId), [
              cachedProvider,
            ]);
          }).pipe(Effect.provide(runtimeServices));
        }),
      );

      it.effect("keeps consuming registry changes after one sync fails", () =>
        Effect.gen(function* () {
          const codexDriver = ProviderDriverKind.make("codex");
          const codexInstanceId = ProviderInstanceId.make("codex");
          const claudeDriver = ProviderDriverKind.make("claudeAgent");
          const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
          const codexProvider = {
            instanceId: codexInstanceId,
            driver: codexDriver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-04-29T10:00:00.000Z",
            version: "1.0.0",
            models: [],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          const claudeProvider = {
            instanceId: claudeInstanceId,
            driver: claudeDriver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-04-29T10:01:00.000Z",
            version: "1.0.0",
            models: [],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          const makeInstance = (provider: ServerProvider): ProviderInstance => ({
            instanceId: provider.instanceId,
            driverKind: provider.driver,
            continuationIdentity: {
              driverKind: provider.driver,
              continuationKey: `${provider.driver}:instance:${provider.instanceId}`,
            },
            displayName: undefined,
            enabled: true,
            snapshot: {
              maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
                provider: provider.driver,
                packageName: null,
              }),
              getSnapshot: Effect.succeed(provider),
              refresh: Effect.succeed(provider),
              streamChanges: Stream.empty,
              patchSnapshot: () => Effect.void,
            },
            adapter: {} as ProviderInstance["adapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          });
          const codexInstance = makeInstance(codexProvider);
          const claudeInstance = makeInstance(claudeProvider);
          const changes = yield* PubSub.unbounded<void>();
          const instancesRef = yield* Ref.make<ReadonlyArray<ProviderInstance>>([codexInstance]);
          const failNextList = yield* Ref.make(false);
          const wait = () => Effect.yieldNow;
          const instanceRegistryLayer = Layer.succeed(ProviderInstanceRegistry, {
            getInstance: (instanceId) =>
              Ref.get(instancesRef).pipe(
                Effect.map((instances) =>
                  instances.find((instance) => instance.instanceId === instanceId),
                ),
              ),
            listInstances: Effect.gen(function* () {
              const shouldFail = yield* Ref.get(failNextList);
              if (shouldFail) {
                yield* Ref.set(failNextList, false);
                return yield* Effect.die(new Error("simulated registry list failure"));
              }
              return yield* Ref.get(instancesRef);
            }),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.fromPubSub(changes),
            subscribeChanges: PubSub.subscribe(changes),
          });
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            ProviderRegistryLive.pipe(
              Layer.provideMerge(instanceRegistryLayer),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-sync-failure-",
                }),
              ),
              Layer.provideMerge(NodeServices.layer),
            ),
          ).pipe(Scope.provide(scope));

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry;
            assert.deepStrictEqual(yield* registry.getProviders, [codexProvider]);

            yield* Ref.set(failNextList, true);
            yield* PubSub.publish(changes, undefined);

            yield* Ref.set(instancesRef, [codexInstance, claudeInstance]);
            yield* PubSub.publish(changes, undefined);

            let providers = yield* registry.getProviders;
            for (
              let attempt = 0;
              attempt < 50 &&
              !providers.some((provider) => provider.instanceId === claudeInstanceId);
              attempt += 1
            ) {
              yield* wait();
              providers = yield* registry.getProviders;
            }

            assert.deepStrictEqual(
              providers.map((provider) => provider.instanceId).toSorted(),
              [codexInstanceId, claudeInstanceId].toSorted(),
            );
          }).pipe(Effect.provide(runtimeServices));
        }),
      );

      // This test intentionally avoids `mockCommandSpawnerLayer` so the real
      // `probeCodexAppServerProvider` path runs — including the full
      // `codex app-server` RPC handshake via `CodexClient.layerCommand`.
      // We point `binaryPath` at a name that cannot exist on any machine so
      // the real `ChildProcessSpawner` deterministically returns ENOENT; the
      // probe wraps that as `CodexAppServerSpawnError` and
      // `checkCodexProviderStatus` turns it into the user-visible "not
      // installed" error snapshot. If the aggregator's `syncLiveSources`
      // breaks — the `codex_personal`-never-probes bug we are guarding
      // against — that snapshot never lands in `getProviders` and the
      // assertions below fail.
      it.effect("propagates real Codex probe failures to the aggregator at boot", () =>
        Effect.gen(function* () {
          const missingBinary = `t3code_codex_missing_`;
          const serverSettings = yield* makeMutableServerSettingsService(
            decodeServerSettings(
              deepMerge(encodedDefaultServerSettings, {
                providers: {
                  // Disable every built-in probe that would otherwise spawn
                  // on the CI host. `enabled: false` short-circuits each
                  // driver's probe *before* it touches the spawner, so the
                  // test environment stays isolated from the dev
                  // machine's PATH.
                  codex: { enabled: false },
                  claudeAgent: { enabled: false },
                  cursor: { enabled: false },
                  opencode: { enabled: false },
                },
                // `providerInstances` keys are branded `ProviderInstanceId`;
                // the branded index signature rejects plain string literals
                // at the TS level even though the runtime schema happily
                // accepts + decodes them. Cast the patch to `unknown` so
                // the `Schema.decodeSync` below does the real validation.
                providerInstances: {
                  // Matches the shape the user had in `.t3/dev/settings.json`
                  // when the bug was reported: a custom enabled Codex instance
                  // pointing at a binary the server has to actually spawn.
                  codex_personal: {
                    driver: "codex",
                    displayName: "Codex Personal",
                    enabled: true,
                    config: {
                      binaryPath: missingBinary,
                      homePath: `/tmp/${missingBinary}_home`,
                    },
                  },
                } as unknown as ContractServerSettings["providerInstances"],
              }),
            ),
          );
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const providerRegistryLayer = ProviderRegistryLive.pipe(
            Layer.provideMerge(ProviderInstanceRegistryHydrationLive),
            Layer.provideMerge(Layer.succeed(ServerSettingsService, serverSettings)),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-",
              }),
            ),
            Layer.provideMerge(TestHttpClientLive),
            Layer.provideMerge(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
            // NO spawner mock — `ChildProcessSpawner` is supplied by the
            // outer `NodeServices.layer` on `it.layer(...)` and will
            // genuinely spawn a subprocess. The missing-binary ENOENT is
            // what exercises the same failure mode as a misconfigured
            // production `binaryPath`.
          );
          const runtimeServices = yield* Layer.build(providerRegistryLayer).pipe(
            Scope.provide(scope),
          );

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry;
            // The probe runs in the instance's background fiber, so poll
            // until its failure snapshot lands in the aggregator.
            let providers = yield* registry.getProviders;
            for (
              let attempts = 0;
              attempts < 50 &&
              providers.find((provider) => provider.instanceId === "codex_personal")?.status !==
                "error";
              attempts += 1
            ) {
              yield* TestClock.adjust("10 millis");
              yield* Effect.yieldNow;
              providers = yield* registry.getProviders;
            }
            const codexPersonal = providers.find(
              (provider) => provider.instanceId === "codex_personal",
            );
            assert.notStrictEqual(
              codexPersonal,
              undefined,
              `Expected the aggregator to know about codex_personal; instead saw: ${providers
                .map((provider) => provider.instanceId)
                .join(", ")}`,
            );
            assert.strictEqual(
              codexPersonal?.status,
              "error",
              "Real Codex probe against a missing binary should surface as 'error' in the aggregator",
            );
            assert.strictEqual(codexPersonal?.installed, false);
            assert.strictEqual(
              codexPersonal?.message,
              "Codex CLI (`codex`) is not installed or not on PATH. Install it from https://developers.openai.com/codex/cli and run `codex login`.",
            );
          }).pipe(Effect.provide(runtimeServices));
        }),
      );

      // Guards the second half of the reported bug: changing
      // `providers.codex.binaryPath` in settings must tear down the live
      // instance and rebuild it so a fresh probe runs with the new binary.
      // This test drives the real settings stream → registry reconcile →
      // aggregator sync pipeline and asserts that `getProviders` reflects
      // the new background probe's outcome.
      //
      it.effect("re-probes when settings change the codex binaryPath", () =>
        Effect.gen(function* () {
          const firstMissing = `t3code_codex_first_`;
          const secondMissing = `t3code_codex_second_`;
          const serverSettings = yield* makeMutableServerSettingsService(
            decodeServerSettings(
              deepMerge(encodedDefaultServerSettings, {
                providers: {
                  codex: { enabled: true, binaryPath: firstMissing },
                  claudeAgent: { enabled: false },
                  cursor: { enabled: false },
                  opencode: { enabled: false },
                },
              }),
            ),
          );
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const providerRegistryLayer = ProviderRegistryLive.pipe(
            Layer.provideMerge(ProviderInstanceRegistryHydrationLive),
            Layer.provideMerge(Layer.succeed(ServerSettingsService, serverSettings)),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-",
              }),
            ),
            Layer.provideMerge(TestHttpClientLive),
            Layer.provideMerge(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
            // `it.live` does not inherit layers from the outer `it.layer`
            // wrapper, so provide `NodeServices.layer` inline. This is the
            // same real `ChildProcessSpawner` + `FileSystem` + `Path`
            // services that production uses.
            Layer.provideMerge(NodeServices.layer),
          );
          const runtimeServices = yield* Layer.build(providerRegistryLayer).pipe(
            Scope.provide(scope),
          );

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry;
            // Boot-time probe: the default codex instance is enabled with
            // `firstMissing`, so the real spawner yields ENOENT and the
            // snapshot should be `status: "error"`. The probe runs in the
            // instance's background fiber, so poll until it lands. What
            // *distinguishes* the two probe runs is `checkedAt` — each
            // probe stamps a fresh DateTime, so we capture it and assert
            // it advances after the settings mutation.
            let initialProviders = yield* registry.getProviders;
            for (
              let attempts = 0;
              attempts < 50 &&
              initialProviders.find((provider) => provider.instanceId === "codex")?.status !==
                "error";
              attempts += 1
            ) {
              yield* TestClock.adjust("10 millis");
              yield* Effect.yieldNow;
              initialProviders = yield* registry.getProviders;
            }
            const initialCodex = initialProviders.find(
              (provider) => provider.instanceId === "codex",
            );
            assert.strictEqual(initialCodex?.status, "error");
            assert.strictEqual(initialCodex?.installed, false);
            const initialCheckedAt = initialCodex?.checkedAt;
            assert.notStrictEqual(initialCheckedAt, undefined);

            // Missing-command probes can fail synchronously, so advance the
            // virtual clock before mutating settings to make a fresh probe
            // observable through `checkedAt`.
            yield* TestClock.adjust("1 second");
            yield* Effect.yieldNow;

            // Drive a settings change. The Hydration layer's
            // `SettingsWatcherLive` consumes this via `streamChanges`,
            // calls `reconcile`, which rebuilds the codex instance (the
            // envelope changed because `binaryPath` differs → `entryEqual`
            // is false). The registry's `Stream.runForEach(
            // instanceRegistry.streamChanges, () => syncLiveSources)`
            // fires `syncLiveSources`, which subscribes and lets the
            // rebuilt instance's background probe land via the stream.
            yield* serverSettings.updateSettings({
              providers: {
                codex: { enabled: true, binaryPath: secondMissing },
              },
            });

            // Poll with TestClock until `checkedAt` advances or we hit a
            // generous virtual 3-second ceiling.
            const refreshed = yield* Effect.gen(function* () {
              for (let attempts = 0; attempts < 60; attempts += 1) {
                const providers = yield* registry.getProviders;
                const codex = providers.find((provider) => provider.instanceId === "codex");
                if (
                  codex !== undefined &&
                  codex.status === "error" &&
                  codex.checkedAt !== initialCheckedAt
                ) {
                  return providers;
                }
                yield* TestClock.adjust("50 millis");
                yield* Effect.yieldNow;
              }
              return yield* registry.getProviders;
            });

            const reprobedCodex = refreshed.find((provider) => provider.instanceId === "codex");
            assert.notStrictEqual(
              reprobedCodex?.checkedAt,
              initialCheckedAt,
              "Expected a fresh probe after settings change, got the stale snapshot",
            );
            assert.strictEqual(reprobedCodex?.status, "error");
            assert.strictEqual(reprobedCodex?.installed, false);
          }).pipe(Effect.provide(runtimeServices));
        }),
      );

      it.effect("includes unavailable instance snapshots in getProviders", () =>
        Effect.gen(function* () {
          const serverSettings = yield* makeMutableServerSettingsService(
            decodeServerSettings(
              deepMerge(encodedDefaultServerSettings, {
                providers: {
                  codex: { enabled: false },
                  claudeAgent: { enabled: false },
                  cursor: { enabled: false },
                  opencode: { enabled: false },
                },
                providerInstances: {
                  ghost_main: {
                    driver: "ghostDriver",
                    displayName: "A fork-only driver we don't ship",
                    enabled: false,
                    config: { arbitrary: "payload" },
                  },
                } as unknown as ContractServerSettings["providerInstances"],
              }),
            ),
          );
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const providerRegistryLayer = ProviderRegistryLive.pipe(
            Layer.provideMerge(ProviderInstanceRegistryHydrationLive),
            Layer.provideMerge(Layer.succeed(ServerSettingsService, serverSettings)),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-",
              }),
            ),
            Layer.provideMerge(TestHttpClientLive),
            Layer.provideMerge(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
            Layer.provideMerge(NodeServices.layer),
          );
          const runtimeServices = yield* Layer.build(providerRegistryLayer).pipe(
            Scope.provide(scope),
          );

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry;
            const providers = yield* registry.getProviders;
            const ghost = providers.find((provider) => provider.instanceId === "ghost_main");

            assert.notStrictEqual(ghost, undefined);
            assert.strictEqual(ghost?.driver, "ghostDriver");
            assert.strictEqual(ghost?.availability, "unavailable");
            assert.match(ghost?.unavailableReason ?? "", /ghostDriver/);
          }).pipe(Effect.provide(runtimeServices));
        }),
      );

      it.effect(
        "keeps disabled built-in providers disabled and skips probing provider binaries",
        () =>
          Effect.gen(function* () {
            const serverSettings = yield* makeMutableServerSettingsService(
              decodeServerSettings(
                deepMerge(encodedDefaultServerSettings, {
                  providers: {
                    codex: {
                      enabled: false,
                    },
                    claudeAgent: {
                      enabled: false,
                    },
                    cursor: {
                      enabled: false,
                    },
                    fx: {
                      enabled: false,
                    },
                  },
                }),
              ),
            );
            let providerBinarySpawned = false;
            const scope = yield* Scope.make();
            yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
            const providerRegistryLayer = ProviderRegistryLive.pipe(
              Layer.provideMerge(ProviderInstanceRegistryHydrationLive),
              Layer.provideMerge(Layer.succeed(ServerSettingsService, serverSettings)),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-",
                }),
              ),
              Layer.provideMerge(TestHttpClientLive),
              Layer.provideMerge(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
              Layer.provideMerge(
                mockCommandSpawnerLayer((command, args) => {
                  providerBinarySpawned = true;
                  const joined = args.join(" ");
                  if (joined === "--version") {
                    return {
                      stdout: `${command} 1.0.0\n`,
                      stderr: "",
                      code: 0,
                    };
                  }
                  if (joined === "auth status") {
                    return {
                      stdout: '{"authenticated":true}\n',
                      stderr: "",
                      code: 0,
                    };
                  }
                  throw new Error(`Unexpected args: ${command} ${joined}`);
                }),
              ),
            );
            const runtimeServices = yield* Layer.build(
              Layer.mergeAll(
                Layer.succeed(ServerSettingsService, serverSettings),
                providerRegistryLayer,
              ),
            ).pipe(Scope.provide(scope));

            yield* Effect.gen(function* () {
              const registry = yield* ProviderRegistry;
              const providers = yield* registry.getProviders;
              const codexProvider = providers.find(
                (provider) => provider.instanceId === ProviderInstanceId.make("codex"),
              );
              const claudeProvider = providers.find(
                (provider) => provider.instanceId === ProviderInstanceId.make("claudeAgent"),
              );

              assert.deepStrictEqual(providers.map((provider) => provider.instanceId).toSorted(), [
                "antigravity",
                "claudeAgent",
                "codex",
                "cursor",
                "fx",
                "muse",
                "opencode",
                "pi",
              ]);
              assert.strictEqual(codexProvider?.enabled, false);
              assert.strictEqual(codexProvider?.status, "disabled");
              assert.strictEqual(
                codexProvider?.message,
                "Codex is disabled in Threadlines settings.",
              );
              assert.strictEqual(claudeProvider?.enabled, false);
              assert.strictEqual(claudeProvider?.status, "disabled");
              assert.strictEqual(
                claudeProvider?.message,
                "Claude is disabled in Threadlines settings.",
              );
              // Every turned-off driver still reports what a look at the disk found.
              assert.deepStrictEqual(
                providers.filter((provider) => provider.detection === undefined),
                [],
              );
              assert.strictEqual(providerBinarySpawned, false);
            }).pipe(Effect.provide(runtimeServices));
          }),
      );

      it.effect("skips codex probes entirely when the provider is disabled", () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const binaryDir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-codex-disabled-",
          });
          const binaryPath = path.join(
            binaryDir,
            process.platform === "win32" ? "codex.cmd" : "codex",
          );
          yield* fileSystem.writeFileString(
            binaryPath,
            process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n",
          );
          yield* fileSystem.chmod(binaryPath, 0o755);
          const spawned: string[] = [];

          const status = yield* checkCodexProviderStatus(disabledCodexSettings, undefined, {
            PATH: binaryDir,
            PATHEXT: ".COM;.EXE;.BAT;.CMD",
          }).pipe(
            Effect.provide(
              mockCommandSpawnerLayer((command) => {
                spawned.push(command);
                return { stdout: "", stderr: "", code: 0 };
              }),
            ),
          );
          assert.strictEqual(status.enabled, false);
          assert.strictEqual(status.status, "disabled");
          assert.strictEqual(status.installed, false);
          assert.strictEqual(status.message, "Codex is disabled in Threadlines settings.");
          // Found on the instance's PATH by looking at the disk, not by running it.
          assert.deepStrictEqual(status.detection, { status: "found", path: binaryPath });
          assert.deepStrictEqual(spawned, []);
        }),
      );
    });

    // ── checkOpenCodeProviderStatus tests ────────────────────────

    describe("checkOpenCodeProviderStatus", () => {
      it.effect("looks for a turned-off OpenCode on disk without starting its server", () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-opencode-disabled-",
          });
          // Only OpenCode's installer folder holds the binary; PATH has none.
          const installerBinary = path.join(
            home,
            ".opencode",
            "bin",
            process.platform === "win32" ? "opencode.exe" : "opencode",
          );
          yield* fileSystem.makeDirectory(path.dirname(installerBinary), { recursive: true });
          yield* fileSystem.writeFileString(installerBinary, "");
          const spawned: string[] = [];
          const unusedManager: OpenCodeServerManagerShape = {
            server: Effect.die("A turned-off OpenCode must not start its server"),
            lease: Effect.die("A turned-off OpenCode must not lease its server"),
            retire: Effect.die("A turned-off OpenCode must not retire its server"),
            withServer: () => Effect.die("A turned-off OpenCode must not use its server"),
            signals: Stream.empty,
            running: Effect.succeed(undefined),
          };
          const check = (settings: Partial<OpenCodeSettings>) =>
            checkOpenCodeProviderStatus({
              settings: decodeOpenCodeSettings({ ...settings, enabled: false }),
              manager: unusedManager,
              cwd: home,
              environment: { PATH: "", HOME: home },
              canMoveToOpenCodeTwo: false,
            }).pipe(
              Effect.provide(
                mockCommandSpawnerLayer((command) => {
                  spawned.push(command);
                  return { stdout: "", stderr: "", code: 0 };
                }),
              ),
            );

          const local = yield* check({});
          assert.strictEqual(local.status, "disabled");
          assert.deepStrictEqual(local.detection, { status: "found", path: installerBinary });
          // A configured server replaces the binary, and checking it means connecting.
          const external = yield* check({ serverUrl: "http://127.0.0.1:4096" });
          assert.deepStrictEqual(external.detection, {
            status: "unknown",
            reason: "Uses the OpenCode server at http://127.0.0.1:4096. Turn it on to check.",
          });
          assert.deepStrictEqual(spawned, []);
        }),
      );
    });

    describe("checkOpenCodeProviderStatus for a CLI that cannot start", () => {
      it.effect("says so when `opencode --version` dies instead of answering", () =>
        Effect.gen(function* () {
          const status = yield* checkOpenCodeProviderStatus({
            settings: decodeOpenCodeSettings({ enabled: true }),
            manager: {
              server: Effect.die("A broken OpenCode must not start its server"),
              lease: Effect.die("A broken OpenCode must not lease its server"),
              retire: Effect.die("A broken OpenCode must not retire its server"),
              withServer: () => Effect.die("A broken OpenCode must not use its server"),
              signals: Stream.empty,
              running: Effect.succeed(undefined),
            },
            cwd: process.cwd(),
            environment: { PATH: "" },
            canMoveToOpenCodeTwo: false,
          }).pipe(
            Effect.provide(
              mockCommandSpawnerLayer(() => ({
                stdout: "",
                // The last line reads like a version; the exit code says it is not one.
                stderr:
                  "Error: Cannot find module '@opencode/cli-darwin-arm64'\n    at require\n\nNode.js v22.23.4",
                code: 1,
              })),
            ),
          );
          assert.strictEqual(status.installed, true);
          assert.strictEqual(status.runnable, false);
          assert.strictEqual(
            status.message,
            "OpenCode is installed but cannot start. Cannot find module '@opencode/cli-darwin-arm64'",
          );
        }),
      );
    });

    describe("OpenCode model catalog and usage limits", () => {
      it.effect(
        "enriches models with default marker, pricing/context meta, free chip, and filters disabled/deprecated",
        () =>
          Effect.gen(function* () {
            const fakeClient = {
              model: {
                list: async () => ({
                  data: [
                    {
                      id: "claude-sonnet-4",
                      providerID: "anthropic",
                      name: "Claude Sonnet 4",
                      enabled: true,
                      status: "active",
                      limit: { context: 200_000, output: 16_000 },
                      cost: [{ input: 3, output: 15, cache: { read: 0.3, write: 3.75 } }],
                      capabilities: { tools: true, input: ["text", "image", "pdf"], output: [] },
                      variants: [{ id: "high" }],
                    },
                    {
                      id: "zen-free",
                      providerID: "opencode",
                      name: "Zen Free",
                      enabled: true,
                      status: "active",
                      limit: { context: 131_072, output: 8_192 },
                      cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
                      capabilities: { tools: true, input: ["text"], output: ["text"] },
                      variants: [],
                    },
                    // Without a price, it's no sign that an account is connected.
                    {
                      id: "zen-unpriced",
                      providerID: "opencode",
                      name: "Zen Unpriced",
                      enabled: true,
                      status: "active",
                      limit: { context: 131_072, output: 8_192 },
                      cost: [],
                      variants: [],
                    },
                    {
                      id: "old-model",
                      providerID: "anthropic",
                      name: "Deprecated Model",
                      enabled: true,
                      status: "deprecated",
                      limit: { context: 100_000, output: 4_000 },
                      cost: [{ input: 1, output: 2, cache: { read: 0, write: 0 } }],
                      variants: [],
                    },
                    {
                      id: "disabled-model",
                      providerID: "openai",
                      name: "Disabled Model",
                      enabled: false,
                      status: "active",
                      limit: { context: 128_000, output: 4_000 },
                      cost: [{ input: 2, output: 8, cache: { read: 0, write: 0 } }],
                      variants: [],
                    },
                    {
                      id: "whisper-1",
                      providerID: "openai",
                      name: "Whisper Transcription",
                      type: "transcription",
                      enabled: true,
                      status: "active",
                      limit: { context: 0, output: 0 },
                      cost: [{ input: 0, output: 0 }],
                      variants: [],
                    },
                    {
                      id: "gpt-realtime",
                      providerID: "openai",
                      name: "GPT Realtime",
                      type: "realtime",
                      enabled: true,
                      status: "active",
                      limit: { context: 128_000, output: 4_096 },
                      cost: [{ input: 5, output: 20 }],
                      variants: [],
                    },
                  ],
                }),
                default: async () => ({
                  data: { id: "claude-sonnet-4", providerID: "anthropic" },
                }),
              },
              provider: {
                list: async () => ({
                  data: [
                    { id: "anthropic", name: "Anthropic" },
                    { id: "opencode", name: "OpenCode Zen" },
                    { id: "openai", name: "OpenAI" },
                  ],
                }),
              },
              command: { list: async () => ({ data: [] }) },
              skill: { list: async () => ({ data: [] }) },
              experimental: {
                usage: {
                  limits: async () => ({ data: null }),
                },
              },
            } as unknown as OpenCodeClient;

            const catalog = yield* loadOpenCodeCatalog(
              fakeClient,
              "/tmp/project",
              "2026-05-01T12:00:00.000Z",
            );
            assert.deepStrictEqual(
              catalog.models.map((model) => model.slug),
              ["anthropic/claude-sonnet-4", "opencode/zen-free", "opencode/zen-unpriced"],
            );
            assert.deepStrictEqual([...catalog.excludedNonChatSlugs].toSorted(), [
              "openai/gpt-realtime",
              "openai/whisper-1",
            ]);
            assert.deepStrictEqual(catalog.connectedProviders, ["Anthropic", "OpenAI"]);
            const sonnet = catalog.models.find(
              (model) => model.slug === "anthropic/claude-sonnet-4",
            );
            assert.strictEqual(sonnet?.isDefault, true);
            assert.strictEqual(sonnet?.metaLabel, "200K ctx · $3/M in · $15/M out");
            assert.strictEqual(sonnet?.promoLabel, undefined);

            const zen = catalog.models.find((model) => model.slug === "opencode/zen-free");
            assert.strictEqual(zen?.isDefault, undefined);
            assert.strictEqual(zen?.metaLabel, "128K ctx");
            assert.strictEqual(zen?.promoLabel, "Free");

            // What each model takes, and nothing for one OpenCode doesn't say it about.
            assert.deepStrictEqual(
              catalog.models.map((model) => model.capabilities?.inputModalities),
              [["text", "image"], ["text"], undefined],
            );

            // Non-Zen zero-cost model (e.g. local Ollama) omits the "Free" promo chip.
            assert.deepStrictEqual(
              openCodeModelMeta({
                providerID: "ollama",
                limit: { context: 1_000_000 },
                cost: [{ input: 0, output: 0 }],
              }),
              { metaLabel: "1M ctx" },
            );
          }),
      );

      const priced = (input: number, output: number, tier?: string) => ({
        input,
        output,
        ...(tier ? { tier } : {}),
      });
      // Each row: a model, and how it's marked. Each use of a billed one is charged to the OpenCode account.
      for (const { model, providerID, cost, marks } of [
        {
          model: "a paid Zen model",
          providerID: "opencode",
          cost: [priced(0.5, 2)],
          marks: { billedPerUse: true },
        },
        {
          model: "a Zen model that is free only for short prompts",
          providerID: "opencode",
          cost: [priced(0, 0), priced(0, 4, "long")],
          marks: { billedPerUse: true },
        },
        {
          model: "a Zen model that charges only for its cache",
          providerID: "opencode",
          cost: [{ ...priced(0, 0), cache: { read: 0.1, write: 0 } }],
          marks: { billedPerUse: true },
        },
        {
          model: "a Zen model without a listed price",
          providerID: "opencode",
          cost: [],
          marks: { billedPerUse: true },
        },
        {
          model: "a free Zen model",
          providerID: "opencode",
          cost: [priced(0, 0)],
          marks: { promoLabel: "Free" },
        },
        {
          model: "another provider's model",
          providerID: "anthropic",
          cost: [priced(3, 15)],
          marks: {},
        },
      ] as const) {
        it.effect(`says whether ${model} is free or billed per use`, () =>
          Effect.sync(() => {
            const { metaLabel: _, ...marked } = openCodeModelMeta({ providerID, cost });

            assert.deepStrictEqual(marked, marks);
          }),
        );
      }

      it.effect("marks the typed-in models Zen may charge for", () =>
        Effect.gen(function* () {
          const customModels = ["opencode/typed-in", "no-provider", "anthropic/typed-in"];

          const { models } = yield* makePendingOpenCodeProvider(
            decodeOpenCodeSettings({ customModels }),
          );

          assert.deepStrictEqual(
            models.filter(({ billedPerUse }) => billedPerUse).map(({ slug }) => slug),
            ["opencode/typed-in", "no-provider"],
          );
        }),
      );

      it.effect("leaves the mark off a free model OpenCode lists", () =>
        Effect.sync(() => {
          const listed = {
            slug: "opencode/listed-free",
            name: "Listed",
            isCustom: false,
            capabilities: null,
          };

          assert.deepStrictEqual(withUnknownZenPrice(listed), listed);
        }),
      );

      it.effect("maps OpenCode Go windows and Console budgets onto accountUsage", () =>
        Effect.sync(() => {
          const checkedAt = "2026-05-01T12:00:00.000Z";
          const usage = openCodeAccountUsage(
            {
              workspace: { id: "ws_1", name: "Team", usageURL: "https://opencode.ai/usage" },
              go: {
                rolling: { percent: 42.4, limited: false, resetsAt: 1_777_650_000_000 },
                weekly: { percent: 99.7, limited: false, resetsAt: 1_778_000_000_000 },
                monthly: { percent: 100, limited: true, resetsAt: 1_780_000_000_000 },
              },
              budgets: [
                {
                  id: "b_all",
                  limit: 50,
                  spent: 12.5,
                  coverage: "all",
                  resetsAt: 1_780_000_000_000,
                },
                {
                  id: "b_model",
                  limit: 20,
                  spent: 20,
                  coverage: "models",
                  models: [{ name: "Claude Opus" }],
                  resetsAt: 1_780_000_000_000,
                },
              ],
            },
            checkedAt,
          );
          assert.strictEqual(usage?.source, "grok-billing");
          assert.strictEqual(usage?.primaryLimitId, "opencode");
          const limit = usage?.limits[0];
          assert.strictEqual(limit?.limitName, "OpenCode Go (Team)");
          assert.strictEqual(limit?.planType, "Go");
          assert.strictEqual(limit?.rateLimitReachedType, "monthly");
          assert.deepStrictEqual(limit?.primary, {
            usedPercent: 42,
            remainingPercent: 58,
            resetsAt: 1_777_650_000,
            windowDurationMins: 300,
            checkedAt,
          });
          // 99.7% without `limited: true` caps at 99% so it never says "limit reached" prematurely.
          assert.deepStrictEqual(limit?.secondary, {
            usedPercent: 99,
            remainingPercent: 1,
            resetsAt: 1_778_000_000,
            windowDurationMins: 10_080,
            checkedAt,
          });
          assert.deepStrictEqual(limit?.individualLimit, {
            limit: "$50.00",
            used: "$12.50",
            remainingPercent: 75,
            resetsAt: 1_780_000_000,
          });
          assert.strictEqual(limit?.scoped?.length, 2);
          assert.strictEqual(limit?.scoped?.[0]?.scopeLabel, "Monthly");
          assert.strictEqual(limit?.scoped?.[0]?.usedPercent, 100);
          assert.strictEqual(limit?.scoped?.[1]?.scopeLabel, "Claude Opus");
          assert.strictEqual(limit?.scoped?.[1]?.severity, "warning");

          assert.strictEqual(openCodeAccountUsage(null, checkedAt), undefined);
          assert.strictEqual(openCodeAccountUsage({ budgets: [] }, checkedAt), undefined);

          // Monthly Go exhaustion and all-model budget exhaustion both expose reset times.
          const nowMs = Date.parse(checkedAt);
          assert.deepStrictEqual(openCodeUsageLimitFromAccountUsage(usage, nowMs), {
            resetsAt: new Date(1_780_000_000_000).toISOString(),
          });
          const budgetExhausted = openCodeAccountUsage(
            {
              budgets: [
                {
                  id: "b_all",
                  limit: 25,
                  spent: 25,
                  coverage: "all",
                  resetsAt: 1_781_000_000_000,
                },
              ],
            },
            checkedAt,
          );
          assert.deepStrictEqual(openCodeUsageLimitFromAccountUsage(budgetExhausted, nowMs), {
            resetsAt: new Date(1_781_000_000_000).toISOString(),
          });
        }),
      );
    });

    // ── checkClaudeProviderStatus tests ──────────────────────────

    describe("checkClaudeProviderStatus", () => {
      it.effect("only looks on disk for claude while the provider is turned off", () =>
        Effect.gen(function* () {
          const spawned: string[] = [];
          const status = yield* checkClaudeProviderStatus(
            { ...defaultClaudeSettings, enabled: false },
            () => Effect.die("A turned-off provider must not probe Claude capabilities"),
            { PATH: "" },
          ).pipe(
            Effect.provide(
              mockCommandSpawnerLayer((command) => {
                spawned.push(command);
                return { stdout: "", stderr: "", code: 0 };
              }),
            ),
          );
          assert.strictEqual(status.status, "disabled");
          assert.strictEqual(status.message, "Claude is disabled in Threadlines settings.");
          assert.deepStrictEqual(status.detection, { status: "notFound" });
          assert.deepStrictEqual(spawned, []);
        }),
      );

      it.effect("does not treat a fresh Claude model catalog as configured credentials", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities({ tokenSource: "none" }),
            {},
            () => Effect.die("Signed-out accounts must not probe subscription usage"),
          );
          assert.strictEqual(status.installed, true);
          assert.strictEqual(status.version, "2.1.261");
          assert.strictEqual(status.status, "warning");
          assert.strictEqual(status.auth.status, "unauthenticated");
          assert.strictEqual(status.auth.capabilities, undefined);
          assert.strictEqual(status.accountUsage, undefined);
          assert.strictEqual(
            status.message,
            "Claude is not signed in. Run `claude auth login` to sign in.",
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.261\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return {
                  stdout: JSON.stringify({
                    loggedIn: false,
                    authMethod: "none",
                    apiProvider: "firstParty",
                    analyticsDisabled: false,
                    projectsDirectory: "C:\\Users\\threadlines\\.claude\\projects",
                  }),
                  stderr: "",
                  code: 1,
                };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("waits for a slow computer to say whether Claude is signed in", () =>
        Effect.gen(function* () {
          const check = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities({ tokenSource: "none" }),
            {},
          ).pipe(
            Effect.provide(
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make((command) => {
                  const { args } = command as unknown as { args: ReadonlyArray<string> };
                  return args.includes("--version")
                    ? Effect.succeed(mockHandle({ stdout: "2.1.289\n", stderr: "", code: 0 }))
                    : Effect.succeed(
                        mockHandle({
                          stdout: JSON.stringify({ loggedIn: false }),
                          stderr: "",
                          code: 1,
                        }),
                      ).pipe(Effect.delay("12 seconds"));
                }),
              ),
            ),
            Effect.forkChild({ startImmediately: true }),
          );
          yield* TestClock.adjust("12 seconds");
          assert.strictEqual((yield* Fiber.join(check)).auth.status, "unauthenticated");
        }),
      );

      it.effect("returns ready when claude is installed and authenticated", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          );
          assert.strictEqual(status.status, "ready");
          assert.strictEqual(status.installed, true);
          assert.strictEqual(status.auth.status, "authenticated");
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return {
                  stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n',
                  stderr: "",
                  code: 0,
                };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("returns a recoverable warning when the Claude CLI version check times out", () =>
        Effect.gen(function* () {
          const killCalls = yield* Ref.make(0);
          const statusFiber = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          ).pipe(Effect.provide(hangingScopedSpawnerLayer(killCalls)), Effect.forkChild);

          yield* Effect.yieldNow;
          yield* TestClock.adjust("31 seconds");
          yield* Effect.yieldNow;

          const status = yield* Fiber.join(statusFiber);
          assert.strictEqual(status.status, "warning");
          assert.strictEqual(status.statusReason, "provider_probe_timeout");
          assert.strictEqual(status.installed, true);
          assert.strictEqual(status.auth.status, "unknown");
          assert.strictEqual(
            status.message,
            "Claude status check timed out after 30 seconds. Existing sessions may still work; Threadlines will retry in the background.",
          );
          assert.strictEqual(yield* Ref.get(killCalls), 1);
        }),
      );

      it.effect("names the installed Claude Code's goal length limit", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities({ subscriptionType: "pro" }),
          );
          assert.strictEqual(status.goalCapabilities?.maxObjectiveChars, 8_000);
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.354\n", stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("attaches subscription account usage from the usage resolver", () =>
        Effect.gen(function* () {
          const usage: ServerProviderAccountUsage = {
            source: "claude-oauth-usage",
            checkedAt: "2026-06-10T00:00:00.000Z",
            primaryLimitId: "claude",
            limits: [
              {
                limitId: "claude",
                primary: {
                  usedPercent: 31,
                  remainingPercent: 69,
                  windowDurationMins: 300,
                },
              },
            ],
          };
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities({ subscriptionType: "pro" }),
            process.env,
            () => Effect.succeed({ _tag: "Fresh" as const, usage }),
          );
          assert.strictEqual(status.status, "ready");
          assert.deepStrictEqual(status.accountUsage, usage);
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.170\n", stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("attaches machine-scoped Claude token history without subscription usage", () =>
        Effect.gen(function* () {
          const tokenUsage = {
            checkedAt: "2026-08-12T12:00:00.000Z",
            scope: "local" as const,
            coverageStartDate: "2025-08-12",
            coverageEndDate: "2026-08-12",
            completeLifetimeHistory: false,
            dailyBuckets: [{ startDate: "2026-08-11", tokens: 4200 }],
            summary: { lifetimeTokens: 4200, peakDailyTokens: 4200 },
          };
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities({ subscriptionType: "pro" }),
            process.env,
            undefined,
            undefined,
            () => Effect.succeed(tokenUsage),
          );

          assert.deepStrictEqual(status.accountUsage, {
            source: "claude-oauth-usage",
            checkedAt: tokenUsage.checkedAt,
            limits: [],
            tokenUsage,
          });
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              if (args.join(" ") === "--version") {
                return { stdout: "2.1.228\n", stderr: "", code: 0 };
              }
              throw new Error(`Unexpected args: ${args.join(" ")}`);
            }),
          ),
        ),
      );

      it("normalizes Claude's local stats cache into daily token buckets", () => {
        assert.deepStrictEqual(
          parseClaudeStatsTokenUsage({
            version: 5,
            dailyModelTokensVersion: 6,
            lastComputedDate: "2026-08-11",
            firstSessionDate: "2025-12-03T09:30:00.000Z",
            dailyModelTokens: [
              {
                date: "2026-08-10",
                tokensByModel: { "claude-opus-4-6": 1200, "claude-sonnet-4-6": 800 },
              },
              { date: "invalid", tokensByModel: { "claude-opus-4-6": 999 } },
              { date: "2026-08-11", tokensByModel: { "claude-opus-4-6": 3000 } },
            ],
            modelUsage: {
              "claude-opus-4-6": {
                inputTokens: 100,
                outputTokens: 200,
                cacheReadInputTokens: 300,
                cacheCreationInputTokens: 400,
              },
            },
            totalSessions: 4,
            totalMessages: 12,
          }),
          {
            dailyBuckets: [
              { startDate: "2026-08-10", tokens: 2000 },
              { startDate: "2026-08-11", tokens: 3000 },
            ],
            firstSessionDate: "2025-12-03",
            lastComputedDate: "2026-08-11",
            lifetimeTokens: 1000,
          },
        );
        // An older cache counted responses more than once. Its dates still hold.
        assert.deepStrictEqual(
          parseClaudeStatsTokenUsage({
            version: 5,
            lastComputedDate: "2026-08-11",
            dailyModelTokens: [{ date: "2026-08-10", tokensByModel: { "claude-opus-4-6": 6000 } }],
            modelUsage: { "claude-opus-4-6": { inputTokens: 6000 } },
          }),
          {
            dailyBuckets: [],
            lastComputedDate: "2026-08-11",
            overcountedBuckets: [{ startDate: "2026-08-10", tokens: 6000 }],
          },
        );
      });

      it.effect("falls back to the configured Claude home's local transcripts", () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const homePath = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "threadlines-claude-history-",
          });
          const projectDir = path.join(homePath, ".claude", "projects", "project");
          yield* fileSystem.makeDirectory(projectDir, { recursive: true });
          const now = new Date();
          yield* TestClock.setTime(now.getTime());
          const today = now.toISOString().slice(0, 10);
          yield* fileSystem.writeFileString(
            path.join(projectDir, "session.jsonl"),
            `${JSON.stringify({
              type: "assistant",
              timestamp: now.toISOString(),
              sessionId: "session-1",
              requestId: "request-1",
              message: {
                id: "message-1",
                model: "claude-opus-4-6",
                usage: {
                  input_tokens: 100,
                  output_tokens: 50,
                  cache_read_input_tokens: 25,
                  cache_creation_input_tokens: 10,
                },
              },
            })}\n`,
          );

          const readHistory = yield* makeClaudeTokenUsageHistoryReader(
            { homePath, accountFolder: "" },
            {},
          );
          const history = yield* readHistory;

          assert.strictEqual(history?.scope, "local");
          assert.strictEqual(history?.coverageEndDate, today);
          assert.deepStrictEqual(history?.dailyBuckets, [{ startDate: today, tokens: 185 }]);
          assert.strictEqual(history?.summary.lifetimeTokens, 185);
          assert.strictEqual(history?.summary.peakDailyTokens, 185);
        }),
      );

      it.effect("keeps days whose Claude transcripts were deleted", () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const homePath = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "threadlines-claude-history-",
          });
          const stateDir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "threadlines-state-",
          });
          const projectDir = path.join(homePath, ".claude", "projects", "project");
          yield* fileSystem.makeDirectory(projectDir, { recursive: true });
          const now = new Date();
          yield* TestClock.setTime(now.getTime());
          const today = now.toISOString().slice(0, 10);
          const oldDay = new Date(now.getTime() - 60 * 86_400_000);
          const writeTranscript = (name: string, at: Date, tokens: number) =>
            fileSystem.writeFileString(
              path.join(projectDir, `${name}.jsonl`),
              `${JSON.stringify({
                type: "assistant",
                timestamp: at.toISOString(),
                sessionId: name,
                requestId: `request-${name}`,
                message: {
                  id: `message-${name}`,
                  model: "claude-opus-4-6",
                  usage: { input_tokens: tokens, output_tokens: 0 },
                },
              })}\n`,
            );
          yield* writeTranscript("old", oldDay, 700);
          yield* writeTranscript("new", now, 30);
          const settings = { homePath, accountFolder: "" };
          // Two readers of one folder: two instances, or one replaced by a settings change.
          const readA = yield* makeClaudeTokenUsageHistoryReader(settings, {}, { stateDir });
          const readB = yield* makeClaudeTokenUsageHistoryReader(settings, {}, { stateDir });

          const first = yield* readA;
          assert.deepStrictEqual(first?.dailyBuckets, [
            { startDate: oldDay.toISOString().slice(0, 10), tokens: 700 },
            { startDate: today, tokens: 30 },
          ]);

          // Claude Code's cleanup deletes the old transcript before the other reader runs.
          yield* fileSystem.remove(path.join(projectDir, "old.jsonl"));
          yield* writeTranscript("newer", now, 5);
          const second = yield* readB;
          assert.deepStrictEqual(second?.dailyBuckets, [
            { startDate: oldDay.toISOString().slice(0, 10), tokens: 700 },
            { startDate: today, tokens: 35 },
          ]);

          assert.strictEqual(second?.summary.lifetimeTokens, 735);

          // What a restarted server reads back.
          const historyDir = path.join(stateDir, "provider-token-history");
          const historyFiles = yield* fileSystem.readDirectory(historyDir);
          assert.strictEqual(historyFiles.length, 1);
          const saved = JSON.parse(
            yield* fileSystem.readFileString(path.join(historyDir, historyFiles[0] ?? "")),
          ) as { readonly days: Record<string, number> };
          assert.deepStrictEqual(saved.days, {
            [oldDay.toISOString().slice(0, 10)]: 700,
            [today]: 35,
          });
        }),
      );

      it.effect("reports only the days Claude Code still keeps as known", () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const homePath = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "threadlines-claude-history-",
          });
          const stateDir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "threadlines-state-",
          });
          const claudeDir = path.join(homePath, ".claude");
          yield* fileSystem.makeDirectory(path.join(claudeDir, "projects", "project"), {
            recursive: true,
          });
          // Raised after Claude Code already deleted files under the default 30.
          yield* fileSystem.writeFileString(
            path.join(claudeDir, "settings.json"),
            JSON.stringify({ cleanupPeriodDays: 365 }),
          );
          const startMs = Date.now();
          const dayKey = (offsetDays: number) =>
            new Date(startMs + offsetDays * 86_400_000).toISOString().slice(0, 10);
          const read = Effect.gen(function* () {
            const reader = yield* makeClaudeTokenUsageHistoryReader(
              { homePath, accountFolder: "" },
              {},
              { stateDir },
            );
            return yield* reader;
          });

          yield* TestClock.setTime(startMs);
          const first = yield* read;
          assert.strictEqual(first?.coverageStartDate, dayKey(-29));
          assert.strictEqual(first?.coverageEndDate, dayKey(0));
          // Saved for a restarted server, not only held in this process.
          const historyDir = path.join(stateDir, "provider-token-history");
          const [historyFile] = yield* fileSystem.readDirectory(historyDir);
          const saved = JSON.parse(
            yield* fileSystem.readFileString(path.join(historyDir, historyFile ?? "")),
          ) as { readonly completeFrom?: string; readonly completeThrough?: string };
          assert.strictEqual(saved.completeFrom, dayKey(-29));
          assert.strictEqual(saved.completeThrough, dayKey(0));

          // Read again ten days later, after a restart: still known from the first day.
          yield* TestClock.setTime(startMs + 10 * 86_400_000);
          assert.strictEqual((yield* read)?.coverageStartDate, dayKey(-29));

          // Forty days without a read: files may have gone in between, so it starts over.
          yield* TestClock.setTime(startMs + 50 * 86_400_000);
          assert.strictEqual((yield* read)?.coverageStartDate, dayKey(21));
        }),
      );

      it.effect("does not request account usage for API key auth", () =>
        Effect.gen(function* () {
          let usageRequested = false;
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities({ tokenSource: "apiKey" }),
            process.env,
            () =>
              Effect.sync(() => {
                usageRequested = true;
                return { _tag: "Unavailable" as const, reason: "unreachable" as const };
              }),
          );
          assert.strictEqual(status.status, "ready");
          assert.strictEqual(status.accountUsage, undefined);
          assert.strictEqual(usageRequested, false);
          assert.deepStrictEqual(status.auth.capabilities, {
            chat: {
              status: "configured",
              detail: "Sign-in found; verified on the next chat.",
            },
            usage: {
              status: "unavailable",
              detail: "Subscription usage is unavailable with an API key.",
            },
          });
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.170\n", stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("labels Claude long-lived token auth", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
            { [CLAUDE_CODE_OAUTH_TOKEN_ENV]: "sk-ant-oat01-test" },
          );
          assert.strictEqual(status.status, "ready");
          assert.strictEqual(status.auth.status, "authenticated");
          assert.strictEqual(status.auth.type, "longLivedOAuthToken");
          assert.strictEqual(status.auth.label, "Chat-only token");
          assert.strictEqual(status.auth.capabilities?.chat?.status, "configured");
          assert.strictEqual(status.auth.capabilities?.usage?.status, "unavailable");
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.197\n", stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("attaches Claude usage auth email for long-lived token auth", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
            { [CLAUDE_CODE_OAUTH_TOKEN_ENV]: "sk-ant-oat01-test" },
            undefined,
            () => Effect.succeed("usage@example.com"),
          );
          assert.strictEqual(status.status, "ready");
          assert.strictEqual(status.auth.status, "authenticated");
          assert.strictEqual(status.auth.type, "longLivedOAuthToken");
          assert.strictEqual(status.auth.usageEmail, "usage@example.com");
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.197\n", stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("attaches account usage for Claude long-lived token auth", () =>
        Effect.gen(function* () {
          const usage: ServerProviderAccountUsage = {
            source: "claude-oauth-usage",
            checkedAt: "2026-06-10T00:00:00.000Z",
            primaryLimitId: "claude",
            limits: [
              {
                limitId: "claude",
                primary: {
                  usedPercent: 42,
                  remainingPercent: 58,
                  windowDurationMins: 300,
                },
              },
            ],
          };
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
            { [CLAUDE_CODE_OAUTH_TOKEN_ENV]: "sk-ant-oat01-test" },
            () => Effect.succeed({ _tag: "Fresh" as const, usage }),
          );
          assert.strictEqual(status.status, "ready");
          assert.strictEqual(status.auth.status, "authenticated");
          assert.strictEqual(status.auth.type, "longLivedOAuthToken");
          assert.deepStrictEqual(status.accountUsage, usage);
          assert.strictEqual(status.auth.capabilities?.chat?.status, "configured");
          assert.strictEqual(status.auth.capabilities?.usage?.status, "verified");
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.197\n", stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("keeps the last usage reading and says why when a check has no numbers", () =>
        Effect.gen(function* () {
          const reading: ServerProviderAccountUsage = {
            source: "claude-oauth-usage",
            checkedAt: "2026-06-10T15:00:00.000Z",
            primaryLimitId: "claude",
            limits: [
              {
                limitId: "claude",
                primary: {
                  usedPercent: 31,
                  remainingPercent: 69,
                  windowDurationMins: 300,
                  checkedAt: "2026-06-10T15:00:00.000Z",
                },
              },
            ],
          };
          const check = (usageCheck: ClaudeUsageCheck) =>
            checkClaudeProviderStatus(
              defaultClaudeSettings,
              claudeCapabilities(),
              { [CLAUDE_CODE_OAUTH_TOKEN_ENV]: "sk-ant-oat01-test" },
              () => Effect.succeed(usageCheck),
              () => Effect.succeed("usage@example.com"),
            ).pipe(
              Effect.map(
                (draft) =>
                  ({
                    ...draft,
                    instanceId: ProviderInstanceId.make("claudeAgent"),
                    driver: ProviderDriverKind.make("claudeAgent"),
                  }) satisfies ServerProvider,
              ),
            );
          const fresh = yield* check({ _tag: "Fresh", usage: reading });

          // A rate limit: same numbers, and the check says what went wrong.
          const rateLimited = carryClaudeUsageAcrossChecks(
            fresh,
            yield* check({ _tag: "Unavailable", reason: "rate_limited" }),
          );
          assert.deepStrictEqual(rateLimited.accountUsage?.limits, reading.limits);
          assert.strictEqual(rateLimited.auth.capabilities?.usage?.status, "unavailable");
          assert.strictEqual(rateLimited.auth.capabilities?.usage?.reason, "rate_limited");

          // Signed out of the normal sign-in: chat stays ready, numbers stay.
          const signedOut = carryClaudeUsageAcrossChecks(
            rateLimited,
            yield* check({ _tag: "Unavailable", reason: "signed_out" }),
          );
          assert.strictEqual(signedOut.status, "ready");
          assert.strictEqual(signedOut.auth.capabilities?.usage?.reason, "signed_out");
          assert.deepStrictEqual(signedOut.accountUsage?.limits, reading.limits);
          // The kept numbers stay tied to the account they were read for.
          assert.strictEqual(signedOut.auth.usageEmail, "usage@example.com");

          // Another account's sign-in must not inherit these numbers.
          const otherAccount = yield* check({ _tag: "Unavailable", reason: "unreachable" });
          const asOtherAccount = {
            ...otherAccount,
            auth: { ...otherAccount.auth, usageEmail: "other@example.com" },
          };
          assert.strictEqual(
            carryClaudeUsageAcrossChecks(fresh, asOtherAccount).accountUsage,
            undefined,
          );

          // A check that learned no account (a probe that timed out) keeps the
          // numbers tied to their owner, so the next account still cannot inherit them.
          const { usageEmail: _usageEmail, ...unknownAuth } = otherAccount.auth;
          const afterTimeout = carryClaudeUsageAcrossChecks(fresh, {
            ...otherAccount,
            auth: { ...unknownAuth, status: "unknown" },
          });
          assert.deepStrictEqual(afterTimeout.accountUsage?.limits, reading.limits);
          assert.strictEqual(afterTimeout.auth.usageEmail, "usage@example.com");
          assert.strictEqual(
            carryClaudeUsageAcrossChecks(afterTimeout, asOtherAccount).accountUsage,
            undefined,
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.289\n", stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("keeps the token calendar on screen from startup through the first check", () =>
        Effect.gen(function* () {
          const identity = {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: ProviderDriverKind.make("claudeAgent"),
          };
          const tokenUsage = {
            checkedAt: "2026-06-10T15:00:00.000Z",
            scope: "local",
            coverageStartDate: "2026-05-12",
            coverageEndDate: "2026-06-10",
            dailyBuckets: [{ startDate: "2026-06-09", tokens: 4200 }],
            summary: { lifetimeTokens: 4200, peakDailyTokens: 4200 },
          } as const;
          const check = checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
            { [CLAUDE_CODE_OAUTH_TOKEN_ENV]: "sk-ant-oat01-test" },
            () => Effect.succeed({ _tag: "Unavailable", reason: "unreachable" } as const),
            () => Effect.succeed("usage@example.com"),
          ).pipe(Effect.map((draft) => ({ ...draft, ...identity }) satisfies ServerProvider));
          // What the last run saved: the calendar, and no subscription meters.
          const lastRun = yield* check;
          const saved: ServerProvider = {
            ...lastRun,
            accountUsage: {
              source: "claude-oauth-usage",
              checkedAt: tokenUsage.checkedAt,
              limits: [],
              tokenUsage,
            },
          };

          // The server starts: the first snapshot is a pending one seeded from the save.
          const pendingDraft = {
            ...(yield* makePendingClaudeProvider(defaultClaudeSettings)),
            ...identity,
          };
          const pending = seedClaudeProviderUsage(pendingDraft, saved);
          const atStartup = mergeProviderSnapshot(saved, pending);
          assert.deepStrictEqual(atStartup.accountUsage?.tokenUsage, tokenUsage);

          // The first check reads meters but its calendar read came back partial.
          const firstCheck = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
            { [CLAUDE_CODE_OAUTH_TOKEN_ENV]: "sk-ant-oat01-test" },
            () =>
              Effect.succeed({
                _tag: "Fresh",
                usage: {
                  source: "claude-oauth-usage",
                  checkedAt: "2026-06-11T09:00:00.000Z",
                  limits: [],
                },
              } as const),
            () => Effect.succeed("usage@example.com"),
          ).pipe(Effect.map((draft) => ({ ...draft, ...identity }) satisfies ServerProvider));
          const afterCheck = mergeProviderSnapshot(
            atStartup,
            carryClaudeUsageAcrossChecks(atStartup, firstCheck),
          );
          assert.deepStrictEqual(afterCheck.accountUsage?.tokenUsage, tokenUsage);

          // An API key reads the calendar too, so its restart keeps it.
          const onApiKey = { ...saved, auth: { ...saved.auth, type: "apiKey" } };
          assert.deepStrictEqual(
            seedClaudeProviderUsage(pendingDraft, onApiKey).accountUsage?.tokenUsage,
            tokenUsage,
          );

          // An account folder that shares the main history reads no calendar, so
          // one saved before it became one doesn't carry over.
          const noCalendar = { keepsTokenCalendar: false } as const;
          const sharedPending = seedClaudeProviderUsage(pendingDraft, saved, noCalendar);
          assert.strictEqual(sharedPending.accountUsage?.tokenUsage, undefined);
          assert.strictEqual(
            carryClaudeUsageAcrossChecks(atStartup, firstCheck, noCalendar).accountUsage
              ?.tokenUsage,
            undefined,
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.289\n", stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("does not run claude auth status while a sign-in renewal is due", () =>
        Effect.gen(function* () {
          const commands: string[] = [];
          const check = (renewalDue: boolean) =>
            checkClaudeProviderStatus(
              defaultClaudeSettings,
              // The probe gave no account fields, so sign-in has to be asked.
              claudeCapabilities({ tokenSource: "none" }),
              {},
              undefined,
              undefined,
              undefined,
              () => Effect.succeed(renewalDue),
            ).pipe(
              Effect.provide(
                mockSpawnerLayer((args) => {
                  const joined = args.join(" ");
                  commands.push(joined);
                  if (joined === "--version") return { stdout: "2.1.289\n", stderr: "", code: 0 };
                  return { stdout: JSON.stringify({ loggedIn: false }), stderr: "", code: 1 };
                }),
              ),
            );

          // `auth status` starts the renewal and exits without waiting for it.
          const whileDue = yield* check(true);
          assert.deepStrictEqual(commands, ["--version"]);
          assert.strictEqual(whileDue.auth.status, "unknown");

          const afterwards = yield* check(false);
          assert.deepStrictEqual(commands, ["--version", "--version", "auth status"]);
          assert.strictEqual(afterwards.auth.status, "unauthenticated");
        }),
      );

      it.effect("keeps a CLI that may be renewing the sign-in running until it has", () =>
        Effect.gen(function* () {
          const stopped = yield* Ref.make(false);
          const due = yield* Ref.make(true);
          const stopAfterRenewal = (renewalDue: boolean) =>
            stopClaudeCliAfterSignInRenewal({
              renewalDue,
              isRenewalDue: Ref.get(due),
              stop: Ref.set(stopped, true),
            });

          // Nothing to renew: stopped at once, as before.
          yield* stopAfterRenewal(false);
          assert.strictEqual(yield* Ref.get(stopped), true);

          // A renewal that has not landed: the caller moves on, the CLI stays.
          yield* Ref.set(stopped, false);
          const waiting = yield* stopAfterRenewal(true).pipe(Effect.forkChild);
          yield* TestClock.adjust("3 seconds");
          yield* Fiber.join(waiting);
          assert.strictEqual(yield* Ref.get(stopped), false);

          // The store shows the renewed sign-in: now it is safe to stop.
          yield* Ref.set(due, false);
          yield* TestClock.adjust("1 second");
          assert.strictEqual(yield* Ref.get(stopped), true);

          // One that never lands is stopped once no renewal request can still be running.
          yield* Ref.set(stopped, false);
          yield* Ref.set(due, true);
          const stuck = yield* stopAfterRenewal(true).pipe(Effect.forkChild);
          yield* TestClock.adjust("3 seconds");
          yield* Fiber.join(stuck);
          yield* TestClock.adjust("59 seconds");
          assert.strictEqual(yield* Ref.get(stopped), false);
          yield* TestClock.adjust("2 seconds");
          assert.strictEqual(yield* Ref.get(stopped), true);
        }),
      );

      it.effect("reads the normal sign-in's email from Claude's own account record", () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const homePath = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "threadlines-claude-account-",
          });
          const settings = { ...defaultClaudeSettings, homePath };
          assert.strictEqual(yield* readClaudeNormalAuthEmail(settings, {}), undefined);

          yield* fileSystem.writeFileString(
            path.join(homePath, ".claude.json"),
            JSON.stringify({ oauthAccount: { emailAddress: "main@example.com" } }),
          );
          assert.strictEqual(yield* readClaudeNormalAuthEmail(settings, {}), "main@example.com");

          // An account folder keeps its own record beside its own sign-in.
          const accountFolder = path.join(homePath, "work");
          yield* fileSystem.makeDirectory(accountFolder);
          yield* fileSystem.writeFileString(
            path.join(accountFolder, ".claude.json"),
            JSON.stringify({ oauthAccount: { emailAddress: "work@example.com" } }),
          );
          assert.strictEqual(
            yield* readClaudeNormalAuthEmail({ ...settings, accountFolder }, {}),
            "work@example.com",
          );
        }).pipe(
          Effect.provide(
            // No CLI is started for this: any spawn is a regression.
            mockSpawnerLayer((args) => {
              throw new Error(`Unexpected spawn: ${args.join(" ")}`);
            }),
          ),
        ),
      );

      it.effect("includes Claude Fable 5 with launch capabilities on supported versions", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          );
          const fable = status.models.find((model) => model.slug === "claude-fable-5");
          if (!fable) {
            assert.fail("Expected Claude Fable 5 to be present for Claude Code v2.1.170.");
          }
          if (!fable.capabilities) {
            assert.fail(
              "Expected Claude Fable 5 capabilities to be present for Claude Code v2.1.170.",
            );
          }
          assert.strictEqual(fable.name, "Claude Fable 5");
          assert.strictEqual(
            fable.description,
            "Most capable for the hardest and longest-running tasks.",
          );
          const effortDescriptor = fable.capabilities.optionDescriptors?.find(
            (descriptor) => descriptor.type === "select" && descriptor.id === "effort",
          );
          assert.deepStrictEqual(
            effortDescriptor?.type === "select" ? effortDescriptor.options : undefined,
            [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium" },
              { id: "high", label: "High", isDefault: true },
              { id: "xhigh", label: "Extra High" },
              { id: "max", label: "Max" },
              { id: "ultracode", label: "Ultracode" },
            ],
          );
          const contextDescriptor = fable.capabilities.optionDescriptors?.find(
            (descriptor) => descriptor.type === "select" && descriptor.id === "contextWindow",
          );
          assert.strictEqual(contextDescriptor, undefined);
          assert.strictEqual(
            fable.capabilities.optionDescriptors?.some(
              (descriptor) => descriptor.type === "boolean" && descriptor.id === "thinking",
            ),
            false,
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.170\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return {
                  stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n',
                  stderr: "",
                  code: 0,
                };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      // Claude Code 2.1.321 lists Fable 5.2 behind its `fable` row, as a
      // native-1M model, and runs it at Medium unless told otherwise.
      it.effect("includes Claude Fable 5.2 with launch capabilities on supported versions", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities({
              models: [
                {
                  value: "fable",
                  resolvedModel: "claude-fable-5-2[1m]",
                  displayName: "Fable",
                  description:
                    "Fable 5.2 · Most capable for your hardest and longest-running tasks",
                  supportsEffort: true,
                  supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
                  supportsAdaptiveThinking: true,
                  supportsFastMode: true,
                  supportsAutoMode: true,
                },
              ],
            }),
          );
          const fable52Rows = status.models.filter((model) =>
            model.slug.startsWith("claude-fable-5-2"),
          );
          assert.deepStrictEqual(
            fable52Rows.map((model) => model.slug),
            ["claude-fable-5-2"],
          );
          const fable52 = fable52Rows[0];
          if (!fable52?.capabilities) {
            assert.fail("Expected Claude Fable 5.2 capabilities for Claude Code v2.1.321.");
          }
          assert.strictEqual(fable52.name, "Claude Fable 5.2");
          const effortDescriptor = fable52.capabilities.optionDescriptors?.find(
            (descriptor) => descriptor.type === "select" && descriptor.id === "effort",
          );
          assert.deepStrictEqual(
            effortDescriptor?.type === "select" ? effortDescriptor.options : undefined,
            [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium", isDefault: true },
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra High" },
              { id: "max", label: "Max" },
            ],
          );
          assert.deepStrictEqual(
            fable52.capabilities.optionDescriptors?.map((descriptor) => descriptor.id),
            ["effort", "ultracode", "fastMode"],
          );
          assert.strictEqual(status.message, undefined);
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.321\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return { stdout: '{"loggedIn":true}\n', stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      // This build has no entry for either 5.6 model: all of it comes from
      // Claude Code 2.1.354. It reports Fast Mode for Opus 5.6 on Google Cloud,
      // but not on a Claude subscription or the Claude API.
      it.effect("lists new models with the options and default Claude Code gives them", () =>
        Effect.gen(function* () {
          const reported: Omit<ClaudeReportedModel, "value" | "displayName" | "description"> = {
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            defaultEffort: "medium",
            supportsAdaptiveThinking: true,
            supportsAutoMode: true,
          };
          const check = (opusFastMode: { readonly supportsFastMode?: true }) =>
            checkClaudeProviderStatus(
              defaultClaudeSettings,
              claudeCapabilities({
                models: [
                  {
                    ...reported,
                    ...opusFastMode,
                    value: "default",
                    resolvedModel: "claude-opus-5-6",
                    displayName: "Default (recommended)",
                    description: "Use the default model (currently Opus 5.6)",
                  },
                  {
                    ...reported,
                    ...opusFastMode,
                    value: "opus",
                    resolvedModel: "claude-opus-5-6",
                    displayName: "Opus",
                    description: "Opus 5.6 · For complex work and everyday tasks",
                  },
                  {
                    ...reported,
                    value: "sonnet",
                    resolvedModel: "claude-sonnet-5-6",
                    displayName: "Sonnet",
                    description: "Sonnet 5.6 · Most efficient for simpler tasks",
                  },
                  // Opus 4.8 lost Fast Mode; a CLI that still reports it is not believed.
                  {
                    ...reported,
                    supportsFastMode: true,
                    value: "claude-opus-4-8",
                    displayName: "Opus 4.8",
                    description: "Opus 4.8 · Legacy",
                  },
                ],
              }),
            );
          const optionIds = (status: ServerProviderDraft, slug: string) =>
            status.models
              .find((model) => model.slug === slug)
              ?.capabilities?.optionDescriptors?.map((descriptor) => descriptor.id);

          const status = yield* check({});
          assert.deepStrictEqual(
            status.models
              .filter((model) => /-5-6/.test(model.slug))
              .map((model) => [model.slug, model.name, model.isDefault === true]),
            [
              ["claude-opus-5-6", "Claude Opus 5.6", true],
              ["claude-sonnet-5-6", "Claude Sonnet 5.6", false],
            ],
          );
          for (const slug of ["claude-opus-5-6", "claude-sonnet-5-6"]) {
            const effortDescriptor = status.models
              .find((model) => model.slug === slug)
              ?.capabilities?.optionDescriptors?.find((descriptor) => descriptor.id === "effort");
            assert.deepStrictEqual(effortDescriptor, {
              id: "effort",
              label: "Reasoning",
              type: "select",
              currentValue: "medium",
              options: [
                { id: "low", label: "Low" },
                { id: "medium", label: "Medium", isDefault: true },
                { id: "high", label: "High" },
                { id: "xhigh", label: "Extra High" },
                { id: "max", label: "Max" },
              ],
            });
            assert.deepStrictEqual(optionIds(status, slug), ["effort", "ultracode"]);
          }
          assert.strictEqual(status.message, undefined);

          const onGoogleCloud = yield* check({ supportsFastMode: true });
          assert.deepStrictEqual(optionIds(onGoogleCloud, "claude-opus-5-6"), [
            "effort",
            "ultracode",
            "fastMode",
          ]);
          assert.strictEqual(
            optionIds(onGoogleCloud, "claude-opus-4-8")?.includes("fastMode"),
            false,
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.354\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return { stdout: '{"loggedIn":true}\n', stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      // An older list had `claude-opus-7[1m]`; Claude Code has since said the
      // model has no other window.
      it.effect("resolves a pick saved with the id a model was listed under before", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities({
              models: [
                {
                  value: "opus[1m]",
                  resolvedModel: "claude-opus-7",
                  listedModel: "claude-opus-7[1m]",
                  displayName: "Opus (1M context)",
                  description: "Opus 7",
                },
              ],
            }),
          );
          const opus7 = status.models.find((model) => model.slug === "claude-opus-7");
          assert.strictEqual(opus7?.name, "Claude Opus 7");
          assert.deepStrictEqual(opus7?.aliases, ["opus[1m]", "claude-opus-7[1m]"]);
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.321\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return { stdout: '{"loggedIn":true}\n', stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("marks the default Claude Code gives over the one in this build's entry", () =>
        Effect.gen(function* () {
          const levelsWith = (reported: Pick<ClaudeReportedModel, "defaultEffort">) =>
            checkClaudeProviderStatus(
              defaultClaudeSettings,
              claudeCapabilities({
                models: [
                  {
                    value: "opus",
                    resolvedModel: "claude-opus-5-5",
                    displayName: "Opus",
                    description: "Opus 5.5",
                    ...reported,
                  },
                ],
              }),
            ).pipe(
              Effect.map((status) => {
                const effort = status.models
                  .find((model) => model.slug === "claude-opus-5-5")
                  ?.capabilities?.optionDescriptors?.find((option) => option.id === "effort");
                return effort?.type === "select"
                  ? {
                      current: effort.currentValue,
                      marked: effort.options
                        .filter((option) => option.isDefault)
                        .map((option) => option.id),
                    }
                  : undefined;
              }),
            );
          assert.deepStrictEqual(yield* levelsWith({ defaultEffort: "low" }), {
            current: "low",
            marked: ["low"],
          });
          // No answer, or a level the model does not offer, leaves the entry's own.
          for (const reported of [{}, { defaultEffort: "extreme" }]) {
            assert.deepStrictEqual(yield* levelsWith(reported), {
              current: "medium",
              marked: ["medium"],
            });
          }
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.321\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return { stdout: '{"loggedIn":true}\n', stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("includes Claude Fable 5.1 with launch capabilities on supported versions", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          );
          const fable51 = status.models.find((model) => model.slug === "claude-fable-5-1");
          if (!fable51?.capabilities) {
            assert.fail("Expected Claude Fable 5.1 capabilities for Claude Code v2.1.284.");
          }
          assert.strictEqual(fable51.name, "Claude Fable 5.1");
          const effortDescriptor = fable51.capabilities.optionDescriptors?.find(
            (descriptor) => descriptor.type === "select" && descriptor.id === "effort",
          );
          assert.deepStrictEqual(
            effortDescriptor?.type === "select" ? effortDescriptor.options : undefined,
            [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium" },
              { id: "high", label: "High", isDefault: true },
              { id: "xhigh", label: "Extra High" },
              { id: "max", label: "Max" },
            ],
          );
          assert.strictEqual(
            fable51.capabilities.optionDescriptors?.some(
              (descriptor) => descriptor.id === "contextWindow" || descriptor.id === "fastMode",
            ),
            false,
          );
          // Every model up to this version is in; only the newer Haiku 5.5 is not.
          assert.strictEqual(
            status.message,
            "Claude Code v2.1.284 is too old for Claude Haiku 5.5. Upgrade to v2.1.293 or newer to access it.",
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.284\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return { stdout: '{"loggedIn":true}\n', stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("includes Claude Opus 5.5 with launch capabilities on supported versions", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          );
          const opus55 = status.models.find((model) => model.slug === "claude-opus-5-5");
          if (!opus55?.capabilities) {
            assert.fail("Expected Claude Opus 5.5 capabilities for Claude Code v2.1.280.");
          }
          assert.strictEqual(opus55.name, "Claude Opus 5.5");
          const effortDescriptor = opus55.capabilities.optionDescriptors?.find(
            (descriptor) => descriptor.type === "select" && descriptor.id === "effort",
          );
          assert.deepStrictEqual(
            effortDescriptor?.type === "select" ? effortDescriptor.options : undefined,
            [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium", isDefault: true },
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra High" },
              { id: "max", label: "Max" },
              { id: "ultracode", label: "Ultracode" },
            ],
          );
          assert.strictEqual(
            opus55.capabilities.optionDescriptors?.some(
              (descriptor) => descriptor.type === "boolean" && descriptor.id === "fastMode",
            ),
            true,
          );
          assert.strictEqual(
            opus55.capabilities.optionDescriptors?.some(
              (descriptor) => descriptor.id === "contextWindow",
            ),
            false,
          );
          assert.strictEqual(
            status.message,
            "Claude Code v2.1.280 is too old for Claude Sonnet 5.5. Upgrade to v2.1.284 or newer to access it.",
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.280\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return { stdout: '{"loggedIn":true}\n', stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("includes Claude Sonnet 5.5 with launch capabilities on supported versions", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          );
          const sonnet55 = status.models.find((model) => model.slug === "claude-sonnet-5-5");
          if (!sonnet55?.capabilities) {
            assert.fail("Expected Claude Sonnet 5.5 capabilities for Claude Code v2.1.284.");
          }
          assert.strictEqual(sonnet55.name, "Claude Sonnet 5.5");
          const effortDescriptor = sonnet55.capabilities.optionDescriptors?.find(
            (descriptor) => descriptor.type === "select" && descriptor.id === "effort",
          );
          assert.deepStrictEqual(
            effortDescriptor?.type === "select" ? effortDescriptor.options : undefined,
            [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium", isDefault: true },
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra High" },
              { id: "max", label: "Max" },
            ],
          );
          // From Claude Code 2.1.284 Ultracode is its own switch, not a level.
          assert.deepStrictEqual(
            sonnet55.capabilities.optionDescriptors?.find(
              (descriptor) => descriptor.id === "ultracode",
            ),
            {
              id: "ultracode",
              label: "Ultracode",
              type: "boolean",
              description: "Runs big tasks as workflows of many agents. Uses more of your limit.",
            },
          );
          assert.strictEqual(
            sonnet55.capabilities.optionDescriptors?.some(
              (descriptor) => descriptor.id === "contextWindow" || descriptor.id === "fastMode",
            ),
            false,
          );
          assert.strictEqual(
            status.message,
            "Claude Code v2.1.284 is too old for Claude Haiku 5.5. Upgrade to v2.1.293 or newer to access it.",
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.284\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return { stdout: '{"loggedIn":true}\n', stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      // Claude Code 2.1.280 lists Opus 5.5 only as `claude-opus-5-5[1m]`, and
      // its `default` row carries the alias label rather than the model name.
      it.effect("names the live default model from its slug, not the CLI's default label", () =>
        Effect.gen(function* () {
          const liveModel: Omit<ClaudeReportedModel, "value" | "displayName"> = {
            resolvedModel: "claude-opus-7[1m]",
            description: "Opus 7 with 1M context",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsAdaptiveThinking: true,
            supportsFastMode: true,
            supportsAutoMode: true,
          };
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities({
              models: [
                { ...liveModel, value: "default", displayName: "Default (recommended)" },
                { ...liveModel, value: "opus[1m]", displayName: "Opus (1M context)" },
              ],
            }),
          );

          const opus7Rows = status.models.filter((model) => model.slug === "claude-opus-7[1m]");
          assert.strictEqual(opus7Rows.length, 1);
          assert.strictEqual(opus7Rows[0]?.name, "Claude Opus 7 (1M)");
          assert.strictEqual(opus7Rows[0]?.isDefault, true);
          assert.strictEqual(
            status.models.some((model) => model.name === "Default (recommended)"),
            false,
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.280\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return { stdout: '{"loggedIn":true}\n', stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect(
        "includes Claude Opus 5 with current launch capabilities on supported versions",
        () =>
          Effect.gen(function* () {
            const status = yield* checkClaudeProviderStatus(
              defaultClaudeSettings,
              claudeCapabilities(),
            );
            const opus5 = status.models.find((model) => model.slug === "claude-opus-5");
            if (!opus5?.capabilities) {
              assert.fail("Expected Claude Opus 5 capabilities for Claude Code v2.1.219.");
            }

            assert.strictEqual(opus5.name, "Claude Opus 5");
            const effortDescriptor = opus5.capabilities.optionDescriptors?.find(
              (descriptor) => descriptor.type === "select" && descriptor.id === "effort",
            );
            assert.deepStrictEqual(
              effortDescriptor?.type === "select" ? effortDescriptor.options : undefined,
              [
                { id: "low", label: "Low" },
                { id: "medium", label: "Medium" },
                { id: "high", label: "High", isDefault: true },
                { id: "xhigh", label: "Extra High" },
                { id: "max", label: "Max" },
                { id: "ultracode", label: "Ultracode" },
              ],
            );
            assert.deepStrictEqual(
              opus5.capabilities.optionDescriptors?.find(
                (descriptor) => descriptor.type === "boolean" && descriptor.id === "fastMode",
              ),
              {
                id: "fastMode",
                label: "Fast Mode",
                description:
                  "Faster responses, higher cost. Usage credits, not subscription usage.",
                type: "boolean",
              },
            );
            assert.strictEqual(
              opus5.capabilities.optionDescriptors?.some(
                (descriptor) => descriptor.id === "contextWindow" || descriptor.id === "thinking",
              ),
              false,
            );
          }).pipe(
            Effect.provide(
              mockSpawnerLayer((args) => {
                const joined = args.join(" ");
                if (joined === "--version") return { stdout: "2.1.219\n", stderr: "", code: 0 };
                if (joined === "auth status")
                  return { stdout: '{"loggedIn":true}\n', stderr: "", code: 0 };
                throw new Error(`Unexpected args: ${joined}`);
              }),
            ),
          ),
      );

      it.effect("merges Claude's live model catalog with curated historical models", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities({
              models: [
                {
                  value: "default",
                  resolvedModel: "claude-opus-5[1m]",
                  displayName: "Default (recommended)",
                  description: "Opus 5 with 1M context",
                  supportsEffort: true,
                  supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
                  supportsAdaptiveThinking: true,
                  supportsFastMode: true,
                  supportsAutoMode: true,
                },
                {
                  value: "opus[1m]",
                  resolvedModel: "claude-opus-5[1m]",
                  displayName: "Opus (1M context)",
                  description: "Opus 5 for complex work",
                  supportsEffort: true,
                  supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
                  supportsAdaptiveThinking: true,
                  supportsFastMode: true,
                  supportsAutoMode: true,
                },
                {
                  value: "claude-opus-6",
                  resolvedModel: "claude-opus-6",
                  displayName: "Opus 6",
                  description: "Future discovered model",
                  supportsEffort: true,
                  supportedEffortLevels: ["low", "high", "max"],
                  supportsFastMode: true,
                  supportsAutoMode: false,
                },
              ],
            }),
          );

          assert.strictEqual(status.modelCatalogSource, "live");
          assert.deepStrictEqual(
            status.models.slice(0, 2).map((model) => model.slug),
            ["claude-opus-5", "claude-opus-6"],
          );
          const opus5Rows = status.models.filter((model) => model.slug === "claude-opus-5");
          assert.strictEqual(opus5Rows.length, 1);
          assert.strictEqual(opus5Rows[0]?.isDefault, true);
          assert.strictEqual(opus5Rows[0]?.name, "Claude Opus 5");
          assert.strictEqual(opus5Rows[0]?.description, "Opus 5 for complex work");

          const opus6 = status.models.find((model) => model.slug === "claude-opus-6");
          if (!opus6?.capabilities) {
            assert.fail("Expected discovered Claude model capabilities.");
          }
          assert.strictEqual(opus6.name, "Claude Opus 6");
          assert.deepStrictEqual(opus6.supportedRuntimeModes, [
            "approval-required",
            "auto-accept-edits",
            "full-access",
          ]);
          assert.deepStrictEqual(opus6.capabilities.optionDescriptors, [
            {
              id: "effort",
              label: "Reasoning",
              type: "select",
              // Claude Code did not say which level it runs the model at, so
              // the list starts on Default.
              currentValue: "default",
              options: [
                { id: "default", label: "Default", isDefault: true },
                { id: "low", label: "Low" },
                { id: "high", label: "High" },
                { id: "max", label: "Max" },
              ],
            },
            {
              id: "fastMode",
              label: "Fast Mode",
              description: "Faster responses, higher cost. Usage credits, not subscription usage.",
              type: "boolean",
            },
          ]);
          assert.strictEqual(
            status.models.some((model) => model.slug === "claude-opus-4-8"),
            true,
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.219\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return { stdout: '{"loggedIn":true}\n', stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("includes Claude Sonnet 5 with launch capabilities on supported versions", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          );
          const sonnet5 = status.models.find((model) => model.slug === "claude-sonnet-5");
          if (!sonnet5) {
            assert.fail("Expected Claude Sonnet 5 to be present for Claude Code v2.1.197.");
          }
          if (!sonnet5.capabilities) {
            assert.fail(
              "Expected Claude Sonnet 5 capabilities to be present for Claude Code v2.1.197.",
            );
          }
          assert.strictEqual(sonnet5.name, "Claude Sonnet 5");
          const effortDescriptor = sonnet5.capabilities.optionDescriptors?.find(
            (descriptor) => descriptor.type === "select" && descriptor.id === "effort",
          );
          assert.deepStrictEqual(
            effortDescriptor?.type === "select" ? effortDescriptor.options : undefined,
            [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium" },
              { id: "high", label: "High", isDefault: true },
              { id: "xhigh", label: "Extra High" },
              { id: "max", label: "Max" },
              { id: "ultracode", label: "Ultracode" },
            ],
          );
          const contextDescriptor = sonnet5.capabilities.optionDescriptors?.find(
            (descriptor) => descriptor.type === "select" && descriptor.id === "contextWindow",
          );
          assert.strictEqual(contextDescriptor, undefined);
          assert.strictEqual(
            sonnet5.capabilities.optionDescriptors?.some(
              (descriptor) => descriptor.type === "boolean" && descriptor.id === "thinking",
            ),
            false,
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.197\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return {
                  stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n',
                  stderr: "",
                  code: 0,
                };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect(
        "includes Claude Opus 4.8 with current launch capabilities on supported versions",
        () =>
          Effect.gen(function* () {
            const status = yield* checkClaudeProviderStatus(
              defaultClaudeSettings,
              claudeCapabilities(),
            );
            const opus48 = status.models.find((model) => model.slug === "claude-opus-4-8");
            if (!opus48) {
              assert.fail("Expected Claude Opus 4.8 to be present for Claude Code v2.1.154.");
            }
            if (!opus48.capabilities) {
              assert.fail(
                "Expected Claude Opus 4.8 capabilities to be present for Claude Code v2.1.154.",
              );
            }
            assert.strictEqual(opus48.name, "Claude Opus 4.8");
            const effortDescriptor = opus48.capabilities.optionDescriptors?.find(
              (descriptor) => descriptor.type === "select" && descriptor.id === "effort",
            );
            assert.deepStrictEqual(
              effortDescriptor?.type === "select" ? effortDescriptor.options : undefined,
              [
                { id: "low", label: "Low" },
                { id: "medium", label: "Medium" },
                { id: "high", label: "High", isDefault: true },
                { id: "xhigh", label: "Extra High" },
                { id: "max", label: "Max" },
                { id: "ultracode", label: "Ultracode" },
              ],
            );
            // Anthropic retired Fast Mode on Opus 4.8 (Nov 30 2026); a fast
            // request errors, so the option is gone.
            assert.isUndefined(
              opus48.capabilities.optionDescriptors?.find(
                (descriptor) => descriptor.id === "fastMode",
              ),
            );
            const contextDescriptor = opus48.capabilities.optionDescriptors?.find(
              (descriptor) => descriptor.type === "select" && descriptor.id === "contextWindow",
            );
            assert.deepStrictEqual(
              contextDescriptor?.type === "select" ? contextDescriptor.options : undefined,
              [
                { id: "1m", label: "1M", isDefault: true },
                { id: "200k", label: "200k" },
              ],
            );
          }).pipe(
            Effect.provide(
              mockSpawnerLayer((args) => {
                const joined = args.join(" ");
                if (joined === "--version") return { stdout: "2.1.154\n", stderr: "", code: 0 };
                if (joined === "auth status")
                  return {
                    stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n',
                    stderr: "",
                    code: 0,
                  };
                throw new Error(`Unexpected args: ${joined}`);
              }),
            ),
          ),
      );

      it.effect(
        "includes Claude Opus 4.7 with xhigh as the default effort on supported versions",
        () =>
          Effect.gen(function* () {
            const status = yield* checkClaudeProviderStatus(
              defaultClaudeSettings,
              claudeCapabilities(),
            );
            const opus47 = status.models.find((model) => model.slug === "claude-opus-4-7");
            if (!opus47) {
              assert.fail("Expected Claude Opus 4.7 to be present for Claude Code v2.1.111.");
            }
            if (!opus47.capabilities) {
              assert.fail(
                "Expected Claude Opus 4.7 capabilities to be present for Claude Code v2.1.111.",
              );
            }
            const effortDescriptor = opus47.capabilities.optionDescriptors?.find(
              (descriptor) => descriptor.type === "select" && descriptor.id === "effort",
            );
            assert.deepStrictEqual(
              effortDescriptor?.type === "select"
                ? effortDescriptor.options.find((option) => option.isDefault)
                : undefined,
              { id: "xhigh", label: "Extra High", isDefault: true },
            );
            const fastModeDescriptor = opus47.capabilities.optionDescriptors?.find(
              (descriptor) => descriptor.type === "boolean" && descriptor.id === "fastMode",
            );
            assert.deepStrictEqual(fastModeDescriptor, {
              id: "fastMode",
              label: "Fast Mode",
              description: "Faster responses, higher cost. Usage credits, not subscription usage.",
              type: "boolean",
            });
          }).pipe(
            Effect.provide(
              mockSpawnerLayer((args) => {
                const joined = args.join(" ");
                if (joined === "--version") return { stdout: "2.1.111\n", stderr: "", code: 0 };
                if (joined === "auth status")
                  return {
                    stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n',
                    stderr: "",
                    code: 0,
                  };
                throw new Error(`Unexpected args: ${joined}`);
              }),
            ),
          ),
      );

      it.effect("drops the Claude Opus 4.7 fast mode toggle on CLIs that removed it", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          );
          const opus47 = status.models.find((model) => model.slug === "claude-opus-4-7");
          if (!opus47?.capabilities) {
            assert.fail("Expected Claude Opus 4.7 capabilities for Claude Code v2.1.219.");
          }
          assert.strictEqual(
            opus47.capabilities.optionDescriptors?.some(
              (descriptor) => descriptor.id === "fastMode",
            ),
            false,
          );
          assert.strictEqual(
            opus47.capabilities.optionDescriptors?.some((descriptor) => descriptor.id === "effort"),
            true,
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.219\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return { stdout: '{"loggedIn":true}\n', stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("hides Claude Sonnet 5 before the Claude Code version that exposes it", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          );
          assert.strictEqual(
            status.models.some((model) => model.slug === "claude-sonnet-5"),
            false,
          );
          assert.strictEqual(
            status.models.some((model) => model.slug === "claude-fable-5"),
            true,
          );
          assert.strictEqual(
            status.message,
            "Claude Code v2.1.196 is too old for Claude Sonnet 5. Upgrade to v2.1.197 or newer to access it.",
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.196\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return {
                  stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n',
                  stderr: "",
                  code: 0,
                };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("hides Claude Opus 5 before the Claude Code version that exposes it", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          );
          assert.strictEqual(
            status.models.some((model) => model.slug === "claude-opus-5"),
            false,
          );
          assert.strictEqual(
            status.message,
            "Claude Code v2.1.218 is too old for Claude Opus 5. Upgrade to v2.1.219 or newer to access it.",
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.218\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return { stdout: '{"loggedIn":true}\n', stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("hides Claude Opus 4.8 before the Claude Code version that exposes it", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          );
          assert.strictEqual(
            status.models.some((model) => model.slug === "claude-opus-4-8"),
            false,
          );
          assert.strictEqual(
            status.models.some((model) => model.slug === "claude-opus-4-7"),
            true,
          );
          assert.strictEqual(
            status.message,
            "Claude Code v2.1.153 is too old for Claude Opus 4.8. Upgrade to v2.1.154 or newer to access it.",
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.153\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return {
                  stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n',
                  stderr: "",
                  code: 0,
                };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("hides Claude Opus 5.5 before the Claude Code version that exposes it", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          );
          assert.strictEqual(
            status.models.some((model) => model.slug === "claude-opus-5-5"),
            false,
          );
          assert.strictEqual(
            status.models.some((model) => model.slug === "claude-opus-5"),
            true,
          );
          assert.strictEqual(
            status.message,
            "Claude Code v2.1.279 is too old for Claude Opus 5.5. Upgrade to v2.1.280 or newer to access it.",
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.279\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return { stdout: '{"loggedIn":true}\n', stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("hides Claude Sonnet 5.5 before the Claude Code version that exposes it", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          );
          assert.strictEqual(
            status.models.some((model) => model.slug === "claude-sonnet-5-5"),
            false,
          );
          assert.strictEqual(
            status.models.some((model) => model.slug === "claude-sonnet-5"),
            true,
          );
          assert.strictEqual(
            status.message,
            "Claude Code v2.1.283 is too old for Claude Sonnet 5.5. Upgrade to v2.1.284 or newer to access it.",
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.283\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return { stdout: '{"loggedIn":true}\n', stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("includes Claude Haiku 5.5 with launch capabilities on supported versions", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          );
          const haiku55 = status.models.find((model) => model.slug === "claude-haiku-5-5");
          if (!haiku55?.capabilities) {
            assert.fail("Expected Claude Haiku 5.5 capabilities for Claude Code v2.1.293.");
          }
          assert.strictEqual(haiku55.name, "Claude Haiku 5.5");
          const effortDescriptor = haiku55.capabilities.optionDescriptors?.find(
            (descriptor) => descriptor.type === "select" && descriptor.id === "effort",
          );
          // Medium is Claude Code's own default for Haiku 5.5.
          assert.deepStrictEqual(
            effortDescriptor?.type === "select" ? effortDescriptor.options : undefined,
            [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium", isDefault: true },
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra High" },
              { id: "max", label: "Max" },
            ],
          );
          assert.strictEqual(
            haiku55.capabilities.optionDescriptors?.some(
              (descriptor) => descriptor.id === "ultracode",
            ),
            true,
          );
          assert.strictEqual(
            haiku55.capabilities.optionDescriptors?.some(
              (descriptor) =>
                descriptor.id === "contextWindow" ||
                descriptor.id === "fastMode" ||
                descriptor.id === "thinking",
            ),
            false,
          );
          // Every model up to this version is in; only the newer Fable 5.2 is not.
          assert.strictEqual(
            status.message,
            "Claude Code v2.1.293 is too old for Claude Fable 5.2. Upgrade to v2.1.321 or newer to access it.",
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.293\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return { stdout: '{"loggedIn":true}\n', stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("hides Claude Haiku 5.5 before the Claude Code version that exposes it", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          );
          assert.strictEqual(
            status.models.some((model) => model.slug === "claude-haiku-5-5"),
            false,
          );
          assert.strictEqual(
            status.models.some((model) => model.slug === "claude-haiku-4-5"),
            true,
          );
          assert.strictEqual(
            status.message,
            "Claude Code v2.1.292 is too old for Claude Haiku 5.5. Upgrade to v2.1.293 or newer to access it.",
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.292\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return { stdout: '{"loggedIn":true}\n', stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      // Anthropic turns a new model on for an account before most people
      // update Claude Code. The account has it, so it is listed, with the
      // options that Claude Code reported rather than a newer one's.
      it.effect("lists a model Claude Code reports that this build expects a newer one for", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities({
              models: [
                {
                  value: "fable",
                  resolvedModel: "claude-fable-5-2",
                  displayName: "Fable",
                  description: "Fable 5.2",
                  supportsEffort: true,
                  supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
                  supportsAdaptiveThinking: true,
                  supportsAutoMode: true,
                },
              ],
            }),
          );
          const fable52 = status.models.find((model) => model.slug === "claude-fable-5-2");
          assert.strictEqual(fable52?.name, "Claude Fable 5.2");
          const effortDescriptor = fable52?.capabilities?.optionDescriptors?.find(
            (descriptor) => descriptor.id === "effort",
          );
          assert.deepStrictEqual(
            effortDescriptor?.type === "select" ? effortDescriptor.options : undefined,
            [
              { id: "default", label: "Default", isDefault: true },
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra High" },
              { id: "max", label: "Max" },
            ],
          );
          assert.strictEqual(
            fable52?.capabilities?.optionDescriptors?.some(
              (descriptor) => descriptor.id === "fastMode",
            ),
            false,
          );
          // Nothing is missing from the list, so nothing asks for an update.
          assert.strictEqual(status.message, undefined);
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.319\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return { stdout: '{"loggedIn":true}\n', stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      // The picker, a chat and a title all read this list. A check whose
      // probe timed out lists Claude Code's last answer again, so a model this
      // build has no entry of its own for keeps the options it was shown with.
      it.effect("lists the models Claude Code last reported when a check cannot ask it", () =>
        Effect.gen(function* () {
          let kept: ClaudeReportedModels | undefined;
          const store: ClaudeReportedModelsStore = {
            get: Effect.sync(() => kept),
            set: (reported) =>
              Effect.sync(() => {
                kept = reported;
              }),
          };
          const check = (capabilities: Parameters<typeof checkClaudeProviderStatus>[1]) =>
            checkClaudeProviderStatus(
              defaultClaudeSettings,
              capabilities,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              store,
            );
          const fable52Of = (provider: ServerProviderDraft) =>
            provider.models.find((model) => model.slug === "claude-fable-5-2");
          const reportsFable52 = claudeCapabilities({
            models: [
              {
                value: "fable",
                resolvedModel: "claude-fable-5-2",
                displayName: "Fable",
                description: "Fable 5.2",
                supportsEffort: true,
                supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
                supportsAutoMode: true,
              },
            ],
          });

          // Nothing reported yet: only what this Claude Code is known to have,
          // as a fallback that leaves clients their last list.
          const neverAsked = yield* check(noClaudeCapabilities);
          assert.strictEqual(fable52Of(neverAsked), undefined);
          assert.strictEqual(neverAsked.modelCatalogSource, "fallback");

          // Reported, then a probe that timed out. The model stays as Claude
          // Code reported it, not as the entry for a newer Claude Code has
          // it, and the list still stands as Claude Code's answer.
          const asked = yield* check(reportsFable52);
          const notAsked = yield* check(noClaudeCapabilities);
          assert.deepStrictEqual(fable52Of(notAsked), fable52Of(asked));
          assert.strictEqual(
            fable52Of(notAsked)?.capabilities?.optionDescriptors?.some(
              (descriptor) => descriptor.id === "fastMode",
            ),
            false,
          );
          assert.strictEqual(notAsked.modelCatalogSource, "live");

          // A restart starts from the saved answer, minus the user's own
          // entries. A list that never held an answer seeds nothing.
          const identity = {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: ProviderDriverKind.make("claudeAgent"),
          };
          const saved: ServerProvider = {
            ...notAsked,
            ...identity,
            models: [
              ...notAsked.models,
              { slug: "my-model", name: "my-model", isCustom: true, capabilities: null },
            ],
          };
          assert.strictEqual(
            claudeReportedModelsFromCache({ ...saved, modelCatalogSource: "fallback" }, identity),
            undefined,
          );
          kept = claudeReportedModelsFromCache(saved, identity);
          assert.strictEqual(
            kept?.models.some((model) => model.slug === "my-model"),
            false,
          );
          assert.deepStrictEqual(fable52Of(yield* check(noClaudeCapabilities)), fable52Of(asked));

          // Claude Code's own name for the row comes along, so a pick written
          // `fable` resolves to the model it means today.
          assert.deepStrictEqual(fable52Of(asked)?.aliases, ["fable"]);

          // An answer that no longer lists the model is an answer, not a
          // fallback. The model leaves the picker but stays, options and all,
          // for the threads and settings already on it. Its alias does not:
          // `fable` is the newer model's name now.
          const reportsAnother = claudeCapabilities({
            models: [
              {
                value: "opus",
                resolvedModel: "claude-opus-9[1m]",
                displayName: "Opus",
                description: "Opus 9",
                supportsEffort: true,
                supportedEffortLevels: ["low", "high"],
                supportsAutoMode: true,
              },
            ],
          });
          const dropped = yield* check(reportsAnother);
          assert.strictEqual(dropped.modelCatalogSource, "live");
          const { isDefault: _isDefault, aliases: _aliases, ...reportedRow } = fable52Of(asked)!;
          const keptRow = { ...reportedRow, isHidden: true, keptForExistingPicks: true };
          assert.deepStrictEqual(fable52Of(dropped), keptRow);
          assert.strictEqual(dropped.models.at(-1)?.slug, "claude-fable-5-2");

          // It is kept through a check that cannot ask, and through a restart.
          assert.deepStrictEqual(fable52Of(yield* check(noClaudeCapabilities)), keptRow);
          kept = claudeReportedModelsFromCache({ ...dropped, ...identity }, identity);
          assert.deepStrictEqual(fable52Of(yield* check(noClaudeCapabilities)), keptRow);

          // An answer that lists no models at all keeps what came before it
          // too, a model known only as `<id>[1m]` included, and still counts
          // as an answer through the checks that follow.
          const answeredEmpty = yield* check(claudeCapabilities({ models: [] }));
          assert.strictEqual(answeredEmpty.modelCatalogSource, "live");
          const keptSlugs = (provider: ServerProviderDraft) =>
            provider.models
              .filter((model) => model.keptForExistingPicks === true)
              .map((model) => model.slug);
          assert.deepStrictEqual(keptSlugs(answeredEmpty), [
            "claude-opus-9[1m]",
            "claude-fable-5-2",
          ]);
          const afterEmpty = yield* check(noClaudeCapabilities);
          assert.strictEqual(afterEmpty.modelCatalogSource, "live");
          assert.deepStrictEqual(keptSlugs(afterEmpty), keptSlugs(answeredEmpty));

          // Added back by hand, it is the user's own entry: listed, not kept
          // twice, and with the options it had.
          const addedBack = yield* checkClaudeProviderStatus(
            { ...defaultClaudeSettings, customModels: ["claude-fable-5-2"] },
            reportsAnother,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            store,
          );
          assert.strictEqual(
            addedBack.models.filter((model) => model.slug === "claude-fable-5-2").length,
            1,
          );
          assert.strictEqual(fable52Of(addedBack)?.isCustom, true);
          assert.strictEqual(fable52Of(addedBack)?.isHidden, undefined);
          assert.deepStrictEqual(fable52Of(addedBack)?.capabilities, keptRow.capabilities);

          // Reported again, it is an ordinary model once more.
          assert.deepStrictEqual(fable52Of(yield* check(reportsFable52)), fable52Of(asked));
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.319\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return { stdout: '{"loggedIn":true}\n', stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("hides Claude Fable 5.2 before the Claude Code version that exposes it", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          );
          assert.strictEqual(
            status.models.some((model) => model.slug === "claude-fable-5-2"),
            false,
          );
          assert.strictEqual(
            status.models.some((model) => model.slug === "claude-fable-5-1"),
            true,
          );
          assert.strictEqual(
            status.message,
            "Claude Code v2.1.319 is too old for Claude Fable 5.2. Upgrade to v2.1.321 or newer to access it.",
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.319\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return { stdout: '{"loggedIn":true}\n', stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("hides Claude Fable 5.1 before the Claude Code version that exposes it", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          );
          assert.strictEqual(
            status.models.some((model) => model.slug === "claude-fable-5-1"),
            false,
          );
          assert.strictEqual(
            status.models.some((model) => model.slug === "claude-fable-5"),
            true,
          );
          assert.strictEqual(
            status.message,
            "Claude Code v2.1.256 is too old for Claude Fable 5.1. Upgrade to v2.1.257 or newer to access it.",
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.256\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return {
                  stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n',
                  stderr: "",
                  code: 0,
                };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("hides Claude Fable 5 before the Claude Code version that exposes it", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          );
          assert.strictEqual(
            status.models.some((model) => model.slug === "claude-fable-5"),
            false,
          );
          assert.strictEqual(
            status.models.some((model) => model.slug === "claude-opus-4-8"),
            true,
          );
          assert.strictEqual(
            status.message,
            "Claude Code v2.1.169 is too old for Claude Fable 5. Upgrade to v2.1.170 or newer to access it.",
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.169\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return {
                  stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n',
                  stderr: "",
                  code: 0,
                };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("hides Claude Opus 4.7 and 4.8 on older Claude Code versions", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          );
          assert.strictEqual(
            status.models.some((model) => model.slug === "claude-opus-4-7"),
            false,
          );
          assert.strictEqual(
            status.models.some((model) => model.slug === "claude-opus-4-8"),
            false,
          );
          assert.strictEqual(
            status.message,
            "Claude Code v2.1.110 is too old for Claude Opus 4.7. Upgrade to v2.1.111 or newer to access it.",
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.110\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return {
                  stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n',
                  stderr: "",
                  code: 0,
                };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("returns a display label for claude subscription types", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities({ subscriptionType: "maxplan" }),
          );
          assert.strictEqual(status.status, "ready");
          assert.strictEqual(status.auth.status, "authenticated");
          assert.strictEqual(status.auth.type, "maxplan");
          assert.strictEqual(status.auth.label, "Claude Max Subscription");
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return {
                  stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n',
                  stderr: "",
                  code: 0,
                };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("does not duplicate Claude in full subscription labels", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities({
              subscriptionType: "Claude Max Subscription",
            }),
          );
          assert.strictEqual(status.auth.status, "authenticated");
          assert.strictEqual(status.auth.type, "Claude Max Subscription");
          assert.strictEqual(status.auth.label, "Claude Max Subscription");
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("does not duplicate Claude in provider-prefixed subscription names", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities({
              subscriptionType: "Claude Max",
            }),
          );
          assert.strictEqual(status.auth.status, "authenticated");
          assert.strictEqual(status.auth.type, "Claude Max");
          assert.strictEqual(status.auth.label, "Claude Max Subscription");
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("returns claude auth email from initialization result", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities({ email: "claude@example.com" }),
          );
          assert.strictEqual(status.auth.status, "authenticated");
          assert.strictEqual(status.auth.email, "claude@example.com");
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return {
                  stdout:
                    '{"loggedIn":true,"authMethod":"claude.ai","account":{"email":"claude@example.com"}}\n',
                  stderr: "",
                  code: 0,
                };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("runs Claude status probes with the configured Claude HOME", () => {
        const claudeHome = "/tmp/threadlines-claude-home";
        const recorded = recordingMockSpawnerLayer((args) => {
          const joined = args.join(" ");
          if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
          if (joined === "auth status")
            return {
              stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n',
              stderr: "",
              code: 0,
            };
          throw new Error(`Unexpected args: ${joined}`);
        });

        return Effect.gen(function* () {
          const path = yield* Path.Path;
          const status = yield* checkClaudeProviderStatus(
            {
              ...defaultClaudeSettings,
              homePath: claudeHome,
            },
            claudeCapabilities(),
          );
          assert.strictEqual(status.status, "ready");
          assert.deepStrictEqual(
            recorded.commands.map((command) => command.env?.HOME),
            [path.resolve(claudeHome), path.resolve(claudeHome)],
          );
        }).pipe(Effect.provide(recorded.layer));
      });

      it.effect("deduplicates probed claude slash commands by name", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities({
              subscriptionType: "maxplan",
              slashCommands: [
                {
                  name: "ui",
                  description: "Explore and refine UI",
                },
                {
                  name: "ui",
                  input: { hint: "component-or-screen" },
                },
              ],
            }),
          );

          assert.deepStrictEqual(status.slashCommands, [
            {
              name: "ui",
              description: "Explore and refine UI",
              input: { hint: "component-or-screen" },
            },
          ]);
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return {
                  stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n',
                  stderr: "",
                  code: 0,
                };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("returns an api key label for claude api key auth", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities({ tokenSource: "ANTHROPIC_AUTH_TOKEN" }),
          );
          assert.strictEqual(status.status, "ready");
          assert.strictEqual(status.auth.status, "authenticated");
          assert.strictEqual(status.auth.type, "apiKey");
          assert.strictEqual(status.auth.label, "Claude API Key");
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return {
                  stdout: '{"loggedIn":true,"authMethod":"api-key"}\n',
                  stderr: "",
                  code: 0,
                };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("returns unavailable when claude is missing", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          );
          assert.strictEqual(status.status, "error");
          assert.strictEqual(status.installed, false);
          assert.strictEqual(status.auth.status, "unknown");
          assert.strictEqual(
            status.message,
            "Claude Agent CLI (`claude`) is not installed or not on PATH. Install Claude Code from https://claude.com/product/claude-code and run `claude` to sign in.",
          );
        }).pipe(Effect.provide(failingSpawnerLayer("spawn claude ENOENT"))),
      );

      it.effect("returns error when version check fails with non-zero exit code", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          );
          assert.strictEqual(status.status, "error");
          assert.strictEqual(status.installed, true);
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version")
                return {
                  stdout: "",
                  stderr: "Something went wrong",
                  code: 1,
                };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect(
        "reports signed out when Claude initialization is unavailable and auth is false",
        () =>
          Effect.gen(function* () {
            const status = yield* checkClaudeProviderStatus(
              defaultClaudeSettings,
              noClaudeCapabilities,
            );
            assert.strictEqual(status.status, "warning");
            assert.strictEqual(status.installed, true);
            assert.strictEqual(status.auth.status, "unauthenticated");
            assert.strictEqual(
              status.message,
              "Claude is not signed in. Run `claude auth login` to sign in.",
            );
          }).pipe(
            Effect.provide(
              mockSpawnerLayer((args) => {
                const joined = args.join(" ");
                if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
                if (joined === "auth status")
                  return {
                    stdout: '{"loggedIn":false}\n',
                    stderr: "",
                    code: 1,
                  };
                throw new Error(`Unexpected args: ${joined}`);
              }),
            ),
          ),
      );
    });
  },
);
