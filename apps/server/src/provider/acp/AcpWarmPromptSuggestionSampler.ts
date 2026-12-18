/**
 * AcpWarmPromptSuggestionSampler — keeps one warm ACP child process per
 * provider account for composer prompt suggestions, pinned to a single
 * isolated empty temp directory.
 *
 * Each suggestion opens a fresh `session/new` (no MCP servers, read-only /
 * approval-required mode, light thinking) on the warm process, collects the
 * reply, closes the ephemeral session with `session/close` when supported,
 * and deletes on-disk conversation artifacts via `onEphemeralSessionClosed`.
 * Reusing the initialized process skips cold process startup, profile setup,
 * and authentication on every turn after the first, while keeping each turn
 * isolated in a fresh session and neutralizing `agy acp`'s single-process
 * `Active Workspaces` accumulation by always reusing one empty temp folder.
 *
 * @module provider/acp/AcpWarmPromptSuggestionSampler
 */
import type { ProviderOptionSelection } from "@threadlines/contracts";
import { hideWindowsConsole, makeCommandWithShell } from "@threadlines/shared/childProcess";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { ChildProcessSpawner } from "effect/process";
import * as EffectAcpClient from "effect-acp/client";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/schema";

import { selectSuggestionEffort } from "../promptSuggestions.ts";
import { THREADLINES_ACP_CLIENT_INFO } from "./acpClientInfo.ts";
import type { AcpProviderDescriptor, AcpProviderSettings } from "./AcpProviderDescriptor.ts";
import {
  flattenSessionConfigSelectOptions,
  selectConfigOptionCurrentValue,
} from "./AcpProviderModels.ts";
import {
  acpSignInRequiredMessage,
  applyAcpModelSelection,
  defaultResolveAcpModelId,
} from "./AcpProviderRuntime.ts";
import { resolveAcpSpawnPlan } from "./AcpSessionRuntime.ts";
import {
  type AcpSessionModeState,
  acpTurnUsageTotals,
  extractModelConfigId,
  findModelConfigOption,
  isModeConfigOption,
  LEGACY_MODE_OPTION_ID,
  legacyControlConfigOptions,
  parseSessionModeState,
} from "./AcpRuntimeModel.ts";
import { TokenUsageTelemetry } from "../../telemetry/TokenUsageTelemetry.ts";

export const DEFAULT_WARM_SUGGESTION_IDLE_MS = 10 * 60_000;
export const DEFAULT_WARM_SUGGESTION_MAX_SESSIONS = 50;
const DEFAULT_WARM_SUGGESTION_TIMEOUT_MS = 12_000;
const FORCE_KILL_AFTER = Duration.seconds(3);
const SESSION_CLOSE_TIMEOUT = Duration.seconds(3);
const ACP_SUGGESTION_DEFAULT_MODE_ID = "ask";
const REASONING_CONFIG_ID = /^(?:thought[_-]?level|reasoning[_-]?effort|reasoning|effort)$/iu;

export interface AcpWarmPromptSuggestionSampleInput {
  readonly cwd: string;
  readonly prompt: string;
  readonly model: string | undefined;
  readonly options?: ReadonlyArray<ProviderOptionSelection>;
  /** Only a timed-out request may try again, while the caller still wants it. */
  readonly retryIf?: Effect.Effect<boolean>;
  /**
   * Optional eligibility gate rechecked after acquiring the sampler permit
   * (before booting a warm process or creating a session) so queued calls do
   * not run after suggestions are disabled or quota is reached.
   */
  readonly shouldProceed?: () => Effect.Effect<boolean>;
  /**
   * Optional gate run against the resolved live session model right before
   * sending `session/prompt`, for both pinned and session-default models.
   */
  readonly allowLiveModel?: (model: {
    readonly slug: string;
    readonly name: string;
  }) => Effect.Effect<boolean>;
}

export interface AcpWarmPromptSuggestionSampler {
  readonly sample: (input: AcpWarmPromptSuggestionSampleInput) => Effect.Effect<string | undefined>;
  /** Immediately shuts down any warm or booting process and releases its scope. */
  readonly close: Effect.Effect<void>;
}

export interface MakeWarmAcpPromptSuggestionSamplerInput<Settings extends AcpProviderSettings> {
  readonly descriptor: AcpProviderDescriptor<Settings>;
  readonly settings: Settings;
  readonly environment: NodeJS.ProcessEnv;
  readonly commandSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  /**
   * Optional binary/runtime version tag checked before reusing the warm process.
   * When the value changes (for example after a managed Antigravity update or
   * replacing a custom binary on disk), the warm process is recycled.
   */
  readonly getVersionKey?: Effect.Effect<string | undefined>;
  /** Idle duration before closing an unused warm process. Defaults to 10 minutes. */
  readonly idleMs?: number;
  /** Maximum suggestion sessions served before recycling the process. Defaults to 50. */
  readonly maxSessions?: number;
  /** Each attempt gets its own timeout, excluding time waiting for the sampler. */
  readonly timeoutMs?: number;
  /** Optional provider-specific check rejecting rendered error banners emitted as text. */
  readonly isFailureText?: (text: string) => boolean;
}

