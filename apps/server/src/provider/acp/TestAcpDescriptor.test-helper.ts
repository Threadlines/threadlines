/**
 * Test-only `AcpProviderDescriptor` fixture used by the generic ACP tests
 * (`AcpAdapter.test.ts`, `AcpProviderDriver.test.ts`,
 * `AcpProviderRuntime.test.ts`, `AcpTextGeneration.test.ts`).
 *
 * Exercises every generic ACP capability (extension requests/notifications,
 * parameterized model config options, standby pooling, early start, installer
 * repair/update, isolated text generation) against the mock ACP agent.
 *
 * @module provider/acp/TestAcpDescriptor.test-helper
 */
import {
  CursorSettings,
  type ModelCapabilities,
  ProviderDriverKind,
  type ProviderOptionSelection,
  type UserInputQuestion,
} from "@threadlines/contracts";
import {
  createModelCapabilities,
  getProviderOptionBooleanSelectionValue,
  getProviderOptionStringSelectionValue,
} from "@threadlines/shared/model";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/schema";
import { SessionConfigOption } from "effect-acp/schema";

import { makeProviderMaintenanceCapabilities } from "../providerMaintenance.ts";
import { buildBooleanOptionDescriptor, buildSelectOptionDescriptor } from "../providerSnapshot.ts";
import type {
  AcpConfigUpdate,
  AcpModelOptionMapping,
  AcpModelOptions,
  AcpProviderDescriptor,
} from "./AcpProviderDescriptor.ts";
import {
  EMPTY_ACP_MODEL_CAPABILITIES,
  flattenSessionConfigSelectOptions,
  type AcpSelectChoice,
} from "./AcpProviderModels.ts";
import type { AcpSessionRuntimeShape, AcpSpawnInput } from "./AcpSessionRuntime.ts";

const decodeCursorSettings = Schema.decodeSync(CursorSettings);
const TEST_ACP_DRIVER_KIND = ProviderDriverKind.make("cursor");

const TEST_SHELL_INSTALL = {
  executable: "bash",
  args: ["-c", "curl https://cursor.com/install -fsS | bash"],
  lockKey: "cursor-agent",
  displayCommand: "curl https://cursor.com/install -fsS | bash",
} as const;

const AskQuestionRequest = Schema.Struct({
  toolCallId: Schema.String,
  title: Schema.optional(Schema.String),
  questions: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      prompt: Schema.String,
      options: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String })),
      allowMultiple: Schema.optional(Schema.Boolean),
    }),
  ),
});

const TodoEntry = Schema.Struct({
  id: Schema.optional(Schema.String),
  content: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  status: Schema.optional(Schema.String),
});

const CreatePlanRequest = Schema.Struct({
  toolCallId: Schema.String,
  name: Schema.optional(Schema.String),
  overview: Schema.optional(Schema.String),
  plan: Schema.String,
  todos: Schema.Array(TodoEntry),
});

const UpdateTodosRequest = Schema.Struct({
  toolCallId: Schema.String,
  todos: Schema.Array(TodoEntry),
  merge: Schema.Boolean,
});

function extractAskQuestions(
  params: typeof AskQuestionRequest.Type,
): ReadonlyArray<UserInputQuestion> {
  return params.questions.map((question) => ({
    id: question.id,
    header: "Question",
    question: question.prompt,
    multiSelect: question.allowMultiple === true,
    options:
      question.options.length > 0
        ? question.options.map((option) => ({ label: option.label, description: option.label }))
        : [{ label: "OK", description: "Continue" }],
  }));
}

function normalizeReasoning(value: string | null | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  switch (normalized) {
    case "none":
    case "minimal":
    case "low":
    case "medium":
    case "high":
    case "max":
      return normalized;
    case "xhigh":
    case "extra-high":
    case "extra high":
      return "xhigh";
    default:
      return undefined;
  }
}

function normalizeToken(value: string | null | undefined): string {
  return (
    value
      ?.trim()
      .toLowerCase()
      .replace(/[\s_-]+/g, "-") ?? ""
  );
}

function isBooleanLike(option: EffectAcpSchema.SessionConfigOption): boolean {
  if (option.type === "boolean") return true;
  if (option.type !== "select") return false;
  const values = new Set(
    flattenSessionConfigSelectOptions(option).map((entry) => entry.value.trim().toLowerCase()),
  );
  return values.has("true") && values.has("false");
}

