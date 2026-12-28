import {
  SOURCE_CONTROL_TOOL_PREFLIGHT_MESSAGE,
  SourceControlToolUpdateError,
  type SourceControlDiscoveryResult,
  type SourceControlToolUpdateInput,
  type SourceControlToolUpdateTarget,
  type SourceControlToolMaintenanceState,
  type VcsError,
} from "@threadlines/contracts";
import { isCommandAvailable, refreshWindowsPath } from "@threadlines/shared/shell";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  gitForWindowsUpdateRecipe,
  selectSourceControlToolPackageManager,
  sourceControlToolLabel,
  sourceControlToolPackageRecipe,
  TOOL_RELEASE_URLS,
} from "./SourceControlToolPackages.ts";
import {
  parseGitHubCliVersion,
  parseGitVersion,
  parseJjVersion,
} from "./SourceControlToolVersionAdvisory.ts";
import { isWinGetInstallCancelled, isWinGetUpdateNotApplicable } from "./SourceControlWinGet.ts";

const isSourceControlToolUpdateError = Schema.is(SourceControlToolUpdateError);

const UPDATE_TIMEOUT_MS = 5 * 60_000;
const UPDATE_OUTPUT_MAX_BYTES = 10_000;

type ToolStates = ReadonlyMap<SourceControlToolUpdateTarget, SourceControlToolMaintenanceState>;

/** Whether an update took the tool's slot, and the entry it replaced. */
interface UpdateSlot {
  readonly acquired: boolean;
  readonly previous: SourceControlToolMaintenanceState | undefined;
}

/** The caller's checks around one install or update. */
export interface SourceControlToolUpdateChecks {
  /**
   * Runs once the tool's slot is taken, so setup polls already show the job
   * as queued while the caller confirms it may run. A failure, or the caller
   * leaving, gives the slot back.
   */
  readonly preflight?: Effect.Effect<void, SourceControlToolUpdateError>;
  /** Runs after the installer, before the job is marked finished. */
  readonly verify?: () => Effect.Effect<void, SourceControlToolUpdateError>;
}

export interface SourceControlToolMaintenanceShape {
  readonly getState: Effect.Effect<ReadonlyArray<SourceControlToolMaintenanceState>>;
  readonly update: (
    input: SourceControlToolUpdateInput,
    checks?: SourceControlToolUpdateChecks,
  ) => Effect.Effect<SourceControlToolMaintenanceResult, SourceControlToolUpdateError>;
}

export interface SourceControlToolMaintenanceResult {
  readonly status: "completed" | "started";
}

export interface SourceControlToolMaintenanceOptions {
  readonly commandAvailable?: (command: string) => boolean;
  readonly platform?: NodeJS.Platform;
}

export class SourceControlToolMaintenance extends Context.Service<
  SourceControlToolMaintenance,
  SourceControlToolMaintenanceShape
>()("threadlines/source-control/SourceControlToolMaintenance") {}

function updateError(target: SourceControlToolUpdateTarget, reason: string) {
  return new SourceControlToolUpdateError({ target, reason });
}

/** `brew upgrade <formula>` on a tool Homebrew never installed — the binary on
 *  the PATH came from somewhere else — fails with "Error: <formula> not
 *  installed". Discovery normally filters these out before offering an update,
 *  so this classifier only catches the race where the environment changed in
 *  between. */
function isHomebrewFormulaNotInstalled(cause: VcsError): boolean {
  return cause._tag === "VcsProcessExitError" && /Error: \S+ not installed/u.test(cause.detail);
}

function packageManagerFailureReason(input: {
  readonly target: SourceControlToolUpdateTarget;
  readonly operation: "install" | "update";
  readonly manager: "homebrew" | "winget";
  readonly cause: VcsError;
}): string {
  if (input.manager === "winget" && input.cause._tag === "VcsProcessTimeoutError") {
    return `${sourceControlToolLabel(input.target)} ${input.operation === "install" ? "installation" : "update"} timed out. Check for a Windows permission prompt, then rescan before retrying. The installer may still finish.`;
  }
  if (input.manager === "winget" && isWinGetInstallCancelled(input.cause)) {
    return `${sourceControlToolLabel(input.target)} ${input.operation === "install" ? "installation" : "update"} was cancelled. Try again and approve the Windows permission prompt.`;
  }
  if (
    input.manager === "winget" &&
    input.operation === "update" &&
    isWinGetUpdateNotApplicable(input.cause)
  ) {
    const label = sourceControlToolLabel(input.target);
    return `WinGet does not currently offer a newer compatible ${label} package. Its catalog may still be behind the latest official release; use the official release link or check again later.`;
  }
  if (
    input.manager === "homebrew" &&
    input.operation === "update" &&
    isHomebrewFormulaNotInstalled(input.cause)
  ) {
    const label = sourceControlToolLabel(input.target);
    return `The ${label} on this server was not installed with Homebrew, so \`brew upgrade\` cannot update it. Update it with the tool that installed it, or use the official release link.`;
  }

  return toolFailureReason(input.target, input.operation);
}

