/**
 * AcpProviderRuntime — spawns an `AcpSessionRuntime` for a descriptor and
 * applies a Threadlines model selection to a live session.
 *
 * Selection order follows the agent's own `configOptions` order: options
 * listed before the model (fx's `provider`) are set first, then the model,
 * then the options that appear once the model is known (Cursor's per-model
 * reasoning / context toggles).
 *
 * @module provider/acp/AcpProviderRuntime
 */
import type { ProviderOptionSelection, RuntimeMode } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import { ChildProcessSpawner } from "effect/process";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/schema";

import type {
  AcpConfigUpdate,
  AcpProviderDescriptor,
  AcpProviderSettings,
} from "./AcpProviderDescriptor.ts";
import type { McpElicitationBridgeConfig } from "./acpMcpElicitationProxy.ts";
import {
  ACP_DEFAULT_MODEL_SLUG,
  acpModelOptionMappingFor,
  flattenSessionConfigSelectOptions,
} from "./AcpProviderModels.ts";
import { findModelConfigOption, findSessionConfigOption } from "./AcpRuntimeModel.ts";
import {
  AcpSessionRuntime,
  type AcpSessionRuntimeOptions,
  type AcpSessionRuntimeShape,
} from "./AcpSessionRuntime.ts";

export interface AcpProviderRuntimeInput<Settings extends AcpProviderSettings> extends Omit<
  AcpSessionRuntimeOptions,
  | "assumeHttpMcp"
  | "authMethodId"
  | "authenticateTimeoutMs"
  | "cancellationNotice"
  | "cancelMeta"
  | "clientCapabilities"
  | "contextUsage"
  | "initializeMeta"
  | "lazyAuthenticate"
  | "sessionControls"
  | "spawn"
  | "stderrFailure"
  | "verifyInitialize"
> {
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly settings: Settings;
  readonly environment?: NodeJS.ProcessEnv;
  /**
   * Only a sign-in flow passes this: it receives the sign-in URL the agent
   * prints. Every other runtime fails at once on such a line.
   */
  readonly onSignInUrl?: (url: string) => Effect.Effect<void>;
  /** Overrides the descriptor's `authMethodId` (a sign-in flow names its method). */
  readonly authMethodId?: string;
  /** Overrides `descriptor.lazyAuthenticate` (e.g. standby warm-up authenticates eagerly in the background). */
  readonly lazyAuthenticate?: boolean;
  /** The thread's runtime mode, for a chat session's process. */
  readonly runtimeMode?: RuntimeMode;
  /** User MCP server names attached synchronously over ACP so the provider can disable duplicates in config files. */
  readonly preloadedMcpServerNames?: ReadonlySet<string>;
  /** Session-scoped loopback MCP elicitation bridge configuration. */
  readonly mcpElicitationBridge?: McpElicitationBridgeConfig;
  /**
   * Advertise `clientCapabilities.session.promptSuggestions: {}` during
   * `initialize` so agents that support ACP `prompt_suggestions_update` may
   * push predicted follow-up prompts. Only set for interactive chat sessions.
   */
  readonly advertisePromptSuggestions?: boolean;
  readonly advertiseRewind?: boolean;
  /**
   * Advertise `clientCapabilities.session.compaction: {}` during `initialize`
   * so ACP agents may stream ID-addressed `compaction_update` and
   * `compaction_summary_chunk` notifications. Only set for interactive chat
   * sessions.
   */
  readonly advertiseCompaction?: boolean;
}

/** What a runtime that meets a sign-in prompt fails with. */
export const acpSignInRequiredMessage = (displayName: string) =>
  `Sign in to ${displayName} in Settings before you continue.`;