interface SampleResult {
  readonly text: string | undefined;
  readonly reason?: string;
}

interface SampleAttempt {
  readonly retrying: boolean;
  sent?: ActiveSuggestionRun;
  result?: SampleResult;
}

interface ActiveSuggestionRun {
  readonly sessionId: string;
  output: string;
  sawToolCall: boolean;
  cancelRequested: boolean;
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
  modeState: AcpSessionModeState | undefined;
}

interface WarmAcpProcess {
  readonly scope: Scope.Closeable;
  readonly acp: EffectAcpClient.AcpClientShape;
  readonly isolatedCwd: string | undefined;
  readonly initializeResult: EffectAcpSchema.InitializeResponse;
  readonly versionKey: string | undefined;
  readonly hasExited: () => boolean;
  readonly fatalReason: () => string | undefined;
  readonly setActiveRun: (run: ActiveSuggestionRun | undefined) => void;
  readonly setPendingSessionIdObserver: (
    observer: ((sessionId: string) => void) | undefined,
  ) => void;
  sessionsUsed: number;
}

const CLOSED_SENTINEL = new EffectAcpErrors.AcpTransportError({
  detail: "Warm ACP prompt suggestion sampler closed",
  cause: "Warm ACP prompt suggestion sampler closed",
});

function shouldAuthenticate(
  authMethodId: string | undefined,
  advertised: ReadonlyArray<{ readonly id: string }> | null | undefined,
): authMethodId is string {
  if (!authMethodId) return false;
  if (advertised === undefined || advertised === null) return true;
  return advertised.some((method) => method.id === authMethodId);
}

function configOptionCurrentValueMatches(
  option: EffectAcpSchema.SessionConfigOption,
  value: string | boolean,
): boolean {
  const currentValue = option.currentValue;
  if (option.type === "boolean") return currentValue === value;
  if (typeof currentValue !== "string") return false;
  return currentValue.trim() === String(value).trim();
}

function mergeConfigOptionsAfterSet(
  current: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
  response: EffectAcpSchema.SetSessionConfigOptionResponse,
  configId: string,
  value: string | boolean,
): ReadonlyArray<EffectAcpSchema.SessionConfigOption> {
  if (response.configOptions !== undefined) {
    return response.configOptions;
  }
  return current.map((option) =>
    option.id !== configId
      ? option
      : option.type === "boolean" && typeof value === "boolean"
        ? { ...option, currentValue: value }
        : option.type !== "boolean" && typeof value === "string"
          ? { ...option, currentValue: value }
          : option,
  );
}

function updateModeState(
  modeState: AcpSessionModeState | undefined,
  nextModeId: string,
): AcpSessionModeState | undefined {
  if (!modeState) return undefined;
  const normalized = nextModeId.trim();
  if (!normalized) return modeState;
  return modeState.availableModes.some((mode) => mode.id === normalized)
    ? { ...modeState, currentModeId: normalized }
    : modeState;
}

function isRetryableWarmStartError(cause: Cause.Cause<EffectAcpErrors.AcpError>): boolean {
  if (Cause.hasInterruptsOnly(cause)) return false;
  const error = Cause.squash(cause);
  if (typeof error !== "object" || error === null || !("_tag" in error)) return false;
  return error._tag === "AcpTransportError" || error._tag === "AcpSpawnError";
}

/**
 * Creates a lazily spawned, reusable warm ACP process scoped to one provider
 * account for composer prompt suggestions.
 */