/** For a failure with no better explanation. What the installer printed goes to the log. */
function toolFailureReason(
  target: SourceControlToolUpdateTarget,
  operation: "install" | "update",
): string {
  // The notice's title and the tool's row already name the tool.
  const run = operation === "install" ? "installer" : "update";
  return `The ${run} didn't finish. Check your internet connection and try again, or get it from ${TOOL_RELEASE_URLS[target]}.`;
}

export function currentSourceControlToolVersion(
  discovery: SourceControlDiscoveryResult,
  target: SourceControlToolUpdateTarget,
): string | null {
  const item =
    target === "git" || target === "jj"
      ? discovery.versionControlSystems.find((candidate) => candidate.kind === target)
      : discovery.sourceControlProviders.find((candidate) => {
          switch (target) {
            case "github-cli":
              return candidate.kind === "github";
            case "gitlab-cli":
              return candidate.kind === "gitlab";
            case "azure-cli":
              return candidate.kind === "azure-devops";
          }
        });
  if (!item) return null;
  const rawVersion = Option.getOrNull(item.version);
  const detectedVersion = rawVersion
    ? target === "git"
      ? parseGitVersion(rawVersion)
      : target === "jj"
        ? parseJjVersion(rawVersion)
        : target === "github-cli"
          ? parseGitHubCliVersion(rawVersion)
          : rawVersion
    : null;
  return detectedVersion ?? item.versionAdvisory?.currentVersion ?? null;
}

export function hasVerifiedSourceControlToolUpdateAction(
  discovery: SourceControlDiscoveryResult,
  target: SourceControlToolUpdateTarget,
  operation: NonNullable<SourceControlToolUpdateInput["operation"]> = "update",
): boolean {
  const item =
    target === "git" || target === "jj"
      ? discovery.versionControlSystems.find((candidate) => candidate.kind === target)
      : discovery.sourceControlProviders.find((candidate) => {
          switch (target) {
            case "github-cli":
              return candidate.kind === "github";
            case "gitlab-cli":
              return candidate.kind === "gitlab";
            case "azure-cli":
              return candidate.kind === "azure-devops";
          }
        });
  return (
    item?.versionAdvisory?.actions.some(
      (action) =>
        action.kind === "runUpdate" &&
        action.target === target &&
        (action.operation ?? "update") === operation,
    ) === true
  );
}