export const makeAcpProviderRuntime = <Settings extends AcpProviderSettings>(
  descriptor: AcpProviderDescriptor<Settings>,
  input: AcpProviderRuntimeInput<Settings>,
): Effect.Effect<AcpSessionRuntimeShape, EffectAcpErrors.AcpError, Scope.Scope> =>
  Effect.gen(function* () {
    const {
      childProcessSpawner,
      settings,
      environment,
      onSignInUrl,
      authMethodId,
      lazyAuthenticate,
      onStderrLine,
      runtimeMode,
      preloadedMcpServerNames,
      mcpElicitationBridge,
      advertisePromptSuggestions,
      advertiseRewind,
      advertiseCompaction,
      ...runtimeOptions
    } = input;
    const clientCapabilities =
      advertisePromptSuggestions === true ||
      advertiseRewind === true ||
      advertiseCompaction === true
        ? {
            ...descriptor.clientCapabilities,
            session: {
              ...descriptor.clientCapabilities?.session,
              ...(advertisePromptSuggestions ? { promptSuggestions: {} } : {}),
              ...(advertiseRewind ? { cursors: {}, rewind: {} } : {}),
              ...(advertiseCompaction ? { compaction: {} } : {}),
            },
          }
        : descriptor.clientCapabilities;
    const launch =
      runtimeMode ||
      (preloadedMcpServerNames && preloadedMcpServerNames.size > 0) ||
      mcpElicitationBridge !== undefined
        ? {
            ...(runtimeMode ? { runtimeMode } : {}),
            ...(preloadedMcpServerNames && preloadedMcpServerNames.size > 0
              ? { preloadedMcpServerNames }
              : {}),
            ...(mcpElicitationBridge !== undefined ? { mcpElicitationBridge } : {}),
          }
        : undefined;
    const planned = descriptor.spawn(settings, input.cwd, environment, launch);
    const spawn = Effect.isEffect(planned) ? yield* planned : planned;
    const signInUrlFromStderr = descriptor.signInUrlFromStderr;
    const resolvedAuthMethodId =
      authMethodId ?? descriptor.resolveAuthMethodId?.() ?? descriptor.authMethodId;
    const acpContext = yield* Layer.build(
      AcpSessionRuntime.layer({
        ...runtimeOptions,
        spawn,
        cwd: descriptor.resolveSessionCwd ? descriptor.resolveSessionCwd(input.cwd) : input.cwd,
        ...(resolvedAuthMethodId ? { authMethodId: resolvedAuthMethodId } : {}),
        // A sign-in flow names its method and waits for the user as long as it takes.
        ...(authMethodId === undefined && descriptor.authenticateTimeoutMs !== undefined
          ? { authenticateTimeoutMs: descriptor.authenticateTimeoutMs }
          : {}),
        ...(authMethodId === undefined &&
        (lazyAuthenticate ??
          (descriptor.lazyAuthenticate === true && descriptor.turnMachine === undefined))
          ? { lazyAuthenticate: true }
          : {}),
        ...(descriptor.sessionControls ? { sessionControls: descriptor.sessionControls } : {}),
        ...(onStderrLine || (onSignInUrl && signInUrlFromStderr)
          ? {
              onStderrLine: (line: string) =>
                Effect.gen(function* () {
                  if (onStderrLine) yield* onStderrLine(line);
                  const url = onSignInUrl ? signInUrlFromStderr?.(line) : undefined;
                  if (url !== undefined && onSignInUrl) yield* onSignInUrl(url);
                }),
            }
          : {}),
        ...(signInUrlFromStderr && !onSignInUrl
          ? {
              stderrFailure: (line: string) =>
                signInUrlFromStderr(line) === undefined
                  ? undefined
                  : acpSignInRequiredMessage(descriptor.presentation.displayName),
            }
          : {}),
        ...(descriptor.assumeHttpMcp ? { assumeHttpMcp: true } : {}),
        ...(descriptor.skipCloseSessionOnTeardown ? { skipCloseSessionOnTeardown: true } : {}),
        ...(clientCapabilities ? { clientCapabilities } : {}),
        ...(descriptor.initializeMeta ? { initializeMeta: descriptor.initializeMeta } : {}),
        ...(descriptor.cancelMeta ? { cancelMeta: descriptor.cancelMeta } : {}),
        ...(descriptor.contextUsage ? { contextUsage: descriptor.contextUsage } : {}),
        ...(descriptor.normalizeSessionUpdate
          ? { normalizeSessionUpdate: descriptor.normalizeSessionUpdate }
          : {}),
        ...(descriptor.normalizeToolCall
          ? { normalizeToolCall: descriptor.normalizeToolCall }
          : {}),
        ...(descriptor.cancellationNotice !== undefined
          ? { cancellationNotice: descriptor.cancellationNotice }
          : {}),
        ...(descriptor.verifyAgent
          ? {
              verifyInitialize: (response: EffectAcpSchema.InitializeResponse) =>
                descriptor.verifyAgent!(settings, response),
            }
          : {}),
      }).pipe(
        Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner)),
      ),
    );
    return yield* Effect.service(AcpSessionRuntime).pipe(Effect.provide(acpContext));
  });

export interface AcpModelSelectionErrorContext {
  readonly cause: EffectAcpErrors.AcpError;
  readonly step: "set-config-option" | "set-model";
  readonly configId?: string;
}