export function makeWarmAcpPromptSuggestionSampler<Settings extends AcpProviderSettings>(
  input: MakeWarmAcpPromptSuggestionSamplerInput<Settings>,
): Effect.Effect<AcpWarmPromptSuggestionSampler, never, Scope.Scope> {
  const { descriptor, settings, environment, commandSpawner, fileSystem } = input;
  const idleMs = input.idleMs ?? DEFAULT_WARM_SUGGESTION_IDLE_MS;
  const maxSessions = Math.max(1, input.maxSessions ?? DEFAULT_WARM_SUGGESTION_MAX_SESSIONS);
  const timeoutMs = input.timeoutMs ?? DEFAULT_WARM_SUGGESTION_TIMEOUT_MS;
  const nativeControls = descriptor.sessionControls === "native";
  const usageTotalsOf = descriptor.turnUsageTotals ?? acpTurnUsageTotals;

  return Effect.gen(function* () {
    const parentScope = yield* Effect.scope;
    const tokenTelemetry = yield* Effect.serviceOption(TokenUsageTelemetry);
    const sampleLock = yield* Semaphore.make(1);

    let generation = 0;
    let inUse = false;
    let active: WarmAcpProcess | undefined;
    let bootingScope: Scope.Closeable | undefined;
    let idleFiber: Fiber.Fiber<void, never> | undefined;

    const cancelIdleTimer = Effect.suspend(() => {
      const timer = idleFiber;
      idleFiber = undefined;
      return timer !== undefined ? Fiber.interrupt(timer).pipe(Effect.ignore) : Effect.void;
    });

    const closeProcess = (proc: WarmAcpProcess): Effect.Effect<void> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (active === proc) {
            active = undefined;
            yield* cancelIdleTimer;
          }
          proc.setActiveRun(undefined);
          proc.setPendingSessionIdObserver(undefined);
          yield* Scope.close(proc.scope, Exit.void).pipe(Effect.ignore);
        }),
      );

    const scheduleIdleEviction = (proc: WarmAcpProcess, expectedGeneration: number) =>
      Effect.gen(function* () {
        yield* cancelIdleTimer;
        if (
          idleMs <= 0 ||
          active !== proc ||
          generation !== expectedGeneration ||
          proc.hasExited() ||
          proc.fatalReason() !== undefined
        ) {
          return;
        }
        const fiber = yield* Effect.sleep(Duration.millis(idleMs)).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              if (inUse || active !== proc || generation !== expectedGeneration) {
                return Effect.void;
              }
              active = undefined;
              idleFiber = undefined;
              proc.setActiveRun(undefined);
              return Scope.close(proc.scope, Exit.void).pipe(Effect.ignore);
            }),
          ),
          Effect.ignore,
          Effect.forkIn(parentScope),
        );
        if (active === proc && generation === expectedGeneration) {
          idleFiber = fiber;
        } else {
          yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
        }
      });

    /**
     * Immediately stops any warm or booting process without waiting for an
     * in-flight sample permit, so sign-in/sign-out (`LaunchGate`) and
     * provider teardown drain cleanly without deadlocking.
     */
    const close: Effect.Effect<void> = Effect.uninterruptible(
      Effect.gen(function* () {
        generation += 1;
        yield* cancelIdleTimer;
        const currentBooting = bootingScope;
        bootingScope = undefined;
        const currentActive = active;
        active = undefined;
        if (currentBooting !== undefined && currentBooting !== currentActive?.scope) {
          yield* Scope.close(currentBooting, Exit.void).pipe(Effect.ignore);
        }
        if (currentActive !== undefined) {
          currentActive.setActiveRun(undefined);
          currentActive.setPendingSessionIdObserver(undefined);
          yield* Scope.close(currentActive.scope, Exit.void).pipe(Effect.ignore);
        }
      }),
    );

    yield* Scope.addFinalizer(parentScope, close);

    const bootWarmProcess = (
      expectedGeneration: number,
      sampleCwd: string,
      versionKey: string | undefined,
    ): Effect.Effect<WarmAcpProcess, EffectAcpErrors.AcpError> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (generation !== expectedGeneration) {
            return yield* Effect.fail(CLOSED_SENTINEL);
          }
          const processScope = yield* Scope.make("sequential");
          bootingScope = processScope;

          return yield* restore(
            Effect.gen(function* () {
              const isolatedCwd = descriptor.isolateTextGeneration
                ? yield* fileSystem
                    .makeTempDirectoryScoped({ prefix: "threadlines-suggestion-" })
                    .pipe(
                      Effect.provideService(Scope.Scope, processScope),
                      Effect.mapError(
                        (cause) =>
                          new EffectAcpErrors.AcpSpawnError({
                            command: descriptor.presentation.displayName,
                            cause,
                          }),
                      ),
                    )
                : undefined;
              const spawnCwd = isolatedCwd ?? sampleCwd;
              if (generation !== expectedGeneration) {
                return yield* Effect.fail(CLOSED_SENTINEL);
              }

              const planned = descriptor.spawn(settings, spawnCwd, environment, {
                disableAllMcpServers: true,
              });
              const spawn = yield* (
                Effect.isEffect(planned) ? planned : Effect.succeed(planned)
              ).pipe(Effect.provideService(Scope.Scope, processScope));
              if (generation !== expectedGeneration) {
                return yield* Effect.fail(CLOSED_SENTINEL);
              }

              const spawnEnv = spawn.env
                ? spawn.inheritEnv === false
                  ? spawn.env
                  : { ...process.env, ...spawn.env }
                : undefined;
              const plan = resolveAcpSpawnPlan(spawn, spawnEnv ?? process.env);
              const child = yield* commandSpawner
                .spawn(
                  makeCommandWithShell(
                    plan.command,
                    plan.args,
                    hideWindowsConsole({
                      ...plan.options,
                      ...(spawn.cwd ? { cwd: spawn.cwd } : {}),
                      ...(spawnEnv ? { env: spawnEnv } : {}),
                      forceKillAfter: FORCE_KILL_AFTER,
                    }),
                  ),
                )
                .pipe(
                  Effect.provideService(Scope.Scope, processScope),
                  Effect.mapError(
                    (cause) =>
                      new EffectAcpErrors.AcpSpawnError({
                        command: spawn.command,
                        cause,
                      }),
                  ),
                );
              if (generation !== expectedGeneration) {
                return yield* Effect.fail(CLOSED_SENTINEL);
              }

              let childExited = false;
              let fatalReason: string | undefined;
              let activeRun: ActiveSuggestionRun | undefined;
              let pendingSessionIdObserver: ((sessionId: string) => void) | undefined;

              yield* child.exitCode.pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    childExited = true;
                  }),
                ),
                Effect.ignore,
                Effect.forkIn(processScope),
              );

              if (spawn.onSpawned) {
                yield* spawn
                  .onSpawned(Number(child.pid))
                  .pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(processScope));
              }

              const signInUrlFromStderr = descriptor.signInUrlFromStderr;
              const acpContext = yield* Layer.build(
                EffectAcpClient.layerChildProcess(child, {
                  bufferNotifications: false,
                  ...(signInUrlFromStderr
                    ? {
                        onStderrLine: (line: string) =>
                          Effect.suspend(() => {
                            if (
                              fatalReason === undefined &&
                              signInUrlFromStderr(line) !== undefined
                            ) {
                              fatalReason = acpSignInRequiredMessage(
                                descriptor.presentation.displayName,
                              );
                              return child
                                .kill({ forceKillAfter: FORCE_KILL_AFTER })
                                .pipe(Effect.ignore);
                            }
                            return Effect.void;
                          }),
                      }
                    : {}),
                }),
              ).pipe(Effect.provideService(Scope.Scope, processScope));
              const acp = yield* Effect.service(EffectAcpClient.AcpClient).pipe(
                Effect.provide(acpContext),
              );

              const requestActiveRunCancel = (run: ActiveSuggestionRun) => {
                if (run.cancelRequested) return Effect.void;
                run.cancelRequested = true;
                return acp.agent
                  .cancel({
                    sessionId: run.sessionId,
                    ...(descriptor.cancelMeta ? { _meta: { ...descriptor.cancelMeta } } : {}),
                  })
                  .pipe(Effect.ignore, Effect.forkIn(processScope), Effect.asVoid);
              };

              // Prompt suggestions never run tools, ask questions, or touch files.
              yield* acp.handleRequestPermission((request) =>
                Effect.suspend(() => {
                  const run = activeRun;
                  if (run !== undefined && String(request.sessionId) === run.sessionId) {
                    run.sawToolCall = true;
                    return requestActiveRunCancel(run).pipe(
                      Effect.as({ outcome: { outcome: "cancelled" as const } }),
                    );
                  }
                  return Effect.succeed({ outcome: { outcome: "cancelled" as const } });
                }),
              );
              yield* acp.handleElicitation(() => Effect.succeed({ action: "cancel" as const }));
              yield* acp.handleSessionUpdate((received) =>
                Effect.suspend(() => {
                  const run = activeRun;
                  if (run === undefined) {
                    if (pendingSessionIdObserver !== undefined && received.sessionId) {
                      pendingSessionIdObserver(String(received.sessionId));
                    }
                    return Effect.void;
                  }
                  const notification = descriptor.normalizeSessionUpdate?.(received) ?? received;
                  if (String(notification.sessionId) !== run.sessionId) return Effect.void;
                  const update = notification.update;
                  if (update.sessionUpdate === "config_option_update") {
                    run.configOptions = update.configOptions;
                    return Effect.void;
                  }
                  if (update.sessionUpdate === "current_mode_update") {
                    run.modeState = updateModeState(run.modeState, update.currentModeId);
                    return Effect.void;
                  }
                  if (update.sessionUpdate === "tool_call") {
                    run.sawToolCall = true;
                    return requestActiveRunCancel(run);
                  }
                  if (update.sessionUpdate !== "agent_message_chunk") return Effect.void;
                  const content = update.content;
                  if (content.type !== "text") return Effect.void;
                  run.output += content.text;
                  return Effect.void;
                }),
              );

              const initializeResult = yield* acp.agent.initialize({
                protocolVersion: 1,
                clientCapabilities: {},
                clientInfo: {
                  ...THREADLINES_ACP_CLIENT_INFO,
                  name: "threadlines-prompt-suggestion",
                },
                ...(descriptor.initializeMeta ? { _meta: { ...descriptor.initializeMeta } } : {}),
              });
              if (descriptor.verifyAgent) {
                yield* descriptor.verifyAgent(settings, initializeResult);
              }
              const authMethodId = descriptor.resolveAuthMethodId?.() ?? descriptor.authMethodId;
              if (shouldAuthenticate(authMethodId, initializeResult.authMethods)) {
                const authenticate = acp.agent.authenticate({ methodId: authMethodId });
                yield* descriptor.authenticateTimeoutMs === undefined
                  ? authenticate
                  : authenticate.pipe(
                      Effect.timeoutOrElse({
                        duration: descriptor.authenticateTimeoutMs,
                        orElse: () => Effect.fail(EffectAcpErrors.AcpRequestError.authRequired()),
                      }),
                    );
              }
              if (generation !== expectedGeneration || childExited || fatalReason !== undefined) {
                return yield* Effect.fail(CLOSED_SENTINEL);
              }

              const proc: WarmAcpProcess = {
                scope: processScope,
                acp,
                isolatedCwd,
                initializeResult,
                versionKey,
                hasExited: () => childExited,
                fatalReason: () => fatalReason,
                setActiveRun: (run) => {
                  activeRun = run;
                },
                setPendingSessionIdObserver: (observer) => {
                  pendingSessionIdObserver = observer;
                },
                sessionsUsed: 0,
              };

              return { proc, childExitCode: child.exitCode };
            }),
          ).pipe(
            Effect.onError(() =>
              Effect.suspend(() => {
                if (bootingScope === processScope) {
                  bootingScope = undefined;
                }
                return Scope.close(processScope, Exit.void).pipe(Effect.ignore);
              }),
            ),
            Effect.flatMap(({ proc, childExitCode }) =>
              Effect.gen(function* () {
                if (bootingScope === processScope) {
                  bootingScope = undefined;
                }
                if (
                  generation !== expectedGeneration ||
                  proc.hasExited() ||
                  proc.fatalReason() !== undefined
                ) {
                  yield* Scope.close(processScope, Exit.void).pipe(Effect.ignore);
                  return yield* Effect.fail(CLOSED_SENTINEL);
                }
                active = proc;
                // Release scope immediately if the child dies while parked idle so
                // temp dirs, LaunchGate holds, and runtime leases do not linger.
                yield* childExitCode.pipe(
                  Effect.ensuring(
                    Effect.suspend(() => {
                      if (!inUse && active === proc) {
                        active = undefined;
                        const timer = idleFiber;
                        idleFiber = undefined;
                        return Effect.all(
                          [
                            timer !== undefined
                              ? Fiber.interrupt(timer).pipe(Effect.ignore)
                              : Effect.void,
                            Scope.close(processScope, Exit.void).pipe(Effect.ignore),
                          ],
                          { discard: true },
                        );
                      }
                      return Effect.void;
                    }),
                  ),
                  Effect.ignore,
                  Effect.forkIn(parentScope),
                );
                return proc;
              }),
            ),
          );
        }),
      );

    const runSessionOnProcess = (
      proc: WarmAcpProcess,
      sampleInput: AcpWarmPromptSuggestionSampleInput,
      expectedGeneration: number,
      attempt: SampleAttempt,
    ): Effect.Effect<SampleResult, EffectAcpErrors.AcpError> =>
      Effect.gen(function* () {
        const skip = (reason: string) => ({ text: undefined, reason });
        const sessionCwd =
          proc.isolatedCwd ??
          (descriptor.resolveSessionCwd
            ? descriptor.resolveSessionCwd(sampleInput.cwd)
            : sampleInput.cwd);
        let openedSessionId: string | undefined;
        let activeRun: ActiveSuggestionRun | undefined;
        let promptSent = false;
        let completedNormally = false;
        let stopReason: string | undefined;

        const body = Effect.gen(function* () {
          proc.setPendingSessionIdObserver((earlySessionId) => {
            if (openedSessionId === undefined) {
              openedSessionId = earlySessionId;
            }
          });
          const created = yield* proc.acp.agent
            .createSession({
              cwd: sessionCwd,
              mcpServers: [],
            })
            .pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  proc.setPendingSessionIdObserver(undefined);
                }),
              ),
            );
          openedSessionId = created.sessionId;
          proc.sessionsUsed += 1;

          const modelConfigId = extractModelConfigId(created);
          let legacyModelState: EffectAcpSchema.SessionModelState | undefined =
            "models" in created ? (created.models ?? undefined) : undefined;
          const run: ActiveSuggestionRun = {
            sessionId: openedSessionId,
            output: "",
            sawToolCall: false,
            cancelRequested: false,
            configOptions: created.configOptions ?? [],
            modeState: parseSessionModeState(created),
          };
          activeRun = run;
          proc.setActiveRun(run);

          const effectiveConfigOptions = (): ReadonlyArray<EffectAcpSchema.SessionConfigOption> => {
            if (!nativeControls) return run.configOptions;
            const legacy = legacyControlConfigOptions({
              configOptions: run.configOptions,
              modeState: run.modeState,
              modelState: legacyModelState,
            });
            return legacy.length === 0 ? run.configOptions : [...run.configOptions, ...legacy];
          };

          const setConfigOption = (
            configId: string,
            value: string | boolean,
          ): Effect.Effect<void, EffectAcpErrors.AcpError> =>
            Effect.gen(function* () {
              const allOptions = effectiveConfigOptions();
              const existing = allOptions.find((option) => option.id === configId);
              if (existing && configOptionCurrentValueMatches(existing, value)) {
                return;
              }
              const isRealOption = run.configOptions.some((option) => option.id === configId);
              if (!isRealOption && typeof value === "string") {
                if (configId === LEGACY_MODE_OPTION_ID) {
                  yield* proc.acp.raw.request("session/set_mode", {
                    sessionId: openedSessionId!,
                    modeId: value,
                  });
                  run.modeState = updateModeState(run.modeState, value);
                  return;
                }
                if (legacyModelState !== undefined) {
                  yield* proc.acp.agent.setSessionModel({
                    sessionId: openedSessionId!,
                    modelId: value,
                  });
                  legacyModelState = { ...legacyModelState, currentModelId: value };
                  return;
                }
              }
              const payload =
                typeof value === "boolean"
                  ? ({
                      sessionId: openedSessionId!,
                      configId,
                      type: "boolean",
                      value,
                    } satisfies EffectAcpSchema.SetSessionConfigOptionRequest)
                  : ({
                      sessionId: openedSessionId!,
                      configId,
                      value: String(value),
                    } satisfies EffectAcpSchema.SetSessionConfigOptionRequest);
              const response = yield* proc.acp.agent.setSessionConfigOption(payload);
              run.configOptions = mergeConfigOptionsAfterSet(
                run.configOptions,
                response,
                configId,
                value,
              );
            });

          const setMode = (modeId: string): Effect.Effect<void, EffectAcpErrors.AcpError> =>
            Effect.gen(function* () {
              if (run.modeState?.currentModeId === modeId) return;
              const modeOption =
                run.configOptions.find(
                  (option) => option.id.trim().toLowerCase() === LEGACY_MODE_OPTION_ID,
                ) ??
                run.configOptions.find(
                  (option) => option.type === "select" && isModeConfigOption(option),
                );
              if (modeOption) {
                yield* setConfigOption(modeOption.id, modeId);
              } else {
                yield* proc.acp.raw.request("session/set_mode", {
                  sessionId: openedSessionId!,
                  modeId,
                });
              }
              run.modeState = updateModeState(run.modeState, modeId);
            });

          const setModel = (model: string): Effect.Effect<void, EffectAcpErrors.AcpError> => {
            const currentModelId =
              findModelConfigOption(run.configOptions)?.id.trim() ?? modelConfigId ?? "model";
            return setConfigOption(currentModelId, model);
          };

          const availableModeIds = run.modeState?.availableModes.map((mode) => mode.id) ?? [];
          const targetMode =
            descriptor.agentModeFor?.({
              runtimeMode: "approval-required",
              interactionMode: undefined,
              availableModeIds,
            }) ?? ACP_SUGGESTION_DEFAULT_MODE_ID;
          // Require supervised/read-only mode whenever the agent exposes modes,
          // so a rejected switch or missing target mode never runs in a more
          // permissive mode like `auto`.
          if (run.modeState !== undefined && run.modeState.currentModeId !== targetMode) {
            if (availableModeIds.length > 0 && !availableModeIds.includes(targetMode)) {
              completedNormally = true;
              return skip("mode-unavailable");
            }
            const modeSwitched = yield* setMode(targetMode).pipe(
              Effect.as(true),
              Effect.catchIf(
                (error) => error._tag === "AcpRequestError",
                () => Effect.succeed(false),
              ),
            );
            if (!modeSwitched || run.modeState.currentModeId !== targetMode) {
              completedNormally = true;
              return skip("mode-rejected");
            }
          }

          // Require the requested suggestion model to actually be selected; if
          // the live session does not offer it or rejects it, abort instead of
          // spending quota from the session's default model pool.
          const initialConfigOptions = effectiveConfigOptions();
          const initialModelOption = findModelConfigOption(initialConfigOptions);
          const modelChoices = flattenSessionConfigSelectOptions(initialModelOption);
          let resolvedLiveModel: { readonly slug: string; readonly name: string } | undefined;
          if (sampleInput.model !== undefined) {
            const resolveModelId = descriptor.resolveModelId ?? defaultResolveAcpModelId;
            const resolvedModel = resolveModelId(sampleInput.model, {
              selections: sampleInput.options,
              configOptions: initialConfigOptions,
            });
            if (
              resolvedModel === undefined ||
              (modelChoices.length > 0 &&
                !modelChoices.some((choice) => choice.value === resolvedModel))
            ) {
              completedNormally = true;
              return skip("model-unavailable");
            }
            yield* setModel(resolvedModel);
            const matchedChoice = modelChoices.find((choice) => choice.value === resolvedModel);
            resolvedLiveModel = {
              slug: resolvedModel,
              name: matchedChoice?.name || resolvedModel,
            };
          } else {
            const currentSlug = selectConfigOptionCurrentValue(initialModelOption);
            if (currentSlug !== undefined) {
              const currentChoice = modelChoices.find((choice) => choice.value === currentSlug);
              resolvedLiveModel = {
                slug: currentSlug,
                name: currentChoice?.name || currentSlug,
              };
            }
          }

          // Always check the live session's reasoning/thought_level option after
          // model selection so a stale catalog cannot leave a model at high effort.
          // If lowering effort is rejected, skip the suggestion rather than spending
          // high-effort quota.
          const liveConfigOptions = effectiveConfigOptions();
          const reasoningOption = liveConfigOptions.find(
            (candidate) =>
              candidate.type === "select" &&
              (candidate.category === "thought_level" || REASONING_CONFIG_ID.test(candidate.id)),
          );
          if (reasoningOption) {
            const choices = flattenSessionConfigSelectOptions(reasoningOption);
            const effort = selectSuggestionEffort(choices.map((choice) => choice.value));
            const currentValue = selectConfigOptionCurrentValue(reasoningOption);
            if (effort !== undefined && effort !== currentValue) {
              const effortSet = yield* setConfigOption(reasoningOption.id, effort).pipe(
                Effect.as(true),
                Effect.catchIf(
                  (error) => error._tag === "AcpRequestError",
                  () => Effect.succeed(false),
                ),
              );
              if (!effortSet) {
                completedNormally = true;
                return skip("effort-rejected");
              }
            }
          } else if ((sampleInput.options?.length ?? 0) > 0) {
            yield* Effect.ignore(
              applyAcpModelSelection({
                descriptor,
                runtime: {
                  getConfigOptions: Effect.sync(effectiveConfigOptions),
                  setConfigOption,
                  setModel,
                },
                model: undefined,
                selections: sampleInput.options,
                mapError: ({ cause }) => cause,
              }),
            );
          }

          // Recheck live model eligibility immediately before prompting so a
          // setting change or quota exhaustion while queued never spends quota.
          if (sampleInput.allowLiveModel !== undefined && resolvedLiveModel !== undefined) {
            const allowed = yield* sampleInput.allowLiveModel(resolvedLiveModel);
            if (!allowed) {
              completedNormally = true;
              return skip("eligibility");
            }
          } else if (sampleInput.shouldProceed !== undefined) {
            const allowed = yield* sampleInput.shouldProceed();
            if (!allowed) {
              completedNormally = true;
              return skip("eligibility");
            }
          }

          if (attempt.retrying && sampleInput.retryIf && !(yield* sampleInput.retryIf)) {
            completedNormally = true;
            return skip("retry-ineligible");
          }
          const outcomeWatch =
            descriptor.turnMachine?.outcome !== undefined
              ? yield* descriptor.turnMachine.outcome
                  .watch(openedSessionId, resolvedLiveModel?.slug)
                  .pipe(Effect.catchCause(() => Effect.succeed(undefined)))
              : undefined;
          promptSent = true;
          attempt.sent = run;
          const consentSnapshot = Option.isSome(tokenTelemetry)
            ? tokenTelemetry.value.captureConsent()
            : null;
          const promptResult = yield* proc.acp.agent.prompt({
            sessionId: openedSessionId,
            prompt: [{ type: "text", text: sampleInput.prompt }],
          });
          if (Option.isSome(tokenTelemetry)) {
            const totals = usageTotalsOf(promptResult.usage);
            if (totals !== null) {
              tokenTelemetry.value.record(
                {
                  provider: descriptor.driverKind,
                  model: resolvedLiveModel?.slug ?? sampleInput.model,
                  totals,
                },
                consentSnapshot,
              );
            }
          }
          stopReason = promptResult.stopReason;
          completedNormally = true;
          if (run.sawToolCall || promptResult.stopReason === "cancelled") {
            return skip(run.sawToolCall ? "tool-call" : "cancelled");
          }
          if (promptResult.stopReason === "refusal") {
            return skip("refusal");
          }
          if (outcomeWatch !== undefined) {
            const hiddenFailure = yield* outcomeWatch
              .check({ response: promptResult })
              .pipe(Effect.catchCause(() => Effect.succeed(undefined)));
            if (hiddenFailure !== undefined) {
              return skip("provider-error");
            }
          }
          const raw = run.output.trim();
          if (raw.length === 0) return skip("empty");
          if (input.isFailureText?.(raw) === true) {
            return skip("provider-error");
          }
          return { text: raw };
        });

        return yield* body.pipe(
          // A slow session close must not spend another request on a finished answer.
          Effect.tap((result) =>
            Effect.sync(() => {
              attempt.result = result;
            }),
          ),
          Effect.ensuring(
            Effect.gen(function* () {
              proc.setActiveRun(undefined);
              proc.setPendingSessionIdObserver(undefined);
              let keepWarm =
                completedNormally &&
                activeRun?.sawToolCall !== true &&
                stopReason !== "cancelled" &&
                !proc.hasExited() &&
                proc.fatalReason() === undefined &&
                generation === expectedGeneration &&
                active === proc &&
                proc.sessionsUsed < maxSessions;

              if (keepWarm && openedSessionId !== undefined) {
                const supportsClose =
                  proc.initializeResult.agentCapabilities?.sessionCapabilities?.close !==
                    undefined &&
                  proc.initializeResult.agentCapabilities?.sessionCapabilities?.close !== null;
                if (!supportsClose) {
                  // Agents that cannot close individual sessions would accumulate
                  // live sessions and keep on-disk handles open during cleanup.
                  keepWarm = false;
                } else {
                  const closed = yield* proc.acp.agent
                    .closeSession({ sessionId: openedSessionId })
                    .pipe(Effect.timeoutOption(SESSION_CLOSE_TIMEOUT), Effect.exit);
                  if (Exit.isFailure(closed) || Option.isNone(closed.value)) {
                    keepWarm = false;
                  }
                }
              }

              if (!keepWarm) {
                if (openedSessionId !== undefined && promptSent && !completedNormally) {
                  yield* proc.acp.agent
                    .cancel({
                      sessionId: openedSessionId,
                      ...(descriptor.cancelMeta ? { _meta: { ...descriptor.cancelMeta } } : {}),
                    })
                    .pipe(Effect.interruptible, Effect.timeoutOption("500 millis"), Effect.ignore);
                }
                yield* closeProcess(proc);
              }

              if (openedSessionId !== undefined && descriptor.onEphemeralSessionClosed) {
                yield* descriptor.onEphemeralSessionClosed(openedSessionId).pipe(Effect.ignore);
              }
            }),
          ),
        );
      });

    const attempt = (sampleInput: AcpWarmPromptSuggestionSampleInput, retryGeneration?: number) =>
      sampleLock
        .withPermits(1)(
          Effect.gen(function* () {
            inUse = true;
            const myGeneration = generation;
            yield* cancelIdleTimer;

            const retrying = retryGeneration !== undefined;
            const record = (outcome: string) =>
              Effect.annotateCurrentSpan(
                retrying ? "suggestion.retry" : "suggestion.first",
                outcome,
              );
            if (
              retrying &&
              (retryGeneration !== generation ||
                !sampleInput.retryIf ||
                !(yield* sampleInput.retryIf))
            ) {
              return yield* record("retry-ineligible").pipe(Effect.as(undefined));
            }
            if (sampleInput.shouldProceed !== undefined && !(yield* sampleInput.shouldProceed())) {
              return yield* record("eligibility").pipe(Effect.as(undefined));
            }

            const versionKey = input.getVersionKey
              ? yield* input.getVersionKey.pipe(Effect.catchCause(() => Effect.succeed(undefined)))
              : undefined;

            if (generation !== myGeneration) {
              return yield* record("closed").pipe(Effect.as(undefined));
            }
            const state: SampleAttempt = { retrying };
            let recovered = false;
            const runWithinTimeout = Effect.gen(function* () {
              let proc = active;
              const stale =
                proc !== undefined &&
                (retrying ||
                  proc.hasExited() ||
                  proc.fatalReason() !== undefined ||
                  proc.sessionsUsed >= maxSessions ||
                  proc.versionKey !== versionKey);
              if (proc !== undefined && stale) {
                yield* closeProcess(proc);
                proc = undefined;
              }

              const reused = proc !== undefined;
              if (proc === undefined) {
                proc = yield* bootWarmProcess(myGeneration, sampleInput.cwd, versionKey);
              }

              const firstAttempt = yield* Effect.exit(
                runSessionOnProcess(proc, sampleInput, myGeneration, state),
              );
              if (Exit.isSuccess(firstAttempt)) {
                return firstAttempt.value;
              }
              // If a reused warm process died before `session/prompt` went out
              // (and the sampler was not closed externally), boot one fresh
              // process and retry once within the same sample timeout.
              if (
                reused &&
                state.sent === undefined &&
                generation === myGeneration &&
                active === undefined &&
                isRetryableWarmStartError(firstAttempt.cause)
              ) {
                recovered = true;
                const fresh = yield* bootWarmProcess(myGeneration, sampleInput.cwd, versionKey);
                return yield* runSessionOnProcess(fresh, sampleInput, myGeneration, state);
              }
              return yield* Effect.failCause(firstAttempt.cause);
            });

            const outcome = yield* runWithinTimeout.pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause) && generation !== myGeneration
                  ? Effect.succeed(undefined)
                  : Effect.failCause(cause),
              ),
              Effect.timeoutOption(timeoutMs),
            );
            if (generation !== myGeneration)
              return yield* record("closed").pipe(Effect.as(undefined));
            const result = Option.getOrUndefined(outcome) ?? state.result;
            if (result) {
              yield* record(result.reason ?? "answered");
              return result.text;
            }
            yield* record("timeout");
            if (
              !retrying &&
              !recovered &&
              !state.sent?.sawToolCall &&
              sampleInput.retryIf &&
              generation === myGeneration
            ) {
              return { retryGeneration: myGeneration };
            }
            return undefined;
          }).pipe(
            Effect.ensuring(
              Effect.suspend(() => {
                inUse = false;
                const current = active;
                if (current === undefined) return Effect.void;
                if (current.hasExited() || current.fatalReason() !== undefined) {
                  return closeProcess(current);
                }
                return scheduleIdleEviction(current, generation);
              }),
            ),
          ),
        )
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.annotateCurrentSpan(
                  retryGeneration === undefined ? "suggestion.first" : "suggestion.retry",
                  Option.getOrUndefined(Cause.findErrorOption(cause))?._tag ?? "defect",
                ).pipe(Effect.as(undefined)),
          ),
        );

    const sample: AcpWarmPromptSuggestionSampler["sample"] = (sampleInput) =>
      Effect.gen(function* () {
        const first = yield* attempt(sampleInput);
        if (typeof first !== "object") return first;
        // Let queued chats take the permit before retrying a stalled suggestion.
        const retry = yield* attempt(sampleInput, first.retryGeneration);
        return typeof retry === "string" ? retry : undefined;
      });

    return {
      sample,
      close,
    } satisfies AcpWarmPromptSuggestionSampler;
  });
}
