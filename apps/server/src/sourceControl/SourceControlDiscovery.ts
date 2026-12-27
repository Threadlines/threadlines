import { realpathSync } from "node:fs";

import {
  type GitDiscoveryDetails,
  type SourceControlDiscoveryResult,
  type SourceControlProviderDiscoveryItem,
  type VcsDiscoveryItem,
  type VcsDriverKind,
} from "@threadlines/contracts";
import { validateCustomGitBinaryPath, validateCustomJjBinaryPath } from "@threadlines/shared/git";
import { isCommandAvailable, resolveCommandPath } from "@threadlines/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient } from "effect/http";

import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { parseGitConfigList } from "../vcs/gitConfigSnapshot.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as SourceControlProviderDiscovery from "./SourceControlProviderDiscovery.ts";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";
import {
  isHomebrewCellarExecutable,
  linuxGitInstallCommand,
  selectSourceControlToolPackageManager,
} from "./SourceControlToolPackages.ts";
import * as SourceControlToolVersionAdvisory from "./SourceControlToolVersionAdvisory.ts";
import * as SourceControlWinGet from "./SourceControlWinGet.ts";

interface DiscoveryProbe {
  readonly label: string;
  readonly executable?: string;
  readonly versionArgs?: ReadonlyArray<string>;
  readonly implemented: boolean;
  readonly installHint: string;
}

type VcsProbe = DiscoveryProbe & {
  readonly kind: VcsDriverKind;
  readonly executable: string;
  readonly versionArgs: ReadonlyArray<string>;
};

interface DiscoveryProbeResult<Kind extends string> {
  readonly kind: Kind;
  readonly label: string;
  readonly executable?: string;
  readonly implemented: boolean;
  readonly status: "available" | "missing";
  readonly version: Option.Option<string>;
  readonly installHint: string;
  readonly detail: Option.Option<string>;
  readonly gitDetails?: GitDiscoveryDetails;
}

const MAC_GIT_INSTALL_HINT =
  "Git comes with Apple's command line developer tools. Run xcode-select --install in Terminal to install them.";

const VCS_PROBES: ReadonlyArray<VcsProbe> = [
  {
    kind: "git",
    label: "Git",
    executable: "git",
    versionArgs: ["--version"],
    implemented: true,
    installHint: "Install Git from https://git-scm.com/downloads or with your package manager.",
  },
  {
    kind: "jj",
    label: "Jujutsu",
    executable: "jj",
    versionArgs: ["--version"],
    implemented: true,
    installHint:
      "Install Jujutsu from https://docs.jj-vcs.dev/latest/install-and-setup/ or with your package manager.",
  },
];

export interface SourceControlDiscoveryShape {
  readonly discover: Effect.Effect<SourceControlDiscoveryResult>;
}

export interface SourceControlDiscoveryOptions {
  readonly commandAvailable?: SourceControlProviderDiscovery.CommandAvailability;
  readonly latestVersionResolver?: SourceControlToolVersionAdvisory.LatestVersionResolver;
  readonly winGetVersionResolver?: SourceControlWinGet.LatestWinGetVersionResolver;
  readonly homebrewVersionResolver?: SourceControlToolVersionAdvisory.LatestHomebrewVersionResolver;
  readonly platform?: NodeJS.Platform;
  /** Test seam for the "is this executable a Homebrew keg" check, which
   *  otherwise reads the real filesystem. */
  readonly homebrewManagedExecutable?: (executable: string) => boolean;
}

export class SourceControlDiscovery extends Context.Service<
  SourceControlDiscovery,
  SourceControlDiscoveryShape
>()("threadlines/source-control/SourceControlDiscovery") {}

function missingProbeResult<Kind extends string>(
  input: DiscoveryProbe & { readonly kind: Kind },
  options?: {
    readonly executable?: string;
    readonly detail?: Option.Option<string>;
  },
): DiscoveryProbeResult<Kind> {
  return {
    kind: input.kind,
    label: input.label,
    ...(options?.executable ? { executable: options.executable } : {}),
    implemented: input.implemented,
    status: "missing" as const,
    version: Option.none<string>(),
    installHint: input.installHint,
    detail: options?.detail ?? Option.some(input.installHint),
  } satisfies DiscoveryProbeResult<Kind>;
}