function getBooleanCurrent(
  option: EffectAcpSchema.SessionConfigOption | undefined,
): boolean | undefined {
  if (!option) return undefined;
  if (option.type === "boolean") return option.currentValue;
  if (option.type !== "select") return undefined;
  const normalized = option.currentValue?.trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  return undefined;
}

function findEffortOption(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
): EffectAcpSchema.SessionConfigOption | undefined {
  const candidates = configOptions.filter((option) => {
    if (option.type !== "select") return false;
    const id = option.id.trim().toLowerCase();
    const name = option.name.trim().toLowerCase();
    return (
      id === "effort" ||
      id === "reasoning" ||
      id === "reasoning_effort" ||
      name.includes("effort") ||
      name.includes("reasoning")
    );
  });
  return (
    candidates.find((o) => (o.category?.trim().toLowerCase() ?? "") === "model_option") ??
    candidates.find((o) => {
      const id = o.id.trim().toLowerCase();
      return id === "effort" || id === "reasoning_effort";
    }) ??
    candidates.find((o) => (o.category?.trim().toLowerCase() ?? "") === "thought_level") ??
    candidates[0]
  );
}

function findByModelConfig(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
  matcher: (o: EffectAcpSchema.SessionConfigOption) => boolean,
): EffectAcpSchema.SessionConfigOption | undefined {
  return configOptions.find((o) => o.category === "model_config" && matcher(o));
}

function findSelectValue(
  option: EffectAcpSchema.SessionConfigOption | undefined,
  matcher: (choice: AcpSelectChoice) => boolean,
): string | undefined {
  return flattenSessionConfigSelectOptions(option).find(matcher)?.value;
}

function findBooleanValue(
  option: EffectAcpSchema.SessionConfigOption | undefined,
  requested: boolean,
): string | boolean | undefined {
  if (!option) return undefined;
  if (option.type === "boolean") return requested;
  return findSelectValue(option, (choice) => normalizeToken(choice.value) === String(requested));
}

function buildTestCapabilities(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
): ModelCapabilities {
  if (!configOptions || configOptions.length === 0) return EMPTY_ACP_MODEL_CAPABILITIES;
  const reasoningConfig = findEffortOption(configOptions);
  const reasoningLevels =
    reasoningConfig?.type === "select"
      ? flattenSessionConfigSelectOptions(reasoningConfig).flatMap((entry) => {
          const normalized = normalizeReasoning(entry.value);
          if (!normalized) return [];
          return [
            {
              value: normalized,
              label: entry.name,
              ...(normalizeReasoning(reasoningConfig.currentValue) === normalized
                ? { isDefault: true }
                : {}),
            },
          ];
        })
      : [];
  const contextOption = findByModelConfig(configOptions, (o) => {
    const id = o.id.trim().toLowerCase();
    return id === "context" || id === "context_size" || o.name.toLowerCase().includes("context");
  });
  const contextOptions =
    contextOption?.type === "select"
      ? flattenSessionConfigSelectOptions(contextOption).map((entry) =>
          contextOption.currentValue === entry.value
            ? { value: entry.value, label: entry.name, isDefault: true }
            : { value: entry.value, label: entry.name },
        )
      : [];
  const fastOption = findByModelConfig(
    configOptions,
    (o) => o.id.trim().toLowerCase() === "fast" || o.name.toLowerCase().includes("fast"),
  );
  const thinkingOption =
    findByModelConfig(
      configOptions,
      (o) => o.id.trim().toLowerCase() === "thinking" || o.name.toLowerCase().includes("thinking"),
    ) ??
    configOptions.find(
      (o) =>
        (o.category?.trim().toLowerCase() ?? "") === "thought_level" &&
        (o.id.trim().toLowerCase() === "thinking" || o.name.toLowerCase().includes("thinking")) &&
        isBooleanLike(o),
    );
  const fastCurrent = getBooleanCurrent(fastOption);
  const thinkingCurrent = getBooleanCurrent(thinkingOption);
  return createModelCapabilities({
    optionDescriptors: [
      ...(reasoningLevels.length > 0
        ? [
            buildSelectOptionDescriptor({
              id: "reasoning",
              label: reasoningConfig?.name?.trim() || "Reasoning",
              options: reasoningLevels,
            }),
          ]
        : []),
      ...(contextOptions.length > 0
        ? [
            buildSelectOptionDescriptor({
              id: "contextWindow",
              label: contextOption?.name?.trim() || "Context Window",
              options: contextOptions,
            }),
          ]
        : []),
      ...(fastOption && isBooleanLike(fastOption)
        ? [
            buildBooleanOptionDescriptor({
              id: "fastMode",
              label: fastOption.name?.trim() || "Fast Mode",
              ...(typeof fastCurrent === "boolean" ? { currentValue: fastCurrent } : {}),
            }),
          ]
        : []),
      ...(thinkingOption && isBooleanLike(thinkingOption)
        ? [
            buildBooleanOptionDescriptor({
              id: "thinking",
              label: thinkingOption.name?.trim() || "Thinking",
              ...(typeof thinkingCurrent === "boolean" ? { currentValue: thinkingCurrent } : {}),
            }),
          ]
        : []),
    ],
  });
}

