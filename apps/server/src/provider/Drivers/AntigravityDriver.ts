/**
 * AntigravityDriver — `ProviderDriver` for Google Antigravity.
 *
 * The generic ACP driver applied to a descriptor built per instance: each
 * instance has its own profile (`GEMINI_HOME`) and temp root, and all of them
 * share one managed runtime under Threadlines' state dir. Everything
 * Antigravity-specific lives in `acp/AntigravityAcpSupport.ts`.
 *
 * @module provider/Drivers/AntigravityDriver
 */
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { join, resolve as resolvePath } from "node:path";

import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { hideWindowsConsole } from "@threadlines/shared/childProcess";

import { planCliSpawn } from "../../cliSpawn.ts";
import { spawnAndCollect } from "../providerSnapshot.ts";

import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import {
  ANTIGRAVITY_DRIVER_KIND,
  ANTIGRAVITY_PRESENTATION,
  isLegacyAntigravityServerPath,
  makeAntigravityDescriptor,
  meetsAntigravityMinimum,
  validateAntigravityRuntime,
} from "../acp/AntigravityAcpSupport.ts";
import { type AcpProviderDriverEnv, makeAcpProviderDriver } from "../acp/AcpProviderDriver.ts";
import { suggestionRetryPresence } from "../suggestionRetryPresence.ts";
import { makeWarmAcpPromptSuggestionSampler } from "../acp/AcpWarmPromptSuggestionSampler.ts";
import {
  isAntigravityPromptSuggestionAuthSupported,
  isAntigravitySuggestionUsageNearLimit,
  selectAntigravitySuggestionTarget,
} from "../antigravity/AntigravityPromptSuggestions.ts";
import { isAntigravityErrorText } from "../antigravity/AntigravityTurns.ts";
import { buildTranscriptPromptSuggestionPrompt } from "../promptSuggestions.ts";
import { antigravityReleaseFor } from "../antigravity/AntigravityRelease.ts";
import {
  type AntigravityReleaseSource,
  makeAntigravityReleaseSource,
} from "../antigravity/AntigravityReleaseSource.ts";
import { makeAntigravityAuthFlows } from "../antigravity/AntigravityAuth.ts";
import {
  ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV,
  antigravityInstancePaths,
  sweepAntigravityTempRoot,
} from "../antigravity/AntigravityProfile.ts";
import {
  antigravityCredentialFingerprint,
  antigravitySignInConfig,
  writeAntigravityProfileSettings,
} from "../antigravity/AntigravitySignInMethod.ts";
import { holdLaunchGate, makeLaunchGate } from "../managedRuntime/LaunchGate.ts";
import {
  mergeProviderInstanceEnvironment,
  providerInstanceEnvironmentKey,
  withNonInteractiveAgentGitEnv,
} from "../ProviderInstanceEnvironment.ts";
import {
  type AntigravityRuntime,
  makeAntigravityRuntime,
} from "../antigravity/AntigravityRuntime.ts";
import {
  makeAntigravityCliUsageRunner,
  makeAntigravityUsageReader,
  UsageRequestError,
} from "../antigravity/AntigravityUsage.ts";
import { ProviderDriverError } from "../Errors.ts";
import type { ProviderDriver } from "../ProviderDriver.ts";
import { AntigravitySettings } from "@threadlines/contracts";
import * as Schema from "effect/Schema";

export type AntigravityDriverEnv = AcpProviderDriverEnv | ServerSettingsService;

/** Linux's C library: Alpine and other musl systems get Google's musl build. */
function hostLibc(): "glibc" | "musl" {
  if (process.platform !== "linux") return "glibc";
  const report = process.report?.getReport() as
    | { readonly header?: { readonly glibcVersionRuntime?: unknown } }
    | undefined;
  return typeof report?.header?.glibcVersionRuntime === "string" ? "glibc" : "musl";
}

const decodeAntigravitySettings = Schema.decodeSync(AntigravitySettings);
const decodeAntigravitySettingsOption = Schema.decodeUnknownOption(AntigravitySettings);
/**
 * One runtime per install root in this process, shared by every instance:
 * its locks then serialize their installs, prunes, and leases.
 */