export const make = Effect.fn("makeSourceControlToolMaintenance")(function* (
  options?: SourceControlToolMaintenanceOptions,
) {
  const config = yield* ServerConfig;
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const platform = options?.platform ?? process.platform;
  const commandAvailable =
    options?.commandAvailable ?? ((command: string) => isCommandAvailable(command, { platform }));
  const scope = yield* Effect.scope;
  const installerLock = yield* Semaphore.make(1);
  const states = yield* Ref.make<ToolStates>(new Map());
  const setState = (state: SourceControlToolMaintenanceState) =>
    Ref.update(states, (current) => new Map(current).set(state.target, state));

  const update: SourceControlToolMaintenanceShape["update"] = Effect.fn(
    "SourceControlToolMaintenance.update",
  )(function* (input, checks) {
    const { target } = input;
    const operation = input.operation ?? "update";
    const useGitForWindowsUpdater =
      platform === "win32" && operation === "update" && target === "git";
    if (useGitForWindowsUpdater && !commandAvailable("git")) {
      return yield* updateError(
        target,
        "The official Git for Windows updater is not available on this server.",
      );
    }
    const packageManager = useGitForWindowsUpdater
      ? null
      : selectSourceControlToolPackageManager({ platform, commandAvailable });
    if (!useGitForWindowsUpdater && packageManager === null) {
      return yield* updateError(
        target,
        "No supported package manager is available on this server for one-click source control tool maintenance.",
      );
    }
    const recipe = useGitForWindowsUpdater
      ? gitForWindowsUpdateRecipe()
      : sourceControlToolPackageRecipe({
          manager: packageManager!,
          target,
          operation,
        });
    if (recipe === null) {
      return yield* updateError(
        target,
        `${sourceControlToolLabel(target)} does not have a verified ${packageManager ?? "official"} update recipe yet.`,
      );
    }

    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const waiting = {
          target,
          operation,
          status: "queued",
          message: "Waiting for another install to finish.",
        } satisfies SourceControlToolMaintenanceState;
        const slot = yield* Ref.modify(states, (current): readonly [UpdateSlot, ToolStates] => {
          const existing = current.get(target);
          if (existing && ["queued", "running", "checking"].includes(existing.status))
            return [{ acquired: false, previous: existing }, current];
          return [
            { acquired: true, previous: existing },
            new Map(current).set(
              target,
              checks?.preflight
                ? { ...waiting, message: SOURCE_CONTROL_TOOL_PREFLIGHT_MESSAGE }
                : waiting,
            ),
          ];
        });
        if (!slot.acquired) {
          return yield* updateError(
            target,
            "This tool already has an install or update in progress.",
          );
        }

        if (checks?.preflight) {
          yield* restore(checks.preflight).pipe(
            Effect.onExit((exit) =>
              Exit.isSuccess(exit)
                ? setState(waiting)
                : Ref.update(states, (current) => {
                    const next = new Map(current);
                    if (slot.previous) next.set(target, slot.previous);
                    else next.delete(target);
                    return next;
                  }),
            ),
          );
        }

        const run = Effect.gen(function* () {
          yield* setState({
            target,
            operation,
            status: "running",
            // The package manager downloads before requesting elevation. A
            // background permission prompt may need opening from the taskbar.
            message:
              platform === "win32"
                ? "Downloading and installing. Windows may ask for permission after the download finishes. You can stay on this page. If the prompt stays behind the app, click the flashing shield in the taskbar."
                : operation === "install"
                  ? "Installing."
                  : "Updating.",
          });
          let updaterStarted = false;
          for (const step of recipe.steps) {
            const homebrewRefreshEnv =
              packageManager === "homebrew" && operation === "update" && step.command === "brew"
                ? { HOMEBREW_API_AUTO_UPDATE_SECS: "0" }
                : undefined;
            const output = yield* vcsProcess
              .run({
                operation: `source-control.tool.${operation}`,
                command: step.command,
                args: step.args,
                cwd: config.cwd,
                ...(homebrewRefreshEnv !== undefined ? { env: homebrewRefreshEnv } : {}),
                timeoutMs: UPDATE_TIMEOUT_MS,
                maxOutputBytes: UPDATE_OUTPUT_MAX_BYTES,
                appendTruncationMarker: true,
                ...(useGitForWindowsUpdater ? { allowNonZeroExit: true } : {}),
              })
              .pipe(
                Effect.tapError((cause) =>
                  Effect.logWarning("source control tool maintenance failed", {
                    target,
                    operation,
                    error: cause.message,
                  }),
                ),
                Effect.mapError((cause) =>
                  useGitForWindowsUpdater
                    ? updateError(target, toolFailureReason(target, operation))
                    : updateError(
                        target,
                        packageManagerFailureReason({
                          target,
                          operation,
                          manager: packageManager!,
                          cause,
                        }),
                      ),
                ),
              );

            if (useGitForWindowsUpdater) {
              if (output.exitCode !== 0 && output.exitCode !== 2) {
                yield* Effect.logWarning("source control tool maintenance failed", {
                  target,
                  operation,
                  exitCode: output.exitCode,
                  error: output.stderr.trim() || output.stdout.trim(),
                });
                return yield* updateError(target, toolFailureReason(target, operation));
              }
              updaterStarted ||= output.exitCode === 2;
            }
          }
          yield* Effect.promise(() => refreshWindowsPath({ platform, afterInstall: true }));
          yield* setState({
            target,
            operation,
            status: "checking",
            message: "Checking installation.",
          });
          if (checks?.verify) yield* checks.verify();
          yield* setState({
            target,
            operation,
            status: updaterStarted ? "started" : "succeeded",
            message: updaterStarted
              ? "Finish the Windows installer, then rescan. If it isn't showing, click the flashing shield in the taskbar."
              : operation === "install"
                ? "Installed."
                : "Update finished.",
          });
          return { status: updaterStarted ? "started" : "completed" } as const;
        });
        // The environment owns this job. Closing Settings or reconnecting only
        // detaches the caller; it does not interrupt the installer.
        return yield* installerLock
          .withPermits(1)(run)
          .pipe(
            Effect.catchCause((cause) => {
              const error = Cause.squash(cause);
              return setState({
                target,
                operation,
                status: "failed",
                message: isSourceControlToolUpdateError(error)
                  ? error.reason
                  : "The installer stopped unexpectedly. Try again.",
              }).pipe(Effect.andThen(Effect.failCause(cause)));
            }),
            Effect.interruptible,
            Effect.forkIn(scope),
            Effect.flatMap((fiber) => restore(Fiber.join(fiber))),
          );
      }),
    );
  });

  return SourceControlToolMaintenance.of({
    update,
    getState: Ref.get(states).pipe(Effect.map((current) => [...current.values()])),
  });
});

export const layer = Layer.effect(SourceControlToolMaintenance, make());