function resolveTestConfigUpdates(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): ReadonlyArray<AcpConfigUpdate> {
  if (!configOptions || configOptions.length === 0) return [];
  const updates: Array<AcpConfigUpdate> = [];

  const reasoningOption = findEffortOption(configOptions);
  const requestedReasoning = normalizeReasoning(
    getProviderOptionStringSelectionValue(selections, "reasoning"),
  );
  if (reasoningOption && requestedReasoning) {
    const value = findSelectValue(
      reasoningOption,
      (o) =>
        normalizeReasoning(o.value) === requestedReasoning ||
        normalizeReasoning(o.name) === requestedReasoning,
    );
    if (value) updates.push({ configId: reasoningOption.id, value });
  }

  const contextOption = findByModelConfig(configOptions, (o) => {
    const id = o.id.trim().toLowerCase();
    return id === "context" || id === "context_size" || o.name.toLowerCase().includes("context");
  });
  const requestedContext = getProviderOptionStringSelectionValue(selections, "contextWindow");
  if (contextOption && requestedContext) {
    const value = findSelectValue(
      contextOption,
      (o) =>
        normalizeToken(o.value) === normalizeToken(requestedContext) ||
        normalizeToken(o.name) === normalizeToken(requestedContext),
    );
    if (value) updates.push({ configId: contextOption.id, value });
  }

  const fastOption = findByModelConfig(
    configOptions,
    (o) => o.id.trim().toLowerCase() === "fast" || o.name.toLowerCase().includes("fast"),
  );
  const requestedFast = getProviderOptionBooleanSelectionValue(selections, "fastMode");
  if (fastOption && typeof requestedFast === "boolean") {
    const value = findBooleanValue(fastOption, requestedFast);
    if (value !== undefined) updates.push({ configId: fastOption.id, value });
  }

  const thinkingOption =
    findByModelConfig(
      configOptions,
      (o) => o.id.trim().toLowerCase() === "thinking" || o.name.toLowerCase().includes("thinking"),
    ) ??
    configOptions.find(
      (o) =>
        (o.category?.trim().toLowerCase() ?? "") === "thought_level" &&
        (o.id.trim().toLowerCase() === "thinking" || o.name.toLowerCase().includes("thinking")) &&
        isBooleanLike(o),
    );
  const requestedThinking = getProviderOptionBooleanSelectionValue(selections, "thinking");
  if (thinkingOption && typeof requestedThinking === "boolean") {
    const value = findBooleanValue(thinkingOption, requestedThinking);
    if (value !== undefined) updates.push({ configId: thinkingOption.id, value });
  }

  return updates;
}

const TEST_MODEL_OPTION_MAPPING: AcpModelOptionMapping = {
  capabilitiesFromConfigOptions: buildTestCapabilities,
  configUpdatesFromSelections: resolveTestConfigUpdates,
};

const AvailableModelsSchema = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({
      value: Schema.String,
      configOptions: Schema.optional(Schema.Array(Schema.Unknown)),
    }),
  ),
});
const decodeAvailableModels = Schema.decodeUnknownOption(AvailableModelsSchema);
const decodeSessionConfigOption = Schema.decodeUnknownOption(SessionConfigOption);

function listTestModelOptions(
  acp: AcpSessionRuntimeShape,
): Effect.Effect<ReadonlyArray<AcpModelOptions> | undefined, EffectAcpErrors.AcpError> {
  return acp.request("cursor/list_available_models", {}).pipe(
    Effect.map((response) =>
      Option.match(decodeAvailableModels(response), {
        onNone: () => undefined,
        onSome: ({ models }) =>
          models.map((model) => ({
            slug: model.value,
            configOptions: (model.configOptions ?? []).flatMap((option) =>
              Option.toArray(decodeSessionConfigOption(option)),
            ),
          })),
      }),
    ),
  );
}