export const make = Effect.fn("makeSourceControlDiscovery")(function* (
  options?: SourceControlDiscoveryOptions,
) {
  const config = yield* ServerConfig;
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const serverSettings = yield* Effect.serviceOption(ServerSettingsService);
  const sourceControlProviders = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  type CustomBinaryPathReadResult =
    | { readonly ok: true; readonly path: string }
    | { readonly ok: false; readonly detail: string };

  const readGitBinaryPath: Effect.Effect<CustomBinaryPathReadResult> = Option.match(
    serverSettings,
    {
      onNone: () => Effect.succeed<CustomBinaryPathReadResult>({ ok: true, path: "" }),
      onSome: (service) =>
        service.readStored.pipe(
          Effect.map((settings): CustomBinaryPathReadResult => ({
            ok: true,
            path: settings.gitBinaryPath.trim(),
          })),
          Effect.catch((cause) =>
            Effect.succeed<CustomBinaryPathReadResult>({
              ok: false,
              detail:
                Option.getOrNull(SourceControlProviderDiscovery.detailFromCause(cause)) ??
                "Could not read server settings for Git binary path.",
            }),
          ),
        ),
    },
  );
  const readJjBinaryPath: Effect.Effect<CustomBinaryPathReadResult> = Option.match(serverSettings, {
    onNone: () => Effect.succeed<CustomBinaryPathReadResult>({ ok: true, path: "" }),
    onSome: (service) =>
      service.readStored.pipe(
        Effect.map((settings): CustomBinaryPathReadResult => ({
          ok: true,
          path: settings.jjBinaryPath.trim(),
        })),
        Effect.catch((cause) =>
          Effect.succeed<CustomBinaryPathReadResult>({
            ok: false,
            detail:
              Option.getOrNull(SourceControlProviderDiscovery.detailFromCause(cause)) ??
              "Could not read server settings for Jujutsu binary path.",
          }),
        ),
      ),
  });
  const platform = options?.platform ?? process.platform;
  const binaryPathPlatform = platform === "win32" ? "windows" : "posix";
  const commandAvailable =
    options?.commandAvailable ?? ((command) => isCommandAvailable(command, { platform }));
  const latestVersionResolver =
    options?.latestVersionResolver ?? (() => Effect.succeed<string | null>(null));
  const packageManager = () =>
    selectSourceControlToolPackageManager({ platform, commandAvailable });
  /** The command that installs Git on this Linux computer, when nothing here can run it. */
  const gitInstallCommand = () =>
    platform === "linux" && packageManager() === null
      ? linuxGitInstallCommand(commandAvailable)
      : null;
  const gitProbeWithHint = (entry: VcsProbe): VcsProbe => {
    if (entry.kind !== "git") return entry;
    if (platform === "darwin") return { ...entry, installHint: MAC_GIT_INSTALL_HINT };
    const command = gitInstallCommand();
    return command === null ? entry : { ...entry, installHint: `Run ${command} in a terminal.` };
  };
  const homebrewManagedExecutable =
    options?.homebrewManagedExecutable ??
    ((executable: string): boolean => {
      const executablePath = resolveCommandPath(executable, { platform });
      let executableRealPath = executablePath;
      if (executablePath !== null) {
        try {
          executableRealPath = realpathSync(executablePath);
        } catch {
          executableRealPath = executablePath;
        }
      }
      return isHomebrewCellarExecutable({
        executableRealPath,
        brewCommandPath: resolveCommandPath("brew", { platform }),
      });
    });
  // Git for Windows has its own official updater, so it does not have to wait
  // for WinGet. Other Windows tools still use WinGet. `brew upgrade` only works
  // on kegs Homebrew itself installed, so the tool in use must resolve
  // into the Cellar — Apple's `/usr/bin/git` or a `gh` from its own installer
  // would make it fail with "Error: <formula> not installed".
  const isCustomVcsBinary = (
    item: VcsDiscoveryItem | SourceControlProviderDiscoveryItem,
  ): boolean =>
    (item.kind === "git" && item.executable !== undefined && item.executable !== "git") ||
    (item.kind === "jj" && item.executable !== undefined && item.executable !== "jj");

  const canRunToolUpdateFor = (
    item: VcsDiscoveryItem | SourceControlProviderDiscoveryItem,
  ): boolean => {
    if (isCustomVcsBinary(item)) {
      return false;
    }
    if (platform === "win32" && item.status === "available" && item.kind === "git") {
      return true;
    }
    const manager = packageManager();
    if (manager === "winget") return true;
    if (manager !== "homebrew") return false;
    return item.executable !== undefined && homebrewManagedExecutable(item.executable);
  };

  const readGitDetails = (executable: string): Effect.Effect<GitDiscoveryDetails> =>
    vcsProcess
      .run({
        operation: "source-control.discovery.gitConfig",
        command: executable,
        args: ["config", "--global", "--includes", "-z", "--list"],
        cwd: config.cwd,
        allowNonZeroExit: true,
        timeoutMs: 5_000,
        maxOutputBytes: 128_000,
      })
      .pipe(
        Effect.map((result) => {
          const snapshot = parseGitConfigList(result.exitCode === 0 ? result.stdout : "");
          const resolvedBinaryPath =
            resolveCommandPath(executable, { platform }) ??
            (executable !== "git" ? executable : null);
          return {
            userName: snapshot.get("user.name"),
            userEmail: snapshot.get("user.email"),
            commitSigning: snapshot.getBoolean("commit.gpgsign") === true,
            signingFormat: snapshot.get("gpg.format"),
            signingKeyConfigured: snapshot.get("user.signingkey") !== null,
            resolvedBinaryPath,
          } satisfies GitDiscoveryDetails;
        }),
        Effect.catch(() =>
          Effect.succeed<GitDiscoveryDetails>({
            userName: null,
            userEmail: null,
            commitSigning: false,
            signingFormat: null,
            signingKeyConfigured: false,
            resolvedBinaryPath:
              resolveCommandPath(executable, { platform }) ??
              (executable !== "git" ? executable : null),
          }),
        ),
      );

  const probe = <Kind extends VcsDriverKind>(
    input: DiscoveryProbe & { readonly kind: Kind },
  ): Effect.Effect<DiscoveryProbeResult<Kind>> =>
    Effect.gen(function* () {
      const configuredBinaryRead: CustomBinaryPathReadResult =
        input.kind === "git"
          ? yield* readGitBinaryPath
          : input.kind === "jj"
            ? yield* readJjBinaryPath
            : { ok: true, path: "" };
      if (!configuredBinaryRead.ok) {
        return missingProbeResult(input, {
          detail: Option.some(configuredBinaryRead.detail),
        });
      }
      const configuredBinary = configuredBinaryRead.path;
      if (configuredBinary.length > 0) {
        const invalidReason =
          input.kind === "git"
            ? validateCustomGitBinaryPath(configuredBinary, binaryPathPlatform)
            : input.kind === "jj"
              ? validateCustomJjBinaryPath(configuredBinary, binaryPathPlatform)
              : null;
        if (invalidReason !== null) {
          return missingProbeResult(input, {
            executable: configuredBinary,
            detail: Option.some(invalidReason),
          });
        }
      }
      const executable = configuredBinary.length > 0 ? configuredBinary : input.executable;
      const versionArgs = input.versionArgs;

      if (!executable || !versionArgs) {
        return missingProbeResult(input);
      }

      if (!commandAvailable(executable)) {
        return missingProbeResult(input, {
          executable,
          detail: Option.some(
            configuredBinary.length > 0
              ? `${executable} was not found or is not executable.`
              : `${executable} was not found on the server PATH.`,
          ),
        });
      }

      return yield* vcsProcess
        .run({
          operation: "source-control.discovery.probe",
          command: executable,
          args: versionArgs,
          cwd: config.cwd,
          timeoutMs: 5_000,
          maxOutputBytes: 8_000,
          appendTruncationMarker: true,
        })
        .pipe(
          Effect.flatMap((result) =>
            Effect.gen(function* () {
              const gitDetails =
                input.kind === "git" ? yield* readGitDetails(executable) : undefined;
              return {
                kind: input.kind,
                label: input.label,
                executable,
                implemented: input.implemented,
                status: "available" as const,
                version: Option.orElse(
                  SourceControlProviderDiscovery.firstNonEmptyLine(result.stdout),
                  () => SourceControlProviderDiscovery.firstNonEmptyLine(result.stderr),
                ),
                installHint: input.installHint,
                detail: Option.none<string>(),
                ...(gitDetails !== undefined ? { gitDetails } : {}),
              } satisfies DiscoveryProbeResult<Kind>;
            }),
          ),
          Effect.catch((cause) =>
            Effect.succeed(
              missingProbeResult(input, {
                executable,
                detail: SourceControlProviderDiscovery.detailFromCause(cause),
              }),
            ),
          ),
        );
    });

  const withVersionAdvisory = <Item extends VcsDiscoveryItem | SourceControlProviderDiscoveryItem>(
    item: Item,
  ): Effect.Effect<Item> => {
    const sourceControlToolPackageManager = packageManager();
    return SourceControlToolVersionAdvisory.withSourceControlToolVersionAdvisory({
      item,
      platform,
      latestVersionResolver,
      ...(options?.winGetVersionResolver
        ? { winGetVersionResolver: options.winGetVersionResolver }
        : {}),
      ...(options?.homebrewVersionResolver
        ? { homebrewVersionResolver: options.homebrewVersionResolver }
        : {}),
      canRunUpdate: canRunToolUpdateFor(item),
      packageManager: sourceControlToolPackageManager,
      canRunInstall:
        !isCustomVcsBinary(item) &&
        sourceControlToolPackageManager !== null &&
        item.status !== "available" &&
        item.executable !== undefined &&
        !commandAvailable(item.executable),
      ...(item.kind === "git" && !isCustomVcsBinary(item)
        ? { installCommand: gitInstallCommand() }
        : {}),
    });
  };

  return SourceControlDiscovery.of({
    discover: Effect.suspend(() =>
      Effect.all({
        versionControlSystems: Effect.all(
          VCS_PROBES.map((entry) => probe(gitProbeWithHint(entry))) as ReadonlyArray<
            Effect.Effect<VcsDiscoveryItem>
          >,
          { concurrency: "unbounded" },
        ).pipe(
          Effect.flatMap((items) =>
            Effect.forEach(items, withVersionAdvisory, {
              concurrency: "unbounded",
            }),
          ),
        ),
        sourceControlProviders: sourceControlProviders.discover.pipe(
          Effect.flatMap((items) =>
            Effect.forEach(items, withVersionAdvisory, {
              concurrency: "unbounded",
            }),
          ),
        ),
      }),
    ),
  });
});

export const layer = Layer.effect(
  SourceControlDiscovery,
  Effect.gen(function* () {
    const httpClient = yield* HttpClient.HttpClient;
    const config = yield* ServerConfig;
    const vcsProcess = yield* VcsProcess.VcsProcess;
    return yield* make({
      latestVersionResolver: (target) =>
        SourceControlToolVersionAdvisory.resolveLatestToolVersion(target).pipe(
          Effect.provideService(HttpClient.HttpClient, httpClient),
        ),
      winGetVersionResolver: SourceControlWinGet.makeLatestWinGetVersionResolver({
        cwd: config.cwd,
        vcsProcess,
      }),
      homebrewVersionResolver: SourceControlToolVersionAdvisory.makeLatestHomebrewVersionResolver({
        httpClient,
      }),
    });
  }),
);