interface AcpModelSelectionRuntime {
  readonly getConfigOptions: AcpSessionRuntimeShape["getConfigOptions"];
  readonly setConfigOption: (
    configId: string,
    value: string | boolean,
  ) => Effect.Effect<unknown, EffectAcpErrors.AcpError>;
  readonly setModel: (model: string) => Effect.Effect<unknown, EffectAcpErrors.AcpError>;
}

export function defaultResolveAcpModelId(model: string | null | undefined): string | undefined {
  const trimmed = model?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function applyAcpModelSelection<E>(input: {
  readonly descriptor: Pick<
    AcpProviderDescriptor<AcpProviderSettings>,
    "modelOptions" | "resolveModelId" | "sessionControls"
  >;
  readonly runtime: AcpModelSelectionRuntime;
  readonly model: string | null | undefined;
  readonly selections: ReadonlyArray<ProviderOptionSelection> | null | undefined;
  readonly mapError: (context: AcpModelSelectionErrorContext) => E;
  /**
   * Called with the session's `configOptions` after `setModel` and before
   * trailing option writes (such as reasoning level), when no leading option
   * write has mutated the session yet.
   */
  readonly onModelOptionsReady?: (
    configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
  ) => void;
}): Effect.Effect<void, E> {
  const mapping = acpModelOptionMappingFor(input.descriptor);
  const resolveModelId = input.descriptor.resolveModelId ?? defaultResolveAcpModelId;

  const native = input.descriptor.sessionControls === "native";
  // Native controls: setting one option can retire another (or one of its
  // values), so each write is checked against what the agent offers now and
  // a retired one is skipped rather than failing the turn.
  const stillOffered = (update: AcpConfigUpdate) =>
    input.runtime.getConfigOptions.pipe(
      Effect.map((configOptions) => {
        const option = findSessionConfigOption(configOptions, update.configId);
        if (!option) return false;
        if (option.type !== "select") return typeof update.value === "boolean";
        return flattenSessionConfigSelectOptions(option).some(
          (choice) => choice.value === update.value,
        );
      }),
    );
  const applyUpdates = (updates: ReadonlyArray<AcpConfigUpdate>) =>
    Effect.forEach(
      updates,
      (update) =>
        Effect.gen(function* () {
          if (native && !(yield* stillOffered(update))) return;
          yield* input.runtime
            .setConfigOption(update.configId, update.value)
            .pipe(
              Effect.mapError((cause) =>
                input.mapError({ cause, step: "set-config-option", configId: update.configId }),
              ),
            );
        }),
      { discard: true },
    );

  return Effect.gen(function* () {
    const initialOptions = yield* input.runtime.getConfigOptions;
    const modelOption = findModelConfigOption(initialOptions);
    const modelIndex = modelOption ? initialOptions.indexOf(modelOption) : -1;
    const indexOf = (configId: string) =>
      initialOptions.findIndex((option) => option.id === configId);

    const leadingUpdates = mapping
      .configUpdatesFromSelections(initialOptions, input.selections)
      .filter((update) => modelIndex >= 0 && indexOf(update.configId) < modelIndex);
    yield* applyUpdates(leadingUpdates);

    const modelId = resolveModelId(input.model, {
      selections: input.selections,
      configOptions: initialOptions,
    });
    // Native controls: "Default" is the stand-in model of an agent with no
    // model choice, so it is only ever sent when the agent really offers a
    // model by that name. And an agent with nothing to choose from is never
    // asked to set a model: that would fail the turn.
    const modelChoices = flattenSessionConfigSelectOptions(modelOption);
    const hasModelControl =
      !native ||
      (modelChoices.length > 0 &&
        (modelId !== ACP_DEFAULT_MODEL_SLUG ||
          modelChoices.some((choice) => choice.value === ACP_DEFAULT_MODEL_SLUG)));
    if (modelId !== undefined && hasModelControl) {
      yield* input.runtime
        .setModel(modelId)
        .pipe(Effect.mapError((cause) => input.mapError({ cause, step: "set-model" })));
    }

    const refreshedOptions = yield* input.runtime.getConfigOptions;
    if (leadingUpdates.length === 0) {
      input.onModelOptionsReady?.(refreshedOptions);
    }
    const trailingUpdates = mapping
      .configUpdatesFromSelections(refreshedOptions, input.selections)
      .filter((update) => !leadingUpdates.some((applied) => applied.configId === update.configId));
    yield* applyUpdates(trailingUpdates);
  });
}