export const TEST_ACP_DESCRIPTOR: AcpProviderDescriptor<CursorSettings> = {
  driverKind: TEST_ACP_DRIVER_KIND,
  presentation: {
    displayName: "Test ACP Agent",
    showInteractionModeToggle: true,
  },
  settingsSchema: CursorSettings,
  defaultSettings: () => decodeCursorSettings({}),
  maintenance: makeProviderMaintenanceCapabilities({
    provider: TEST_ACP_DRIVER_KIND,
    packageName: null,
    updateExecutable: "cursor-agent",
    updateArgs: ["update"],
    updateLockKey: "cursor-agent",
  }),
  install: {
    darwin: TEST_SHELL_INSTALL,
    linux: TEST_SHELL_INSTALL,
    win32: {
      executable: "powershell.exe",
      args: ["-NoProfile", "-Command", "irm 'https://cursor.com/install?win32=true' | iex"],
      lockKey: "cursor-agent",
      displayCommand: "irm 'https://cursor.com/install?win32=true' | iex",
    },
  },
  installerBinaries: (env, platform) =>
    platform === "win32" || !env.HOME
      ? []
      : ["cursor-agent", "agent"].map((name) => `${env.HOME}/.local/bin/${name}`),
  spawn: (settings, cwd, environment): AcpSpawnInput => {
    const endpoint = settings?.apiEndpoint?.trim();
    return {
      command: settings?.binaryPath || "cursor-agent",
      args: [...(endpoint ? ["-e", endpoint] : []), "acp"],
      cwd,
      ...(environment ? { env: environment } : {}),
    };
  },
  authMethodId: "cursor_login",
  lazyAuthenticate: true,
  clientCapabilities: { _meta: { parameterizedModelPicker: true } },
  notInstalledMessage: "Test ACP agent is not installed.",
  probe: () =>
    Effect.succeed({
      installed: true,
      version: "2026.04.10",
      status: "ready",
      auth: { status: "authenticated" },
    }),
  modelOptions: TEST_MODEL_OPTION_MAPPING,
  modelCapabilitiesVaryByModel: true,
  listModelOptions: listTestModelOptions,
  resolveModelId: (model) => {
    const trimmed = model?.trim();
    const base = trimmed && trimmed.length > 0 ? trimmed : "default";
    return base.includes("[") ? base.slice(0, base.indexOf("[")) : base;
  },
  isolateTextGeneration: true,
  earlySessionStart: "supported",
  deferEarlyStartConfig: true,
  standbyWarmUp: true,
  standbyPoolScope: "cwd",
  extensions: {
    source: "acp.cursor.extension",
    register: (context) =>
      Effect.gen(function* () {
        yield* context.acp.handleExtRequest("cursor/ask_question", AskQuestionRequest, (params) =>
          Effect.gen(function* () {
            yield* context.logNative("cursor/ask_question", params);
            const answers = yield* context.requestUserInput({
              method: "cursor/ask_question",
              payload: params,
              questions: extractAskQuestions(params),
            });
            return { answers };
          }),
        );
        yield* context.acp.handleExtRequest("cursor/create_plan", CreatePlanRequest, (params) =>
          Effect.gen(function* () {
            yield* context.logNative("cursor/create_plan", params);
            yield* context.emitProposedPlan({
              method: "cursor/create_plan",
              payload: params,
              planMarkdown: params.plan || "# Plan",
            });
            return { accepted: true } as const;
          }),
        );
        yield* context.acp.handleExtNotification(
          "cursor/update_todos",
          UpdateTodosRequest,
          (params) =>
            Effect.gen(function* () {
              yield* context.logNative("cursor/update_todos", params);
              const plan = params.todos.flatMap((todo) => {
                const step = todo.content?.trim() ?? todo.title?.trim() ?? "";
                if (!step) return [];
                const status: "pending" | "inProgress" | "completed" =
                  todo.status === "completed"
                    ? "completed"
                    : todo.status === "in_progress" || todo.status === "inProgress"
                      ? "inProgress"
                      : "pending";
                return [{ step, status }];
              });
              yield* context.emitPlanUpdate({
                method: "cursor/update_todos",
                payload: params,
                plan: { plan },
              });
            }),
        );
      }),
  },
};
