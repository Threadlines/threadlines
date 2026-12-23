import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerSettings,
} from "@threadlines/contracts";
import { createModelSelection } from "@threadlines/shared/model";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { ServerConfig } from "./config.ts";
import {
  CLAUDE_TOKEN_REFUSED_DETAIL,
  readUsageSwitchConfiguration,
  redactServerSettingsForClient,
  resolveSourceControlWriterModelSelection,
  ServerSettingsLive,
  ServerSettingsService,
} from "./serverSettings.ts";

const makeServerSettingsLayer = () =>
  ServerSettingsLive.pipe(
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "threadlines-server-settings-test-",
        }),
      ),
    ),
  );

it.layer(NodeServices.layer)("server settings", (it) => {
  it.effect(
    "distinguishes unreadable account caps and preserves unrelated settings on repair",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { settingsPath } = yield* ServerConfig;
        const settings = yield* ServerSettingsService;
        const raw = JSON.stringify({
          continueAfterRestart: true,
          usageSwitchAccounts: [{ instanceId: "claudeAgent", capPercent: -1 }],
        });
        yield* fs.writeFileString(settingsPath, raw);
        const blocked = [ProviderInstanceId.make("claudeAgent")];
        assert.deepEqual(yield* readUsageSwitchConfiguration(settings), { blocked });
        assert.strictEqual((yield* settings.readStored).usageAnalyticsEnabled, false);
        assert.strictEqual((yield* settings.readStored).continueAfterRestart, true);
        const refused = yield* Effect.flip(
          settings.updateSettings({ usageAnalyticsEnabled: true }),
        );
        assert.match(refused.detail, /usageSwitchAccounts/);
        assert.strictEqual(yield* fs.readFileString(settingsPath), raw);
        assert.deepEqual(yield* readUsageSwitchConfiguration(settings), { blocked });
        yield* settings.updateSettings({ usageSwitchAccounts: [] });
        assert.deepEqual(yield* readUsageSwitchConfiguration(settings), {
          accounts: [],
          backups: [],
        });
        // Repairing invalid account caps preserves unrelated settings from disk.
        assert.strictEqual((yield* settings.readStored).continueAfterRestart, true);
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("drops an unreadable backup list without losing the caps beside it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { settingsPath } = yield* ServerConfig;
      const settings = yield* ServerSettingsService;
      const accounts = [{ instanceId: ProviderInstanceId.make("claudeAgent"), capPercent: 75 }];
      yield* fs.writeFileString(
        settingsPath,
        JSON.stringify({
          continueAfterRestart: true,
          usageSwitchAccounts: accounts,
          usageSwitchBackups: [{ instanceId: "codex" }],
        }),
      );

      assert.deepEqual(yield* readUsageSwitchConfiguration(settings), { accounts, backups: [] });
      assert.strictEqual((yield* settings.readStored).continueAfterRestart, true);
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("still blocks capped accounts when both switching lists are unreadable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { settingsPath } = yield* ServerConfig;
      const settings = yield* ServerSettingsService;
      yield* fs.writeFileString(
        settingsPath,
        JSON.stringify({
          usageSwitchAccounts: [{ instanceId: "claudeAgent", capPercent: -1 }],
          usageSwitchBackups: [{ instanceId: "codex" }],
        }),
      );

      assert.deepEqual(yield* readUsageSwitchConfiguration(settings), {
        blocked: [ProviderInstanceId.make("claudeAgent")],
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect(
    "refuses overwriting a syntactically broken file with defaults when caps are present",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { settingsPath } = yield* ServerConfig;
        const settings = yield* ServerSettingsService;
        const raw = '{"continueAfterRestart": true, "usageSwitchAccounts": [';
        yield* fs.writeFileString(settingsPath, raw);
        const refused = yield* Effect.flip(
          settings.updateSettingsChecked(() => Effect.succeed({ usageAnalyticsEnabled: true })),
        );
        assert.strictEqual(refused.written, false);
        assert.strictEqual(yield* fs.readFileString(settingsPath), raw);
        assert.deepEqual(yield* readUsageSwitchConfiguration(settings), { blocked: null });

        // Even replacing usageSwitchAccounts refuses to clobber a truncated file with defaults.
        const accounts = [{ instanceId: ProviderInstanceId.make("work"), capPercent: 75 }];
        const clobberRefused = yield* Effect.flip(
          settings.updateSettings({ usageSwitchAccounts: accounts }),
        );
        assert.match(clobberRefused.detail, /settings\.json could not be parsed/);
        assert.strictEqual(yield* fs.readFileString(settingsPath), raw);
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect(
    "refuses overwriting a syntactically corrupt file even when usageSwitchAccounts is absent",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { settingsPath } = yield* ServerConfig;
        const settings = yield* ServerSettingsService;
        const raw = '{"continueAfterRestart":true,"providerInstances":[';
        yield* fs.writeFileString(settingsPath, raw);
        assert.deepEqual(yield* readUsageSwitchConfiguration(settings), {
          accounts: [],
          backups: [],
        });
        const refused = yield* Effect.flip(
          settings.updateSettings({ usageAnalyticsEnabled: true }),
        );
        assert.match(refused.detail, /settings\.json could not be parsed/);
        assert.strictEqual(yield* fs.readFileString(settingsPath), raw);
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("recovers all distinct account IDs from a hand-edited list with duplicates", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { settingsPath } = yield* ServerConfig;
      const settings = yield* ServerSettingsService;
      yield* fs.writeFileString(
        settingsPath,
        `{
          // Both accounts may have reserves.
          "usageSwitchAccounts": [
            { "instanceId": " codex ", "capPercent": 80 },
            { "instanceId": "work" },
            { "instanceId": "codex", "capPercent": 65 },
          ],
        }`,
      );
      assert.deepEqual(yield* readUsageSwitchConfiguration(settings), {
        blocked: [ProviderInstanceId.make("codex"), ProviderInstanceId.make("work")],
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  for (const [description, raw, expected] of [
    [
      "unrelated value",
      '{"usageAnalyticsEnabled":"usageSwitchAccounts"}',
      { accounts: [], backups: [] },
    ],
    [
      "truncated list under an escaped key",
      String.raw`{"usageSwitch\u0041ccounts":[`,
      { blocked: null },
    ],
    ["wrong list shape", '{"usageSwitchAccounts": {}}', { blocked: null }],
    ["missing ID", '{"usageSwitchAccounts": [{"instanceId":"codex"}, {}]}', { blocked: null }],
    [
      "invalid ID",
      '{"usageSwitchAccounts": [{"instanceId":"codex"}, {"instanceId":"!"}]}',
      { blocked: null },
    ],
    [
      "escaped key",
      String.raw`{"usageSwitch\u0041ccounts":[{"instanceId":"codex","capPercent":101}]}`,
      { blocked: [ProviderInstanceId.make("codex")] },
    ],
  ] as const) {
    it.effect(`limits blocking to possible enrollments (${description})`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { settingsPath } = yield* ServerConfig;
        const settings = yield* ServerSettingsService;
        yield* fs.writeFileString(settingsPath, raw);
        assert.deepEqual(yield* readUsageSwitchConfiguration(settings), expected);
      }).pipe(Effect.provide(makeServerSettingsLayer())),
    );
  }

  it.effect("blocks all accounts when the settings file cannot be read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { settingsPath } = yield* ServerConfig;
      const settings = yield* ServerSettingsService;
      yield* fs.makeDirectory(settingsPath);
      assert.deepEqual(yield* readUsageSwitchConfiguration(settings), { blocked: null });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect(
    "seeds automatic storage only on a fresh install and honors turning it off after a restart",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig;
        const load = (freshInstall: boolean) =>
          Effect.gen(function* () {
            const settings = yield* ServerSettingsService;
            yield* settings.start;
            const initial = yield* settings.readStored;
            yield* settings.updateSettings({
              worktreeStorageMode: "manual",
              worktreeRebuildDependencies: false,
            });
            return initial;
          }).pipe(
            Effect.provide(
              Layer.fresh(ServerSettingsLive).pipe(
                Layer.provide(Layer.succeed(ServerConfig, { ...config, freshInstall })),
              ),
            ),
            Effect.scoped,
          );
        const fresh = yield* load(true);
        assert.strictEqual(fresh.worktreeStorageMode, "automatic");
        assert.strictEqual(fresh.worktreeRebuildDependencies, true);
        const restarted = yield* load(false);
        assert.strictEqual(restarted.worktreeStorageMode, "manual");
        assert.strictEqual(restarted.worktreeRebuildDependencies, false);
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );
  it.effect(
    "decodes legacy object-shaped textGenerationModelSelection.options from settings.json",
    () =>
      Effect.gen(function* () {
        const decode = Schema.decodeUnknownEffect(ServerSettings);

        const decoded = yield* decode({
          textGenerationModelSelection: {
            provider: ProviderDriverKind.make("codex"),
            model: "gpt-5.4-mini",
            options: { reasoningEffort: "low" },
          },
        });

        assert.deepEqual(decoded.textGenerationModelSelection, {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4-mini",
          options: [{ id: "reasoningEffort", value: "low" }],
        });
      }),
  );

  it.effect("deep merges nested settings updates without dropping siblings", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      yield* serverSettings.updateSettings({
        providers: {
          codex: {
            binaryPath: "/usr/local/bin/codex",
            homePath: "/Users/julius/.codex",
          },
          claudeAgent: {
            binaryPath: "/usr/local/bin/claude",
            customModels: ["claude-custom"],
          },
        },
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          options: createModelSelection(
            ProviderInstanceId.make("codex"),
            DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
            [
              { id: "reasoningEffort", value: "high" },
              { id: "fastMode", value: true },
            ],
          ).options!,
        },
      });

      const next = yield* serverSettings.updateSettings({
        providers: {
          codex: {
            binaryPath: "/opt/homebrew/bin/codex",
          },
        },
        textGenerationModelSelection: {
          options: [{ id: "fastMode", value: false }],
        },
      });

      assert.deepEqual(next.providers.codex, {
        enabled: true,
        binaryPath: "/opt/homebrew/bin/codex",
        homePath: "/Users/julius/.codex",
        shadowHomePath: "",
        customModels: [],
      });
      assert.deepEqual(next.providers.claudeAgent, {
        enabled: true,
        binaryPath: "/usr/local/bin/claude",
        homePath: "",
        accountFolder: "",
        customModels: ["claude-custom"],
        fallbackModel: [],
        launchArgs: "",
        maxConcurrentSubagents: "",
        maxSubagentsPerSession: "",
        maxSubagentSpawnDepth: "",
      });
      assert.deepEqual(
        next.textGenerationModelSelection,
        createModelSelection(
          ProviderInstanceId.make("codex"),
          DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          [
            { id: "reasoningEffort", value: "high" },
            { id: "fastMode", value: false },
          ],
        ),
      );
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("preserves model when switching providers via textGenerationModelSelection", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      // Start with Claude text generation selection
      yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-6",
          options: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            "claude-sonnet-4-6",
            [{ id: "effort", value: "high" }],
          ).options!,
        },
      });

      // Switch to Codex — the stale Claude "effort" in options must not
      // cause the update to lose the selected model.
      const next = yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
          options: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
            { id: "reasoningEffort", value: "high" },
          ]).options!,
        },
      });

      assert.deepEqual(
        next.textGenerationModelSelection,
        createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
          { id: "reasoningEffort", value: "high" },
        ]),
      );
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("preserves custom provider instance text generation selections", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [ProviderInstanceId.make("claude_openrouter")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            config: { customModels: ["openai/gpt-5.5"] },
          },
        },
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("claude_openrouter"),
          model: "openai/gpt-5.5",
        },
      });

      assert.deepEqual(next.textGenerationModelSelection, {
        instanceId: ProviderInstanceId.make("claude_openrouter"),
        model: "openai/gpt-5.5",
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("keeps backup text generation on a different provider than the primary", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4-mini",
        },
        textGenerationBackupModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        },
      });

      assert.deepEqual(next.textGenerationBackupModelSelection, {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-haiku-4-5",
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("clears backup text generation when no different provider is enabled", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        providers: {
          claudeAgent: { enabled: false },
          opencode: { enabled: false },
        },
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4-mini",
        },
        textGenerationBackupModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        },
      });

      assert.equal(next.textGenerationBackupModelSelection, null);
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect(
    "promotes the configured backup writing model before arbitrary fallback when the primary instance is retired or missing",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsService;

        const next = yield* serverSettings.updateSettings({
          textGenerationModelSelection: {
            instanceId: ProviderInstanceId.make("grok"),
            model: "grok-4",
          },
          textGenerationBackupModelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-haiku-4-5",
          },
        });

        assert.deepEqual(next.textGenerationModelSelection, {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-haiku-4-5",
        });
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("falls back past a provider turned off through its instance settings", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      // The UI turns Codex off on its instance; the legacy `providers.codex`
      // blob still says enabled, and must not win the fallback.
      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
          },
        },
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4-mini",
        },
      });

      assert.deepEqual(next.textGenerationModelSelection, {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-haiku-4-5",
      });

      // With every built-in default off, a second account still serves.
      const customOnly = yield* serverSettings.updateSettings({
        providerInstances: {
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
          },
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: false,
          },
          [ProviderInstanceId.make("codex_work")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
          },
        },
      });

      assert.deepEqual(customOnly.textGenerationModelSelection, {
        instanceId: ProviderInstanceId.make("codex_work"),
        model: "gpt-5.6-luna",
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("keeps a source control writer selection on an enabled provider", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        sourceControlWriterModelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-haiku-4-5",
        },
      });

      assert.deepEqual(next.sourceControlWriterModelSelection, {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-haiku-4-5",
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("clears the source control writer selection when its provider is disabled", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        providers: { claudeAgent: { enabled: false } },
        sourceControlWriterModelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-haiku-4-5",
        },
      });

      assert.equal(next.sourceControlWriterModelSelection, null);
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect(
    "uses explicit provider instance enabled state over legacy provider enabled state",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsService;
        const instanceId = ProviderInstanceId.make("claude_openrouter");

        const next = yield* serverSettings.updateSettings({
          providers: {
            claudeAgent: {
              enabled: false,
            },
          },
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              config: { customModels: ["openai/gpt-5.5"] },
            },
          },
          textGenerationModelSelection: {
            instanceId,
            model: "openai/gpt-5.5",
          },
        });

        assert.deepEqual(next.textGenerationModelSelection, {
          instanceId,
          model: "openai/gpt-5.5",
        });
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("preserves enabled text generation selections for non-built-in drivers", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;
      const instanceId = ProviderInstanceId.make("openrouter_text");

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("openrouter"),
            enabled: true,
            config: { customModels: ["openai/gpt-5.5"] },
          },
        },
        textGenerationModelSelection: {
          instanceId,
          model: "openai/gpt-5.5",
        },
      });

      assert.deepEqual(next.textGenerationModelSelection, {
        instanceId,
        model: "openai/gpt-5.5",
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("never lets a community agent be the writing model", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;
      const community = ProviderInstanceId.make("acp_goose");

      // Picked directly, and the only other agent turned on: still not used.
      const next = yield* serverSettings.updateSettings({
        providers: { codex: { enabled: false }, claudeAgent: { enabled: true } },
        providerInstances: {
          [community]: {
            driver: ProviderDriverKind.make("acpRegistry"),
            enabled: true,
            config: { agentId: "goose" },
          },
        },
        textGenerationModelSelection: { instanceId: community, model: "default" },
      });

      assert.equal(next.textGenerationModelSelection.instanceId, "claudeAgent");
      assert.isNull(next.textGenerationBackupModelSelection);
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("drops stale text generation options when resetting model selection", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          options: createModelSelection(
            ProviderInstanceId.make("codex"),
            DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
            [
              { id: "reasoningEffort", value: "high" },
              { id: "fastMode", value: true },
            ],
          ).options!,
        },
      });

      const next = yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.instanceId,
          model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
        },
      });

      assert.deepEqual(next.textGenerationModelSelection, {
        instanceId: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.instanceId,
        model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("replaces provider instance maps when clearing optional fields", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;
      const codexId = ProviderInstanceId.make("codex");

      yield* serverSettings.updateSettings({
        providerInstances: {
          [codexId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex Work",
            accentColor: "#7c3aed",
            enabled: true,
            config: { homePath: "~/.codex" },
          },
        },
      });

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [codexId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex Work",
            enabled: true,
            config: { homePath: "~/.codex" },
          },
        },
      });

      assert.deepEqual(next.providerInstances[codexId], {
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex Work",
        enabled: true,
        config: { homePath: "~/.codex" },
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("trims provider path settings when updates are applied", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        providers: {
          codex: {
            binaryPath: "  /opt/homebrew/bin/codex  ",
            homePath: "   ",
          },
          claudeAgent: {
            binaryPath: "  /opt/homebrew/bin/claude  ",
          },
          opencode: {
            binaryPath: "  /opt/homebrew/bin/opencode  ",
            serverUrl: "  http://127.0.0.1:4096  ",
            serverPassword: "  secret-password  ",
          },
        },
      });

      assert.deepEqual(next.providers.codex, {
        enabled: true,
        binaryPath: "/opt/homebrew/bin/codex",
        homePath: "",
        shadowHomePath: "",
        customModels: [],
      });
      assert.deepEqual(next.providers.claudeAgent, {
        enabled: true,
        binaryPath: "/opt/homebrew/bin/claude",
        homePath: "",
        accountFolder: "",
        customModels: [],
        fallbackModel: [],
        launchArgs: "",
        maxConcurrentSubagents: "",
        maxSubagentsPerSession: "",
        maxSubagentSpawnDepth: "",
      });
      assert.deepEqual(next.providers.opencode, {
        enabled: false,
        binaryPath: "/opt/homebrew/bin/opencode",
        serverUrl: "http://127.0.0.1:4096",
        serverPassword: "secret-password",
        accountFolder: "",
        customModels: [],
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("trims observability settings when updates are applied", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        addProjectBaseDirectory: "  ~/Development  ",
        observability: {
          otlpTracesUrl: "  http://localhost:4318/v1/traces  ",
          otlpMetricsUrl: "  http://localhost:4318/v1/metrics  ",
        },
      });

      assert.equal(next.addProjectBaseDirectory, "~/Development");
      assert.deepEqual(next.observability, {
        otlpTracesUrl: "http://localhost:4318/v1/traces",
        otlpMetricsUrl: "http://localhost:4318/v1/metrics",
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("defaults blank binary paths to provider executables", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        providers: {
          codex: {
            binaryPath: "   ",
          },
          claudeAgent: {
            binaryPath: "",
          },
        },
      });

      assert.equal(next.providers.codex.binaryPath, "codex");
      assert.equal(next.providers.claudeAgent.binaryPath, "claude");
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("writes only non-default server settings to disk", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;
      const serverConfig = yield* ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const next = yield* serverSettings.updateSettings({
        addProjectBaseDirectory: "~/Development",
        observability: {
          otlpTracesUrl: "http://localhost:4318/v1/traces",
          otlpMetricsUrl: "http://localhost:4318/v1/metrics",
        },
        providers: {
          codex: {
            binaryPath: "/opt/homebrew/bin/codex",
          },
          opencode: {
            serverUrl: "http://127.0.0.1:4096",
            serverPassword: "secret-password",
          },
        },
        automaticGitFetchInterval: Duration.seconds(10),
      });

      assert.equal(next.providers.codex.binaryPath, "/opt/homebrew/bin/codex");

      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      // @effect-diagnostics-next-line preferSchemaOverJson:off
      assert.deepEqual(JSON.parse(raw), {
        addProjectBaseDirectory: "~/Development",
        observability: {
          otlpTracesUrl: "http://localhost:4318/v1/traces",
          otlpMetricsUrl: "http://localhost:4318/v1/metrics",
        },
        providers: {
          codex: {
            binaryPath: "/opt/homebrew/bin/codex",
          },
          opencode: {
            serverUrl: "http://127.0.0.1:4096",
            serverPassword: "secret-password",
          },
        },
        automaticGitFetchInterval: 10_000,
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("stores sensitive provider instance environment values outside settings.json", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;
      const serverConfig = yield* ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const instanceId = ProviderInstanceId.make("codex_personal");

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            environment: [
              { name: "OPENROUTER_API_KEY", value: "sk-or-secret", sensitive: true },
              { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
            ],
            config: {},
          },
        },
      });

      assert.deepEqual(next.providerInstances[instanceId]?.environment, [
        {
          name: "OPENROUTER_API_KEY",
          value: "sk-or-secret",
          sensitive: true,
          valueRedacted: true,
        },
        { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
      ]);

      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      assert.notInclude(raw, "sk-or-secret");
      // @effect-diagnostics-next-line preferSchemaOverJson:off
      assert.deepEqual(JSON.parse(raw).providerInstances.codex_personal.environment, [
        {
          name: "OPENROUTER_API_KEY",
          value: "",
          sensitive: true,
          valueRedacted: true,
        },
        { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
      ]);

      const roundTripped = yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex Personal",
            environment: [
              { name: "OPENROUTER_API_KEY", value: "", sensitive: true, valueRedacted: true },
              { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
            ],
            config: {},
          },
        },
      });

      assert.equal(
        roundTripped.providerInstances[instanceId]?.environment?.[0]?.value,
        "sk-or-secret",
      );
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("keeps an Antigravity key secret even when a client forgets to mark it", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;
      const serverConfig = yield* ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const instanceId = ProviderInstanceId.make("antigravity_work");
      const secretFiles = fileSystem
        .readDirectory(serverConfig.secretsDir)
        .pipe(Effect.map((names) => names.filter((name) => name.startsWith("provider-env-"))));

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("antigravity"),
            environment: [{ name: "gemini_api_key", value: "AIza-test-secret", sensitive: false }],
            config: { authMethod: "gemini-api-key" },
          },
        },
      });

      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      assert.notInclude(raw, "AIza-test-secret");
      assert.deepEqual(
        redactServerSettingsForClient(next).providerInstances[instanceId]?.environment,
        [{ name: "gemini_api_key", value: "", sensitive: true, valueRedacted: true }],
      );
      assert.lengthOf(yield* secretFiles, 1);

      // Removing the account removes its key, once the settings without it are saved.
      yield* serverSettings.updateSettingsWith((current) => {
        const { [instanceId]: _removed, ...providerInstances } = current.providerInstances;
        return Effect.succeed({ providerInstances });
      });
      assert.lengthOf(yield* secretFiles, 0);
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("takes saved Claude tokens off disk at start-up and refuses new ones", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;
      const serverConfig = yield* ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const secretName = (instanceId: string, name: string) =>
        `provider-env-${Buffer.from(instanceId).toString("base64url")}-${Buffer.from(name).toString("base64url")}`;
      const claudeTokenSecret = secretName("claudeAgent", "CLAUDE_CODE_OAUTH_TOKEN");
      const renamedTokenSecret = secretName("claude_work", "ANTHROPIC_AUTH_TOKEN");
      const otherSecret = secretName("codex_personal", "OPENROUTER_API_KEY");
      const secretFiles = fileSystem
        .readDirectory(serverConfig.secretsDir)
        .pipe(Effect.map((names) => names.filter((name) => name.startsWith("provider-env-"))));
      const writeSecret = (name: string, value: string) =>
        fileSystem.writeFileString(`${serverConfig.secretsDir}/${name}`, value);

      // What an older version left: a saved token, the same token kept under
      // another name, one half-written when the app stopped, one pasted as
      // plain text, and settings that are not tokens, one from a newer version.
      yield* fileSystem.makeDirectory(serverConfig.secretsDir, { recursive: true });
      yield* writeSecret(`${claudeTokenSecret}.bin`, "sk-ant-oat01-saved");
      yield* writeSecret(`${claudeTokenSecret}.bin.0b1c.tmp`, "sk-ant-oat01-half");
      yield* writeSecret(`${renamedTokenSecret}.bin`, "sk-ant-oat01-renamed");
      yield* writeSecret(`${otherSecret}.bin`, "sk-or-kept");
      const redacted = { value: "", sensitive: true, valueRedacted: true };
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({
          aSettingFromANewerVersion: { kept: true },
          providerInstances: {
            claudeAgent: {
              driver: "claudeAgent",
              environment: [
                { name: "CLAUDE_CODE_OAUTH_TOKEN", ...redacted },
                { name: "KEEP_ME", value: "kept", sensitive: false },
              ],
              config: {},
            },
            claude_work: {
              driver: "claudeAgent",
              environment: [{ name: "ANTHROPIC_AUTH_TOKEN", ...redacted }],
              config: {},
            },
            codex_personal: {
              driver: "codex",
              environment: [
                { name: "OPENROUTER_API_KEY", ...redacted },
                { name: "NOTES", value: "sk-ant-oat01-pasted", sensitive: false },
              ],
              config: {},
            },
          },
        }),
      );

      yield* serverSettings.start;

      const settings = yield* serverSettings.getSettings;
      const environmentOf = (instanceId: string) =>
        settings.providerInstances[ProviderInstanceId.make(instanceId)]?.environment;
      assert.deepEqual(environmentOf("claudeAgent"), [
        { name: "KEEP_ME", value: "kept", sensitive: false },
      ]);
      assert.deepEqual(environmentOf("claude_work"), []);
      assert.deepEqual(environmentOf("codex_personal"), [
        { name: "OPENROUTER_API_KEY", value: "sk-or-kept", sensitive: true, valueRedacted: true },
      ]);
      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      assert.notInclude(raw, "CLAUDE_CODE_OAUTH_TOKEN");
      assert.notInclude(raw, "ANTHROPIC_AUTH_TOKEN");
      assert.notInclude(raw, "sk-ant-oat01");
      assert.include(raw, "aSettingFromANewerVersion");
      assert.deepEqual(yield* secretFiles, [`${otherSecret}.bin`]);

      // A new token is refused, even dressed up as a stored value; the empty
      // mask "Use Claude sign-in" writes is not.
      const claudeAgent = ProviderInstanceId.make("claudeAgent");
      const saveClaudeEnvironment = (
        environment: ReadonlyArray<{
          name: string;
          value: string;
          sensitive: boolean;
          valueRedacted?: boolean;
        }>,
      ) =>
        serverSettings.updateSettings({
          providerInstances: {
            [claudeAgent]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              environment,
              config: {},
            },
          },
        });
      for (const variable of [
        { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "sk-ant-oat01-new", sensitive: true },
        {
          name: "ANTHROPIC_AUTH_TOKEN",
          value: "sk-ant-oat01-new",
          sensitive: false,
          valueRedacted: true,
        },
      ]) {
        const refused = yield* Effect.flip(saveClaudeEnvironment([variable]));
        assert.equal(refused.detail, CLAUDE_TOKEN_REFUSED_DETAIL);
      }
      const masked = yield* saveClaudeEnvironment([
        { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "", sensitive: false },
      ]);
      assert.deepEqual(masked.providerInstances[claudeAgent]?.environment, [
        { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "", sensitive: false },
      ]);
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("cleans Claude tokens from a settings file it can't otherwise read", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;
      const serverConfig = yield* ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const secretName = (instanceId: string, name: string) =>
        `provider-env-${Buffer.from(instanceId).toString("base64url")}-${Buffer.from(name).toString("base64url")}`;
      const tokenLeftover = `${secretName("claudeAgent", "ANTHROPIC_AUTH_TOKEN")}.bin.9f.tmp`;
      const otherLeftover = `${secretName("codex", "OPENROUTER_API_KEY")}.bin.9f.tmp`;
      yield* fileSystem.makeDirectory(serverConfig.secretsDir, { recursive: true });
      yield* fileSystem.writeFileString(
        `${serverConfig.secretsDir}/${tokenLeftover}`,
        "sk-ant-oat01-half",
      );
      yield* fileSystem.writeFileString(
        `${serverConfig.secretsDir}/${otherLeftover}`,
        "sk-or-half",
      );
      // A value this version rejects makes it load defaults; the file must
      // still lose its token and keep everything else exactly.
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({
          autoArchiveInactiveThreadsDays: "not a number",
          aNote: "keep ,] literally",
          providerInstances: {
            claudeAgent: {
              driver: "claudeAgent",
              environment: [{ name: "NOTES", value: "sk-ant-oat01-plain", sensitive: false }],
              config: {},
            },
          },
        }),
      );

      yield* serverSettings.start;

      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      assert.notInclude(raw, "sk-ant-oat01");
      assert.include(raw, '"keep ,] literally"');
      assert.include(raw, '"not a number"');
      const leftovers = yield* fileSystem.readDirectory(serverConfig.secretsDir);
      assert.deepEqual(
        leftovers.filter((name) => name.endsWith(".tmp")),
        [otherLeftover],
      );
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("validates and persists custom worktreesDirectory paths", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService;

      const updated = yield* serverSettings.updateSettings({
        worktreesDirectory: "~/custom-worktrees",
      });
      assert.equal(updated.worktreesDirectory, "~/custom-worktrees");

      const invalidRelative = yield* serverSettings
        .updateSettings({ worktreesDirectory: "./relative-worktrees" })
        .pipe(Effect.exit);
      assert.equal(invalidRelative._tag, "Failure");

      const invalidRoot = yield* serverSettings
        .updateSettings({ worktreesDirectory: "/" })
        .pipe(Effect.exit);
      assert.equal(invalidRoot._tag, "Failure");

      const invalidDotGit = yield* serverSettings
        .updateSettings({ worktreesDirectory: "/tmp/repo/.git/wt" })
        .pipe(Effect.exit);
      assert.equal(invalidDotGit._tag, "Failure");

      const cleared = yield* serverSettings.updateSettings({ worktreesDirectory: "" });
      assert.equal(cleared.worktreesDirectory, "");
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect(
    "migrates legacy plaintext always-sensitive Grok and Muse keys into the secret store on unrelated Settings edits without data loss",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "threadlines-sensitive-upgrade-",
        });
        const configLayer = ServerConfig.layerTest(process.cwd(), tempDir);
        const makeServiceLayer = () => ServerSettingsLive.pipe(Layer.provideMerge(configLayer));

        const grokId = ProviderInstanceId.make("grok");
        const museId = ProviderInstanceId.make("muse");
        const settingsPath = yield* Effect.map(ServerConfig, (config) => config.settingsPath).pipe(
          Effect.provide(configLayer),
        );
        yield* fileSystem.makeDirectory(settingsPath.slice(0, settingsPath.lastIndexOf("/")), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          settingsPath,
          JSON.stringify({
            providerInstances: {
              grok: {
                driver: "grok",
                enabled: true,
                environment: [
                  { name: "xai_api_key", value: "xai-legacy-1", sensitive: false },
                  { name: "GROK_CODE_XAI_API_KEY", value: "xai-legacy-2", sensitive: false },
                ],
                config: {},
              },
              muse: {
                driver: "muse",
                enabled: true,
                environment: [{ name: "meta_api_key", value: "meta-legacy-1", sensitive: false }],
                config: {},
              },
            },
          }),
        );

        // Session 1: client reads redacted settings and saves an unrelated provider edit.
        yield* Effect.gen(function* () {
          const service = yield* ServerSettingsService;
          yield* service.start;
          const raw = yield* service.getSettings;
          const clientView = redactServerSettingsForClient(raw);

          assert.deepEqual(clientView.providerInstances[grokId]?.environment, [
            { name: "xai_api_key", value: "", sensitive: true, valueRedacted: true },
            { name: "GROK_CODE_XAI_API_KEY", value: "", sensitive: true, valueRedacted: true },
          ]);
          assert.deepEqual(clientView.providerInstances[museId]?.environment, [
            { name: "meta_api_key", value: "", sensitive: true, valueRedacted: true },
          ]);

          yield* service.updateSettings({
            providerInstances: {
              ...clientView.providerInstances,
              [grokId]: {
                ...clientView.providerInstances[grokId]!,
                displayName: "Work Grok",
              },
            },
          });
        }).pipe(Effect.provide(makeServiceLayer()));

        // Plaintext keys must be gone from settings.json on disk.
        const persistedJson = yield* fileSystem.readFileString(settingsPath);
        assert.notInclude(persistedJson, "xai-legacy-1");
        assert.notInclude(persistedJson, "xai-legacy-2");
        assert.notInclude(persistedJson, "meta-legacy-1");

        // Session 2 (fresh restart): provider runtimes still receive every original key.
        yield* Effect.gen(function* () {
          const service = yield* ServerSettingsService;
          yield* service.start;
          const reloaded = yield* service.getSettings;

          assert.equal(
            reloaded.providerInstances[grokId]?.environment?.find((v) => v.name === "xai_api_key")
              ?.value,
            "xai-legacy-1",
          );
          assert.equal(
            reloaded.providerInstances[grokId]?.environment?.find(
              (v) => v.name === "GROK_CODE_XAI_API_KEY",
            )?.value,
            "xai-legacy-2",
          );
          assert.equal(
            reloaded.providerInstances[museId]?.environment?.find((v) => v.name === "meta_api_key")
              ?.value,
            "meta-legacy-1",
          );
        }).pipe(Effect.provide(makeServiceLayer()));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "preserves always-sensitive secrets when unchecking Sensitive, renaming capitalization, or migrating duplicate legacy rows",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "threadlines-sensitive-edges-",
        });
        const configLayer = ServerConfig.layerTest(process.cwd(), tempDir);
        const makeServiceLayer = () => ServerSettingsLive.pipe(Layer.provideMerge(configLayer));

        const museId = ProviderInstanceId.make("muse");
        const grokId = ProviderInstanceId.make("grok");
        const settingsPath = yield* Effect.map(ServerConfig, (config) => config.settingsPath).pipe(
          Effect.provide(configLayer),
        );
        yield* fileSystem.makeDirectory(settingsPath.slice(0, settingsPath.lastIndexOf("/")), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          settingsPath,
          JSON.stringify({
            providerInstances: {
              muse: {
                driver: "muse",
                enabled: true,
                environment: [
                  { name: "meta_api_key", value: "meta-old", sensitive: false },
                  { name: "meta_api_key", value: "meta-effective", sensitive: false },
                ],
                config: {},
              },
              grok: {
                driver: "grok",
                enabled: true,
                environment: [{ name: "xai_api_key", value: "xai-stored", sensitive: false }],
                config: {},
              },
            },
          }),
        );

        // Session 1:
        // - Muse duplicate legacy rows: rename casing `meta_api_key` -> `META_API_KEY` on save.
        //   Must migrate the LAST (effective) row `meta-effective`, not `meta-old`.
        // - Grok: migrate first, then uncheck Sensitive (`{ sensitive: false, value: "", valueRedacted: false }`),
        //   then rename casing `xai_api_key` -> `XAI_API_KEY` after migration.
        yield* Effect.gen(function* () {
          const service = yield* ServerSettingsService;
          yield* service.start;
          const clientView = redactServerSettingsForClient(yield* service.getSettings);

          // Step 1a: rename Muse casing directly from legacy plaintext (with duplicate rows),
          // and round-trip Grok placeholder to migrate it into secretStore first.
          yield* service.updateSettings({
            providerInstances: {
              ...clientView.providerInstances,
              [museId]: {
                ...clientView.providerInstances[museId]!,
                environment: [
                  { name: "META_API_KEY", value: "", sensitive: true, valueRedacted: true },
                ],
              },
            },
          });

          // Step 1b: unchecking Sensitive on both saved keys must NOT erase them.
          yield* service.updateSettings({
            providerInstances: {
              [museId]: {
                ...clientView.providerInstances[museId]!,
                environment: [
                  { name: "META_API_KEY", value: "", sensitive: false, valueRedacted: false },
                ],
              },
              [grokId]: {
                ...clientView.providerInstances[grokId]!,
                environment: [
                  { name: "xai_api_key", value: "", sensitive: false, valueRedacted: false },
                ],
              },
            },
          });

          // Step 1c: rename already-migrated Grok key `xai_api_key` -> `XAI_API_KEY`.
          yield* service.updateSettings({
            providerInstances: {
              [museId]: {
                ...clientView.providerInstances[museId]!,
                environment: [
                  { name: "META_API_KEY", value: "", sensitive: true, valueRedacted: true },
                ],
              },
              [grokId]: {
                ...clientView.providerInstances[grokId]!,
                environment: [
                  { name: "XAI_API_KEY", value: "", sensitive: true, valueRedacted: true },
                ],
              },
            },
          });
        }).pipe(Effect.provide(makeServiceLayer()));

        // Session 2 (fresh restart): both keys survive with their exact effective values.
        yield* Effect.gen(function* () {
          const service = yield* ServerSettingsService;
          yield* service.start;
          const reloaded = yield* service.getSettings;

          assert.deepEqual(reloaded.providerInstances[museId]?.environment, [
            { name: "META_API_KEY", value: "meta-effective", sensitive: true, valueRedacted: true },
          ]);
          assert.deepEqual(reloaded.providerInstances[grokId]?.environment, [
            { name: "XAI_API_KEY", value: "xai-stored", sensitive: true, valueRedacted: true },
          ]);
        }).pipe(Effect.provide(makeServiceLayer()));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "does not reactivate an earlier key superseded by an empty row and preserves pre-save bytes on same-save rename",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "threadlines-sensitive-empty-override-",
        });
        const configLayer = ServerConfig.layerTest(process.cwd(), tempDir);
        const makeServiceLayer = () => ServerSettingsLive.pipe(Layer.provideMerge(configLayer));

        const museId = ProviderInstanceId.make("muse");
        const grokId = ProviderInstanceId.make("grok");
        const settingsPath = yield* Effect.map(ServerConfig, (config) => config.settingsPath).pipe(
          Effect.provide(configLayer),
        );
        yield* fileSystem.makeDirectory(settingsPath.slice(0, settingsPath.lastIndexOf("/")), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          settingsPath,
          JSON.stringify({
            providerInstances: {
              muse: {
                driver: "muse",
                enabled: true,
                environment: [
                  { name: "META_API_KEY", value: "meta-cleared", sensitive: false },
                  { name: "META_API_KEY", value: "", sensitive: false },
                ],
                config: {},
              },
              grok: {
                driver: "grok",
                enabled: true,
                environment: [{ name: "xai_api_key", value: "xai-original", sensitive: false }],
                config: {},
              },
            },
          }),
        );

        yield* Effect.gen(function* () {
          const service = yield* ServerSettingsService;
          yield* service.start;
          const clientView = redactServerSettingsForClient(yield* service.getSettings);

          // Unrelated save must NOT reactivate `meta-cleared` because the last row is empty.
          // Also migrate Grok `xai_api_key` into secretStore first.
          yield* service.updateSettings({
            providerInstances: {
              ...clientView.providerInstances,
              [museId]: {
                ...clientView.providerInstances[museId]!,
                displayName: "Muse",
              },
            },
          });

          // Same-save overwrite of old spelling + renamed placeholder must keep `xai-original`
          // on `XAI_API_KEY` rather than copying the replacement `xai-new` written earlier in the loop.
          yield* service.updateSettings({
            providerInstances: {
              [grokId]: {
                ...clientView.providerInstances[grokId]!,
                environment: [
                  { name: "xai_api_key", value: "xai-new", sensitive: true },
                  { name: "XAI_API_KEY", value: "", sensitive: true, valueRedacted: true },
                ],
              },
            },
          });
        }).pipe(Effect.provide(makeServiceLayer()));

        yield* Effect.gen(function* () {
          const service = yield* ServerSettingsService;
          yield* service.start;
          const reloaded = yield* service.getSettings;

          const museValues = (reloaded.providerInstances[museId]?.environment ?? []).map(
            (v) => v.value,
          );
          assert.notInclude(museValues, "meta-cleared");
          assert.equal(
            reloaded.providerInstances[grokId]?.environment?.find((v) => v.name === "xai_api_key")
              ?.value,
            "xai-new",
          );
          assert.equal(
            reloaded.providerInstances[grokId]?.environment?.find((v) => v.name === "XAI_API_KEY")
              ?.value,
            "xai-original",
          );
        }).pipe(Effect.provide(makeServiceLayer()));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "persists sourceControlProjectOverrides sparsely, merges fields without clobbering siblings, and resolves project writer models",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsService;
        const config = yield* ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const projectA = ProjectId.make("project-a");
        const projectB = ProjectId.make("project-b");

        yield* serverSettings.start;

        // Configure a computer-level dedicated writer model and apply independent per-field patches to projectA.
        yield* serverSettings.updateSettings({
          sourceControlWriterModelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-haiku-4-5",
          },
          sourceControlProjectOverrides: {
            [projectA]: {
              branchPrefix: "",
              writerModelSelection: null,
            },
          },
        });
        const merged = yield* serverSettings.updateSettings({
          sourceControlProjectOverrides: {
            [projectA]: {
              defaultCommitAction: "commit_push",
            },
            [projectB]: {
              writerModelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-5.4",
              },
            },
          },
        });

        assert.deepEqual(merged.sourceControlProjectOverrides[projectA], {
          branchPrefix: "",
          writerModelSelection: null,
          defaultCommitAction: "commit_push",
        });

        // Explicit `null` on projectA disables the computer's dedicated writer model for projectA.
        assert.deepEqual(
          resolveSourceControlWriterModelSelection(merged, projectA),
          merged.textGenerationModelSelection,
        );
        // ProjectB uses its own dedicated enabled writer model.
        assert.deepEqual(resolveSourceControlWriterModelSelection(merged, projectB), {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        });
        // An unconfigured project inherits the computer's dedicated writer model.
        assert.deepEqual(
          resolveSourceControlWriterModelSelection(merged, ProjectId.make("project-other")),
          {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-haiku-4-5",
          },
        );

        // Persisted settings.json retains explicit empty string and null overrides.
        const rawAfterSet = JSON.parse(yield* fs.readFileString(config.settingsPath)) as {
          sourceControlProjectOverrides?: Record<string, unknown>;
        };
        assert.deepEqual(rawAfterSet.sourceControlProjectOverrides?.[projectA], {
          branchPrefix: "",
          writerModelSelection: null,
          defaultCommitAction: "commit_push",
        });

        // Clearing fields and deleting projectB prunes empty entries and omits the key from disk.
        const cleared = yield* serverSettings.updateSettings({
          sourceControlProjectOverrides: {
            [projectA]: {
              clear: ["branchPrefix", "writerModelSelection", "defaultCommitAction"],
            },
            [projectB]: null,
          },
        });
        assert.deepEqual(cleared.sourceControlProjectOverrides, {});
        const rawAfterClear = JSON.parse(yield* fs.readFileString(config.settingsPath)) as {
          sourceControlProjectOverrides?: unknown;
        };
        assert.strictEqual(rawAfterClear.sourceControlProjectOverrides, undefined);
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );
});