const runtimesByRoot = new Map<string, AntigravityRuntime>();
/** Likewise one release source per state folder, so instances share its hourly check. */
const releaseSourcesByStateDir = new Map<string, AntigravityReleaseSource>();

const releaseSourceFor = (
  stateDir: string,
  builtIn: NonNullable<ReturnType<typeof antigravityReleaseFor>>,
): AntigravityReleaseSource => {
  let source = releaseSourcesByStateDir.get(stateDir);
  if (!source) {
    source = makeAntigravityReleaseSource({ builtIn, assetKey: builtIn.assetKey });
    releaseSourcesByStateDir.set(stateDir, source);
  }
  return source;
};

export const AntigravityDriver: ProviderDriver<AntigravitySettings, AntigravityDriverEnv> = {
  driverKind: ANTIGRAVITY_DRIVER_KIND,
  metadata: {
    displayName: ANTIGRAVITY_PRESENTATION.displayName,
    supportsMultipleInstances: true,
  },
  configSchema: AntigravitySettings,
  defaultConfig: () => decodeAntigravitySettings({}),
  create: (input) =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig;
      const paths = antigravityInstancePaths(serverConfig.stateDir, input.instanceId);
      const platformRelease = antigravityReleaseFor(process.platform, process.arch, hostLibc());
      const runtimeRoot = platformRelease
        ? join(serverConfig.stateDir, "tools", "agy", platformRelease.assetKey)
        : undefined;
      let runtime = runtimeRoot ? runtimesByRoot.get(runtimeRoot) : undefined;
      if (platformRelease && runtimeRoot && !runtime) {
        runtime = makeAntigravityRuntime({
          root: runtimeRoot,
          validate: validateAntigravityRuntime,
        });
        runtimesByRoot.set(runtimeRoot, runtime);
      }
      const releases = platformRelease
        ? releaseSourceFor(serverConfig.stateDir, platformRelease)
        : undefined;
      // Leftovers of processes whose server is gone; best effort, off the
      // start path.
      yield* Effect.forkDetach(
        sweepAntigravityTempRoot(paths.tempRoot).pipe(
          Effect.andThen(runtime ? runtime.prune : Effect.void),
          Effect.ignore,
        ),
      );
      // The method, project and key are fixed for this build: changing any
      // of them rebuilds the instance. No process of this build runs yet,
      // so the profile can take the method now.
      const signIn = antigravitySignInConfig(input.config, input.environment);
      // Without it the agent would run the previous method or project (and
      // bill the wrong one), so the instance doesn't start.
      yield* writeAntigravityProfileSettings(paths.profileDir, signIn).pipe(
        Effect.mapError(
          (error) =>
            new ProviderDriverError({
              driver: ANTIGRAVITY_DRIVER_KIND,
              instanceId: input.instanceId,
              detail: error.message,
            }),
        ),
      );
      // Sign-in and sign-out close the instance while they run; their own
      // process starts from a descriptor that ignores the gate.
      const gate = makeLaunchGate();
      const fingerprint = antigravityCredentialFingerprint(signIn);
      const serverSettings = yield* ServerSettingsService;
      const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const mergedEnvironment = mergeProviderInstanceEnvironment(
        input.environment,
        withNonInteractiveAgentGitEnv(),
      );
      let currentBinaryPath = input.config.binaryPath.trim();
      let checkedCustomBinary: { readonly tag: string; readonly supported: boolean } | undefined;
      const checkCustomBinaryMinimum = (binaryPath: string) =>
        Effect.gen(function* () {
          const stat = yield* Effect.promise(() => fs.stat(binaryPath).catch(() => undefined));
          if (stat === undefined) return false;
          const tag = `${resolvePath(binaryPath)}:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
          if (checkedCustomBinary?.tag === tag) return checkedCustomBinary.supported;
          const probeEnv: NodeJS.ProcessEnv = {
            ...mergedEnvironment,
            ...ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV,
          };
          const plan = planCliSpawn(binaryPath, ["--version"], probeEnv);
          const result = yield* spawnAndCollect(
            binaryPath,
            ChildProcess.make(
              plan.command,
              [...plan.args],
              hideWindowsConsole({
                ...plan.options,
                env: probeEnv,
                stdin: "ignore",
              }),
            ),
          ).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, commandSpawner),
            Effect.timeoutOption(Duration.seconds(5)),
            Effect.result,
          );
          const supported =
            Result.isSuccess(result) &&
            Option.isSome(result.success) &&
            result.success.value.code === 0 &&
            meetsAntigravityMinimum(result.success.value.stdout.trim()) === true;
          checkedCustomBinary = { tag, supported };
          return supported;
        });
      const resolveUsageExecutable = Effect.gen(function* () {
        yield* holdLaunchGate(gate, () => new UsageRequestError({ reason: "auth busy" }));
        if (currentBinaryPath) {
          if (
            isLegacyAntigravityServerPath(currentBinaryPath) ||
            !existsSync(currentBinaryPath) ||
            !(yield* checkCustomBinaryMinimum(currentBinaryPath))
          ) {
            return yield* Effect.fail(new UsageRequestError({ reason: "not installed" }));
          }
          return currentBinaryPath;
        }
        if (!runtime) {
          return yield* Effect.fail(new UsageRequestError({ reason: "not installed" }));
        }
        const leased = yield* runtime.acquire.pipe(
          Effect.mapError(() => new UsageRequestError({ reason: "not installed" })),
        );
        if (leased.kind !== "cli" || meetsAntigravityMinimum(leased.version) !== true) {
          return yield* Effect.fail(new UsageRequestError({ reason: "not installed" }));
        }
        return leased.executable;
      });
      // Plan limits via `agy usage --json`, banked resets, and email for a Google sign-in.
      const usage = yield* makeAntigravityUsageReader({
        profileDir: paths.profileDir,
        method: signIn.method,
        fingerprint,
        ...(signIn.project ? { project: signIn.project } : {}),
        gate,
        runCliUsage: makeAntigravityCliUsageRunner({
          resolveExecutable: resolveUsageExecutable,
          tempRoot: paths.tempRoot,
          baseEnvironment: mergedEnvironment,
          signIn,
          commandSpawner,
        }),
      });
      const descriptor = makeAntigravityDescriptor({
        paths,
        runtime,
        releases,
        gate,
        signIn,
        skillsCwd: serverConfig.cwd,
        usage,
        onBinaryPath: (nextPath) => {
          currentBinaryPath = nextPath.trim();
        },
      });
      const instance = yield* makeAcpProviderDriver(descriptor, {
        promptSuggestions: ({ settings: effectiveSettings, environment, getSnapshot }) =>
          Effect.gen(function* () {
            const customBinary = effectiveSettings.binaryPath.trim();
            const getVersionKey = customBinary
              ? Effect.promise(() =>
                  fs.stat(customBinary).then(
                    (stat) =>
                      `custom:${resolvePath(customBinary)}:${stat.size}:${Math.trunc(stat.mtimeMs)}`,
                    () => `custom:${resolvePath(customBinary)}`,
                  ),
                )
              : runtime
                ? runtime.installed.pipe(Effect.map((installed) => installed?.releaseId))
                : Effect.succeed(undefined);
            const warmSampler = yield* makeWarmAcpPromptSuggestionSampler({
              descriptor,
              settings: effectiveSettings,
              environment,
              commandSpawner,
              fileSystem,
              getVersionKey,
              isFailureText: isAntigravityErrorText,
            });
            yield* Stream.runForEach(serverSettings.streamChanges, (next) =>
              next.antigravitySuggestions ? Effect.void : warmSampler.close,
            ).pipe(Effect.ignoreCause({ log: false }), Effect.forkScoped);
            const skip = (reason: string) => Effect.annotateCurrentSpan("suggestion.skip", reason);
            const isAllowed = (targetModelName: string | undefined) =>
              Effect.gen(function* () {
                if (!isAntigravityPromptSuggestionAuthSupported(signIn.method)) {
                  yield* skip("auth");
                  return false;
                }
                const on = yield* serverSettings.readStored.pipe(
                  Effect.map((current) => current.antigravitySuggestions),
                  Effect.orElseSucceed(() => false),
                );
                if (!on) {
                  yield* warmSampler.close;
                  yield* skip("disabled");
                  return false;
                }
                const current = yield* getSnapshot;
                const nearLimit = isAntigravitySuggestionUsageNearLimit(
                  current.accountUsage,
                  targetModelName,
                  yield* Clock.currentTimeMillis,
                );
                if (nearLimit) yield* skip("usage-limit");
                return !nearLimit;
              });
            return {
              nativeEnabled: serverSettings.readStored.pipe(
                Effect.map((current) => current.antigravitySuggestions),
                Effect.orElseSucceed(() => false),
              ),
              shouldSuggest: () =>
                Effect.gen(function* () {
                  const current = yield* getSnapshot;
                  const target = selectAntigravitySuggestionTarget(current.models);
                  if (target === undefined) return yield* skip("no-model").pipe(Effect.as(false));
                  return yield* isAllowed(target.modelName);
                }),
              hasEmptyComposer: suggestionRetryPresence(serverConfig).hasEmptyComposer,
              sample: ({ cwd, messages, retryIf }) =>
                Effect.gen(function* () {
                  const prompt = buildTranscriptPromptSuggestionPrompt(messages);
                  if (prompt === undefined)
                    return yield* skip("no-context").pipe(Effect.as(undefined));
                  // Select and quota-check one target from a single snapshot so
                  // a catalog refresh cannot switch models between check and call.
                  const current = yield* getSnapshot;
                  const target = selectAntigravitySuggestionTarget(current.models);
                  if (target === undefined)
                    return yield* skip("no-model").pipe(Effect.as(undefined));
                  if (!(yield* isAllowed(target.modelName))) return undefined;
                  let checkedModelName = target.modelName;
                  const sampled = yield* warmSampler.sample({
                    cwd,
                    prompt,
                    model: target.model,
                    options: target.options,
                    retryIf,
                    shouldProceed: () => isAllowed(target.modelName),
                    allowLiveModel: ({ name }) => {
                      checkedModelName = name;
                      return isAllowed(name);
                    },
                  });
                  if (sampled === undefined) return undefined;
                  return (yield* isAllowed(checkedModelName)) ? sampled : undefined;
                }),
              close: warmSampler.close,
            };
          }),
      }).create(input);
      usage.attach(instance.snapshot);
      const builtEnvironment = providerInstanceEnvironmentKey(input.environment);
      const authFlows = makeAntigravityAuthFlows({
        descriptor: makeAntigravityDescriptor({
          paths,
          runtime,
          releases,
          signIn,
        }),
        settings: { ...input.config, enabled: input.enabled },
        environment: mergedEnvironment,
        childProcessSpawner: commandSpawner,
        profileDir: paths.profileDir,
        gate,
        // Built per run: the drain stops sessions on every poll.
        stopSessions: Effect.suspend(() => instance.adapter.stopAll()).pipe(Effect.ignore),
        signIn,
        httpClient: yield* HttpClient.HttpClient,
      });
      return {
        ...instance,
        ...(signIn.method === "oauth-personal" || signIn.method === "oauth-business"
          ? {
              accountUsage: {
                consumeRateLimitResetCredit: (claimInput) => usage.claimBankedReset(claimInput),
              },
            }
          : {}),
        authFlows: {
          ...authFlows,
          // A sign-in or sign-out cancels a limits read and forgets the old
          // account's numbers, before and after.
          run: (flow) =>
            usage.reset.pipe(Effect.andThen(authFlows.run(flow)), Effect.ensuring(usage.reset)),
          // The sign-in settings and every variable (ADC paths included)
          // match what this build was created from.
          builtFrom: (entry) => {
            if (providerInstanceEnvironmentKey(entry.environment) !== builtEnvironment)
              return false;
            const decoded = decodeAntigravitySettingsOption(entry.config ?? {});
            return (
              Option.isSome(decoded) &&
              antigravityCredentialFingerprint(
                antigravitySignInConfig(decoded.value, entry.environment),
              ) === fingerprint
            );
          },
        },
      };
    }),
};
