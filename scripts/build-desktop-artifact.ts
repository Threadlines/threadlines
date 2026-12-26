#!/usr/bin/env node

import { accessSync as nodeFsAccessSync, constants as nodeFsConstants } from "node:fs";
import { stringify as stringifyYamlValue } from "yaml";
import desktopPackageJson from "../apps/desktop/package.json" with { type: "json" };
import serverPackageJson from "../apps/server/package.json" with { type: "json" };
import rootPackageJson from "../package.json" with { type: "json" };

import {
  VENDOR_DIRECTORY_NAME,
  VENDORED_INJECTED_SCRIPT_FILENAME,
} from "@threadlines/shared/previewInjectedScript";
import { BRAND_ASSET_PATHS } from "./lib/brand-assets.ts";
import { getDefaultBuildArch } from "./lib/build-target-arch.ts";
import { checkLinuxAppLibraryFloor } from "./lib/linux-library-floor.ts";
import {
  MAC_ADAPTIVE_ICON_ASSETS_CAR_FILE_NAME,
  MAC_ADAPTIVE_ICON_NAME,
  buildMacAdaptiveIconSync,
} from "./lib/mac-adaptive-icon.ts";
import { resolveCatalogDependencies } from "./lib/resolve-catalog.ts";
import {
  BUNDLED_SERVER_DIST_DIR,
  desktopServerDependencies,
  SERVER_DIST_DIR,
} from "./lib/server-bundles.ts";
import { parseUpdateManifest, serializeUpdateManifest } from "./lib/update-manifest.ts";
import { isTransientNetworkFailure } from "./fetch-with-network-retry.ts";
import { APP_THREAD_LINK_SCHEMES } from "@threadlines/shared/appThreadLinks";
import {
  DESKTOP_PASSKEY_KEYCHAIN_GROUP_FIELD,
  DESKTOP_RELEASE_APP_ID,
} from "@threadlines/shared/desktopIdentity";
import { prepareMacPasskeySigning, type MacPasskeySigning } from "./lib/mac-passkey-signing.ts";
import { fromYaml } from "@threadlines/shared/schemaYaml";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { makeCommandWithShell } from "@threadlines/shared/childProcess";

const BuildPlatform = Schema.Literals(["mac", "linux", "win"]);
const BuildArch = Schema.Literals(["arm64", "x64", "universal"]);
const WorkspaceConfig = Schema.Struct({
  catalog: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  overrides: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  patchedDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
);
const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeWorkspaceConfig = Schema.decodeEffect(fromYaml(WorkspaceConfig));

const readWorkspaceConfig = Effect.fn("readWorkspaceConfig")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* RepoRoot;
  const workspaceYaml = yield* fs.readFileString(path.join(repoRoot, "pnpm-workspace.yaml"));
  return yield* decodeWorkspaceConfig(workspaceYaml);
});

interface DesktopBuildIconAssets {
  readonly macIconPng: string;
  readonly macDarkIconPng: string;
  readonly macLightIconPng: string;
  readonly linuxIconPng: string;
  readonly windowsIconIco: string;
}

interface PlatformConfig {
  readonly cliFlag: "--mac" | "--linux" | "--win";
  readonly defaultTarget: string;
  readonly archChoices: ReadonlyArray<typeof BuildArch.Type>;
}

const PLATFORM_CONFIG: Record<typeof BuildPlatform.Type, PlatformConfig> = {
  mac: {
    cliFlag: "--mac",
    defaultTarget: "dmg",
    archChoices: ["arm64", "x64", "universal"],
  },
  linux: {
    cliFlag: "--linux",
    defaultTarget: "AppImage",
    archChoices: ["x64", "arm64"],
  },
  win: {
    cliFlag: "--win",
    defaultTarget: "nsis",
    archChoices: ["x64", "arm64"],
  },
};

interface BuildCliInput {
  readonly platform: Option.Option<typeof BuildPlatform.Type>;
  readonly target: Option.Option<string>;
  readonly arch: Option.Option<typeof BuildArch.Type>;
  readonly buildVersion: Option.Option<string>;
  readonly outputDir: Option.Option<string>;
  readonly skipBuild: Option.Option<boolean>;
  readonly keepStage: Option.Option<boolean>;
  readonly signed: Option.Option<boolean>;
  readonly verbose: Option.Option<boolean>;
  readonly mockUpdates: Option.Option<boolean>;
  readonly mockUpdateServerPort: Option.Option<number>;
}

function detectHostBuildPlatform(hostPlatform: string): typeof BuildPlatform.Type | undefined {
  if (hostPlatform === "darwin") return "mac";
  if (hostPlatform === "linux") return "linux";
  if (hostPlatform === "win32") return "win";
  return undefined;
}

function getDefaultArch(platform: typeof BuildPlatform.Type): typeof BuildArch.Type {
  const config = PLATFORM_CONFIG[platform];
  if (!config) {
    return "x64";
  }

  return getDefaultBuildArch(platform, process.arch, process.env, config);
}

class BuildScriptError extends Data.TaggedError("BuildScriptError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

const collectStreamAsString = <E>(
  stream: Stream.Stream<Uint8Array, E>,
  replay?: (chunk: string) => void,
): Effect.Effect<string, E> =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => {
        replay?.(chunk);
        return acc + chunk;
      },
    ),
  );

function resolveWorkspaceVpBinary(repoRoot: string, path: Path.Path): string {
  return path.join(
    repoRoot,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "vp.cmd" : "vp",
  );
}

const spawnAndCollectOutput = Effect.fn("spawnAndCollectOutput")(function* (
  command: ChildProcess.Command,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(command);

  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectStreamAsString(child.stdout, (chunk) => {
        process.stdout.write(chunk);
      }),
      collectStreamAsString(child.stderr, (chunk) => {
        process.stderr.write(chunk);
      }),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  );

  return { stdout, stderr, exitCode } as const;
});

const resolveGitCommitHash = Effect.fn("resolveGitCommitHash")(function* (repoRoot: string) {
  const result = yield* spawnAndCollectOutput(
    ChildProcess.make("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: repoRoot,
    }),
  ).pipe(
    Effect.catch(() =>
      Effect.succeed({
        stdout: "",
        stderr: "",
        exitCode: 1,
      }),
    ),
  );

  if (result.exitCode !== 0) {
    return "unknown";
  }
  const hash = result.stdout.trim();
  if (!/^[0-9a-f]{7,40}$/i.test(hash)) {
    return "unknown";
  }
  return hash.toLowerCase();
});

const resolvePythonForNodeGyp = Effect.fn("resolvePythonForNodeGyp")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configured = process.env.npm_config_python ?? process.env.PYTHON;
  if (configured && (yield* fs.exists(configured))) {
    return configured;
  }

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      for (const version of ["Python313", "Python312", "Python311", "Python310"]) {
        const candidate = path.join(localAppData, "Programs", "Python", version, "python.exe");
        if (yield* fs.exists(candidate)) {
          return candidate;
        }
      }
    }
  }

  for (const command of ["python", "python3"]) {
    const probe = yield* spawnAndCollectOutput(
      ChildProcess.make(command, ["-c", "import sys;print(sys.executable)"]),
    ).pipe(
      Effect.catch(() =>
        Effect.succeed({
          stdout: "",
          stderr: "",
          exitCode: 1,
        }),
      ),
    );

    if (probe.exitCode !== 0) {
      continue;
    }

    const executable = probe.stdout.trim();
    if (executable && (yield* fs.exists(executable))) {
      return executable;
    }
  }

  return undefined;
});

interface ResolvedBuildOptions {
  readonly platform: typeof BuildPlatform.Type;
  readonly target: string;
  readonly arch: typeof BuildArch.Type;
  readonly version: string | undefined;
  readonly outputDir: string;
  readonly skipBuild: boolean;
  readonly keepStage: boolean;
  readonly signed: boolean;
  readonly verbose: boolean;
  readonly mockUpdates: boolean;
  readonly mockUpdateServerPort: number | undefined;
  /** A Developer ID provisioning profile that turns on the browser panel's passkeys. */
  readonly macProvisioningProfile: string | undefined;
}

interface StagePackageJson {
  readonly name: string;
  readonly version: string;
  readonly buildVersion: string;
  readonly threadlinesCommitHash: string;
  readonly private: true;
  readonly description: string;
  readonly author: string;
  readonly main: string;
  readonly packageManager: string;
  readonly build: Record<string, unknown>;
  readonly dependencies: Record<string, unknown>;
  readonly devDependencies: {
    readonly electron: string;
  };
  readonly overrides: Record<string, unknown>;
  readonly [DESKTOP_PASSKEY_KEYCHAIN_GROUP_FIELD]?: string;
}

interface StagePackageJsonInput {
  readonly appVersion: string;
  readonly commitHash: string;
  readonly build: Record<string, unknown>;
  readonly dependencies: Record<string, unknown>;
  readonly electronVersion: string;
  readonly overrides: Record<string, unknown>;
  /** The keychain group the app may keep passkeys in, when signed for it. */
  readonly passkeyKeychainGroup?: string;
}

interface EnvAlias<A> {
  readonly threadlines: Option.Option<A>;
  readonly badcode: Option.Option<A>;
  readonly legacyT3Code: Option.Option<A>;
}

const desktopEnvAlias = <A>(
  threadlinesConfig: Config.Config<A>,
  badcodeConfig: Config.Config<A>,
  legacyT3CodeConfig: Config.Config<A>,
): Config.Config<EnvAlias<A>> =>
  Config.all({
    threadlines: threadlinesConfig.pipe(Config.option),
    badcode: badcodeConfig.pipe(Config.option),
    legacyT3Code: legacyT3CodeConfig.pipe(Config.option),
  });

const resolveEnvAlias = <A>(alias: EnvAlias<A>): Option.Option<A> =>
  alias.threadlines.pipe(
    Option.orElse(() => alias.badcode),
    Option.orElse(() => alias.legacyT3Code),
  );

const resolveEnvAliasWithDefault = <A>(alias: EnvAlias<A>, defaultValue: A): A =>
  Option.getOrElse(resolveEnvAlias(alias), () => defaultValue);

const AzureTrustedSigningOptionsConfig = Config.all({
  publisherName: Config.String("AZURE_TRUSTED_SIGNING_PUBLISHER_NAME"),
  endpoint: Config.String("AZURE_TRUSTED_SIGNING_ENDPOINT"),
  certificateProfileName: Config.String("AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME"),
  codeSigningAccountName: Config.String("AZURE_TRUSTED_SIGNING_ACCOUNT_NAME"),
  fileDigest: Config.String("AZURE_TRUSTED_SIGNING_FILE_DIGEST").pipe(Config.withDefault("SHA256")),
  timestampDigest: Config.String("AZURE_TRUSTED_SIGNING_TIMESTAMP_DIGEST").pipe(
    Config.withDefault("SHA256"),
  ),
  timestampRfc3161: Config.String("AZURE_TRUSTED_SIGNING_TIMESTAMP_RFC3161").pipe(
    Config.withDefault("http://timestamp.acs.microsoft.com"),
  ),
});

const BuildEnvConfig = Config.all({
  platform: desktopEnvAlias(
    Config.schema(BuildPlatform, "THREADLINES_DESKTOP_PLATFORM"),
    Config.schema(BuildPlatform, "BADCODE_DESKTOP_PLATFORM"),
    Config.schema(BuildPlatform, "T3CODE_DESKTOP_PLATFORM"),
  ),
  target: desktopEnvAlias(
    Config.String("THREADLINES_DESKTOP_TARGET"),
    Config.String("BADCODE_DESKTOP_TARGET"),
    Config.String("T3CODE_DESKTOP_TARGET"),
  ),
  arch: desktopEnvAlias(
    Config.schema(BuildArch, "THREADLINES_DESKTOP_ARCH"),
    Config.schema(BuildArch, "BADCODE_DESKTOP_ARCH"),
    Config.schema(BuildArch, "T3CODE_DESKTOP_ARCH"),
  ),
  version: desktopEnvAlias(
    Config.String("THREADLINES_DESKTOP_VERSION"),
    Config.String("BADCODE_DESKTOP_VERSION"),
    Config.String("T3CODE_DESKTOP_VERSION"),
  ),
  outputDir: desktopEnvAlias(
    Config.String("THREADLINES_DESKTOP_OUTPUT_DIR"),
    Config.String("BADCODE_DESKTOP_OUTPUT_DIR"),
    Config.String("T3CODE_DESKTOP_OUTPUT_DIR"),
  ),
  skipBuild: desktopEnvAlias(
    Config.Boolean("THREADLINES_DESKTOP_SKIP_BUILD"),
    Config.Boolean("BADCODE_DESKTOP_SKIP_BUILD"),
    Config.Boolean("T3CODE_DESKTOP_SKIP_BUILD"),
  ),
  keepStage: desktopEnvAlias(
    Config.Boolean("THREADLINES_DESKTOP_KEEP_STAGE"),
    Config.Boolean("BADCODE_DESKTOP_KEEP_STAGE"),
    Config.Boolean("T3CODE_DESKTOP_KEEP_STAGE"),
  ),
  signed: desktopEnvAlias(
    Config.Boolean("THREADLINES_DESKTOP_SIGNED"),
    Config.Boolean("BADCODE_DESKTOP_SIGNED"),
    Config.Boolean("T3CODE_DESKTOP_SIGNED"),
  ),
  verbose: desktopEnvAlias(
    Config.Boolean("THREADLINES_DESKTOP_VERBOSE"),
    Config.Boolean("BADCODE_DESKTOP_VERBOSE"),
    Config.Boolean("T3CODE_DESKTOP_VERBOSE"),
  ),
  mockUpdates: desktopEnvAlias(
    Config.Boolean("THREADLINES_DESKTOP_MOCK_UPDATES"),
    Config.Boolean("BADCODE_DESKTOP_MOCK_UPDATES"),
    Config.Boolean("T3CODE_DESKTOP_MOCK_UPDATES"),
  ),
  mockUpdateServerPort: desktopEnvAlias(
    Config.String("THREADLINES_DESKTOP_MOCK_UPDATE_SERVER_PORT"),
    Config.String("BADCODE_DESKTOP_MOCK_UPDATE_SERVER_PORT"),
    Config.String("T3CODE_DESKTOP_MOCK_UPDATE_SERVER_PORT"),
  ),
  macProvisioningProfile: Config.String("THREADLINES_DESKTOP_MAC_PROVISIONING_PROFILE").pipe(
    Config.option,
  ),
});

const MockUpdateServerPortSchema = Schema.NumberFromString.check(
  Schema.isInt(),
  Schema.isBetween({ minimum: 1, maximum: 65535 }),
);
const decodeMockUpdateServerPort = Schema.decodeUnknownEffect(MockUpdateServerPortSchema);

const resolveBooleanFlag = (flag: Option.Option<boolean>, envValue: boolean) =>
  Option.getOrElse(flag, () => envValue);
const mergeOptions = <A>(a: Option.Option<A>, b: Option.Option<A>, defaultValue: A) =>
  Option.getOrElse(a, () => Option.getOrElse(b, () => defaultValue));

export const resolveMockUpdateServerPort = Effect.fn("resolveMockUpdateServerPort")(function* (
  mockUpdateServerPort: string | undefined,
) {
  const port = mockUpdateServerPort?.trim();
  if (!port) {
    return undefined;
  }

  return yield* decodeMockUpdateServerPort(port);
});

export const resolveBuildOptions = Effect.fn("resolveBuildOptions")(function* (
  input: BuildCliInput,
) {
  const path = yield* Path.Path;
  const repoRoot = yield* RepoRoot;
  const env = yield* BuildEnvConfig;

  const platform = mergeOptions(
    input.platform,
    resolveEnvAlias(env.platform),
    detectHostBuildPlatform(process.platform),
  );

  if (!platform) {
    return yield* new BuildScriptError({
      message: `Unsupported host platform '${process.platform}'.`,
    });
  }

  const target = mergeOptions(
    input.target,
    resolveEnvAlias(env.target),
    PLATFORM_CONFIG[platform].defaultTarget,
  );
  const arch = mergeOptions(input.arch, resolveEnvAlias(env.arch), getDefaultArch(platform));
  const version = mergeOptions(input.buildVersion, resolveEnvAlias(env.version), undefined);
  const releaseDir = resolveBooleanFlag(
    input.mockUpdates,
    resolveEnvAliasWithDefault(env.mockUpdates, false),
  )
    ? "release-mock"
    : "release";
  const outputDir = path.resolve(
    repoRoot,
    mergeOptions(input.outputDir, resolveEnvAlias(env.outputDir), releaseDir),
  );

  const skipBuild = resolveBooleanFlag(
    input.skipBuild,
    resolveEnvAliasWithDefault(env.skipBuild, false),
  );
  const keepStage = resolveBooleanFlag(
    input.keepStage,
    resolveEnvAliasWithDefault(env.keepStage, false),
  );
  const signed = resolveBooleanFlag(input.signed, resolveEnvAliasWithDefault(env.signed, false));
  const verbose = resolveBooleanFlag(input.verbose, resolveEnvAliasWithDefault(env.verbose, false));

  const mockUpdates = resolveBooleanFlag(
    input.mockUpdates,
    resolveEnvAliasWithDefault(env.mockUpdates, false),
  );
  const mockUpdateServerPort =
    Option.getOrUndefined(input.mockUpdateServerPort) ??
    (yield* resolveMockUpdateServerPort(
      Option.getOrUndefined(resolveEnvAlias(env.mockUpdateServerPort)),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new BuildScriptError({
            message: "Invalid mock update server port.",
            cause,
          }),
      ),
    ));

  const macProvisioningProfile = Option.getOrUndefined(env.macProvisioningProfile)?.trim();

  return {
    platform,
    target,
    arch,
    version,
    outputDir,
    skipBuild,
    keepStage,
    signed,
    verbose,
    mockUpdates,
    mockUpdateServerPort,
    macProvisioningProfile:
      macProvisioningProfile === undefined || macProvisioningProfile === ""
        ? undefined
        : path.resolve(repoRoot, macProvisioningProfile),
  } satisfies ResolvedBuildOptions;
});

const commandOutputOptions = (_verbose: boolean) =>
  ({
    stdout: "pipe",
    stderr: "pipe",
  }) as const;

const MAX_COMMAND_OUTPUT_CHARS = 20_000;

function formatCommand(command: ChildProcess.Command): string {
  if (command._tag === "StandardCommand") {
    return [command.command, ...command.args].join(" ");
  }

  return "<piped command>";
}

function formatCommandOutput(label: string, output: string): string | undefined {
  const trimmed = output.trim();
  if (!trimmed) {
    return undefined;
  }

  const omittedChars = trimmed.length - MAX_COMMAND_OUTPUT_CHARS;
  const visibleOutput =
    omittedChars > 0
      ? `[truncated ${omittedChars} chars]\n${trimmed.slice(-MAX_COMMAND_OUTPUT_CHARS)}`
      : trimmed;

  return `${label}:\n${visibleOutput}`;
}

const runCommand = Effect.fn("runCommand")(function* (command: ChildProcess.Command) {
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* commandSpawner.spawn(command);
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectStreamAsString(child.stdout),
      collectStreamAsString(child.stderr),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  );

  if (exitCode !== 0) {
    const capturedOutput = [
      formatCommandOutput("stdout", stdout),
      formatCommandOutput("stderr", stderr),
    ]
      .filter((section) => section !== undefined)
      .join("\n\n");
    const suffix = capturedOutput ? `\n\n${capturedOutput}` : "";

    return yield* new BuildScriptError({
      message: `Command exited with non-zero exit code (${exitCode}): ${formatCommand(command)}${suffix}`,
    });
  }
});

/**
 * What Apple codesign or Windows SignTool prints when the RFC 3161 timestamp
 * server (timestamp.apple.com or timestamp.acs.microsoft.com) drops a request.
 * The same signature normally succeeds on retry.
 */
const CODE_SIGNING_TIMESTAMP_FAILURE_PATTERNS = [
  "a timestamp was expected but was not found",
  "the timestamp service is not available",
  "the specified timestamp server either could not be reached or returned an invalid response",
  "failed to connect to the timestamp server",
] as const;

function isCodeSigningTimestampFailure(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error))
    .toLowerCase()
    .replace(/\s+/gu, " ");
  return CODE_SIGNING_TIMESTAMP_FAILURE_PATTERNS.some((pattern) => message.includes(pattern));
}

function isTransientPackagingFailure(error: unknown): boolean {
  return isTransientNetworkFailure(error) || isCodeSigningTimestampFailure(error);
}

/**
 * Runs electron-builder or a code-signing step again, up to twice, when it
 * fails on a network blip or a transient timestamp-server error. Each
 * electron-builder run re-extracts Electron and signs from scratch, so a retry
 * never sees a half-signed app.
 */
export function retryTransientElectronPackaging<A, E, R>(
  packaging: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return packaging.pipe(
    Effect.tapError((error) =>
      isTransientPackagingFailure(error)
        ? Effect.logWarning(
            "[desktop-artifact] Electron packaging hit a transient network or code-signing timestamp failure; bounded retry policy active.",
          )
        : Effect.void,
    ),
    Effect.retry({
      times: 2,
      while: isTransientPackagingFailure,
    }),
  );
}

/**
 * The oldest macOS the packaged Electron runs on (its Info.plist's
 * LSMinimumSystemVersion; Electron 44 raised it to 13), and the Darwin release
 * that version of macOS reports. electron-updater compares a manifest's
 * `minimumSystemVersion` against `os.release()`, which on a Mac is the Darwin
 * version, so the manifest carries that one (withMacMinimumSystemVersion;
 * electron-builder has no option for it): a Mac on an older macOS is then not
 * offered a build that won't open. The build fails if Electron's own minimum
 * stops matching (checkMacMinimumSystemVersion).
 */
const MAC_MINIMUM_SYSTEM_VERSION = { macOS: "13.0", darwin: "22.0.0" } as const;

/** NSIS script in apps/desktop/resources that the Windows installer includes. */
export const WINDOWS_INSTALLER_INCLUDE_FILE_NAME = "installer.nsh";

/** Why the packaged app's minimum macOS differs from ours, or null when it matches. */
export function checkMacMinimumSystemVersion(infoPlist: string): string | null {
  const found = /<key>LSMinimumSystemVersion<\/key>\s*<string>([^<]*)<\/string>/.exec(
    infoPlist,
  )?.[1];
  return found === MAC_MINIMUM_SYSTEM_VERSION.macOS
    ? null
    : `The packaged app needs macOS ${found ?? "(unknown)"}, but update manifests say ${MAC_MINIMUM_SYSTEM_VERSION.macOS}. Update MAC_MINIMUM_SYSTEM_VERSION (both versions) in scripts/build-desktop-artifact.ts.`;
}

/** A macOS update manifest that names the oldest macOS (as Darwin) the build runs on. */
export function withMacMinimumSystemVersion(manifest: string, sourcePath: string): string {
  const parsed = parseUpdateManifest(manifest, sourcePath, "macOS");
  return serializeUpdateManifest(
    {
      ...parsed,
      extras: { ...parsed.extras, minimumSystemVersion: MAC_MINIMUM_SYSTEM_VERSION.darwin },
    },
    { platformLabel: "macOS" },
  );
}

const MAC_ICON_CANVAS_SIZE = 1024;
const MAC_ICON_VISIBLE_SIZE = 824;

function generatePaddedMacIconSource(
  sourcePng: string,
  targetPng: string,
  tmpRoot: string,
  path: Path.Path,
  verbose: boolean,
) {
  return Effect.gen(function* () {
    const scaledIconPath = path.join(tmpRoot, "icon-content.png");

    yield* runCommand(
      ChildProcess.make({
        ...commandOutputOptions(verbose),
      })`sips -z ${MAC_ICON_VISIBLE_SIZE} ${MAC_ICON_VISIBLE_SIZE} ${sourcePng} --out ${scaledIconPath}`,
    );

    yield* runCommand(
      ChildProcess.make({
        ...commandOutputOptions(verbose),
      })`sips -p ${MAC_ICON_CANVAS_SIZE} ${MAC_ICON_CANVAS_SIZE} ${scaledIconPath} --out ${targetPng}`,
    );
  });
}

function generateMacIconSet(
  sourcePng: string,
  targetIcns: string,
  tmpRoot: string,
  path: Path.Path,
  verbose: boolean,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const iconsetDir = path.join(tmpRoot, "icon.iconset");
    yield* fs.makeDirectory(iconsetDir, { recursive: true });

    const iconSizes = [16, 32, 128, 256, 512] as const;
    for (const size of iconSizes) {
      yield* runCommand(
        ChildProcess.make({
          ...commandOutputOptions(verbose),
        })`sips -z ${size} ${size} ${sourcePng} --out ${path.join(iconsetDir, `icon_${size}x${size}.png`)}`,
      );

      const retinaSize = size * 2;
      yield* runCommand(
        ChildProcess.make({
          ...commandOutputOptions(verbose),
        })`sips -z ${retinaSize} ${retinaSize} ${sourcePng} --out ${path.join(iconsetDir, `icon_${size}x${size}@2x.png`)}`,
      );
    }

    yield* runCommand(
      ChildProcess.make({
        ...commandOutputOptions(verbose),
      })`iconutil -c icns ${iconsetDir} -o ${targetIcns}`,
    );
  });
}

function stageMacIcons(
  stageResourcesDir: string,
  sourcePng: string,
  darkSourcePng: string,
  lightSourcePng: string,
  verbose: boolean,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (!(yield* fs.exists(sourcePng))) {
      return yield* new BuildScriptError({
        message: `Desktop macOS icon source is missing at ${sourcePng}`,
      });
    }
    if (!(yield* fs.exists(darkSourcePng))) {
      return yield* new BuildScriptError({
        message: `Desktop macOS dark icon source is missing at ${darkSourcePng}`,
      });
    }
    if (!(yield* fs.exists(lightSourcePng))) {
      return yield* new BuildScriptError({
        message: `Desktop macOS light icon source is missing at ${lightSourcePng}`,
      });
    }

    const tmpRoot = yield* fs.makeTempDirectoryScoped({
      prefix: "threadlines-icon-build-",
    });

    const iconPngPath = path.join(stageResourcesDir, "icon.png");
    const iconIcnsPath = path.join(stageResourcesDir, "icon.icns");
    const paddedSourcePng = path.join(tmpRoot, "icon-padded.png");

    yield* generatePaddedMacIconSource(sourcePng, paddedSourcePng, tmpRoot, path, verbose);
    yield* runCommand(
      ChildProcess.make({
        ...commandOutputOptions(verbose),
      })`sips -z 512 512 ${paddedSourcePng} --out ${iconPngPath}`,
    );
    yield* generateMacIconSet(paddedSourcePng, iconIcnsPath, tmpRoot, path, verbose);

    // The adaptive Assets.car lets macOS 26+ follow the system icon appearance
    // (light/dark). It requires actool from Xcode 26+, so treat it as optional.
    const adaptiveIconMessages: string[] = [];
    const adaptiveIcon = yield* Effect.sync(() =>
      buildMacAdaptiveIconSync({
        lightSourcePng,
        darkSourcePng,
        outputDir: stageResourcesDir,
        log: (message) => {
          adaptiveIconMessages.push(message);
        },
      }),
    );
    for (const message of adaptiveIconMessages) {
      yield* Effect.log(`[desktop-artifact] ${message}`);
    }
    yield* Effect.log(
      adaptiveIcon
        ? "[desktop-artifact] Staged adaptive macOS icon (Assets.car)."
        : "[desktop-artifact] Building without adaptive macOS icon; the packaged icon will not follow the system icon appearance.",
    );
  });
}

function stageLinuxIcons(stageResourcesDir: string, sourcePng: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (!(yield* fs.exists(sourcePng))) {
      return yield* new BuildScriptError({
        message: `Desktop Linux icon source is missing at ${sourcePng}`,
      });
    }

    const iconPath = path.join(stageResourcesDir, "icon.png");
    yield* fs.copyFile(sourcePng, iconPath);
  });
}

function stageWindowsIcons(stageResourcesDir: string, sourceIco: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (!(yield* fs.exists(sourceIco))) {
      return yield* new BuildScriptError({
        message: `Desktop Windows icon source is missing at ${sourceIco}`,
      });
    }

    const iconPath = path.join(stageResourcesDir, "icon.ico");
    yield* fs.copyFile(sourceIco, iconPath);
  });
}

function validateBundledClientAssets(clientDir: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const indexPath = path.join(clientDir, "index.html");
    const indexHtml = yield* fs.readFileString(indexPath);
    const refs = [...indexHtml.matchAll(/\b(?:src|href)=["']([^"']+)["']/g)]
      .map((match) => match[1])
      .filter((value): value is string => value !== undefined);
    const missing: string[] = [];

    for (const ref of refs) {
      const normalizedRef = ref.split("#")[0]?.split("?")[0] ?? "";
      if (!normalizedRef) continue;
      if (normalizedRef.startsWith("http://") || normalizedRef.startsWith("https://")) continue;
      if (normalizedRef.startsWith("data:") || normalizedRef.startsWith("mailto:")) continue;

      const ext = path.extname(normalizedRef);
      if (!ext) continue;

      const relativePath = normalizedRef.replace(/^\/+/, "");
      const assetPath = path.join(clientDir, relativePath);
      if (!(yield* fs.exists(assetPath))) {
        missing.push(normalizedRef);
      }
    }

    if (missing.length > 0) {
      const preview = missing.slice(0, 6).join(", ");
      const suffix = missing.length > 6 ? ` (+${missing.length - 6} more)` : "";
      return yield* new BuildScriptError({
        message: `Bundled client references missing files in ${indexPath}: ${preview}${suffix}. Rebuild web/server artifacts.`,
      });
    }
  });
}

export function resolveDesktopRuntimeDependencies(
  dependencies: Record<string, string> | undefined,
  catalog: Record<string, string>,
): Record<string, string> {
  if (!dependencies || Object.keys(dependencies).length === 0) {
    return {};
  }

  const runtimeDependencies = Object.fromEntries(
    Object.entries(dependencies).filter(
      ([dependencyName, dependencySpec]) =>
        dependencyName !== "electron" && !dependencySpec.startsWith("workspace:"),
    ),
  );

  return resolveCatalogDependencies(runtimeDependencies, catalog, "apps/desktop");
}

export function resolveGitHubPublishConfig(
  updateChannel: "latest" | "nightly",
  env: NodeJS.ProcessEnv = process.env,
):
  | {
      readonly provider: "github";
      readonly owner: string;
      readonly repo: string;
      readonly releaseType: "release" | "prerelease";
      readonly channel?: "nightly";
    }
  | undefined {
  const rawRepo =
    env.THREADLINES_DESKTOP_UPDATE_REPOSITORY?.trim() || env.GITHUB_REPOSITORY?.trim() || "";
  if (!rawRepo) return undefined;

  const [owner, repo, ...rest] = rawRepo.split("/");
  if (!owner || !repo || rest.length > 0) return undefined;

  return {
    provider: "github",
    owner,
    repo,
    releaseType: updateChannel === "nightly" ? "prerelease" : "release",
    ...(updateChannel === "nightly" ? { channel: "nightly" as const } : {}),
  };
}

export function resolveDesktopUpdateChannel(version: string): "latest" | "nightly" {
  return /-nightly\.\d{8}\.\d+$/.test(version) ? "nightly" : "latest";
}

export function resolveDesktopBuildIconAssets(_version: string): DesktopBuildIconAssets {
  return {
    macIconPng: BRAND_ASSET_PATHS.productionMacIconPng,
    macDarkIconPng: BRAND_ASSET_PATHS.productionMacDarkIconPng,
    macLightIconPng: BRAND_ASSET_PATHS.productionMacLightIconPng,
    linuxIconPng: BRAND_ASSET_PATHS.productionLinuxIconPng,
    windowsIconIco: BRAND_ASSET_PATHS.productionWindowsIconIco,
  };
}

export const WINDOWS_HELPER = "bin/threadlines-computer-use.exe";
export const WINDOWS_BINARIES = [WINDOWS_HELPER, "bin/threadlines-win32-focus.node"];
export function windowsHelperSignatureScript(sign: boolean) {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$file = $env:THREADLINES_HELPER_FILE",
    ...(sign
      ? [
          "Import-Module TrustedSigning -RequiredVersion 0.5.8",
          "$options = $env:THREADLINES_SIGNING_OPTIONS | ConvertFrom-Json -AsHashtable",
          "Invoke-TrustedSigning @options -Files $file",
        ]
      : []),
    "if ((Get-AuthenticodeSignature -LiteralPath $file).Status -ne 'Valid') { throw 'Invalid Windows inspection helper signature' }",
  ].join("; ");
}
const checkWindowsHelper = Effect.fn("checkWindowsHelper")(function* (
  file: string,
  signed: boolean,
  sign: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(file)))
    return yield* new BuildScriptError({ message: "Missing Windows inspection helper at " + file });
  if (!signed) return;
  const { publisherName: _, ...options } = yield* AzureTrustedSigningOptionsConfig;
  const command = runCommand(
    ChildProcess.make(
      "pwsh",
      ["-NoProfile", "-NonInteractive", "-Command", windowsHelperSignatureScript(sign)],
      {
        env: {
          ...process.env,
          THREADLINES_HELPER_FILE: file,
          THREADLINES_SIGNING_OPTIONS: JSON.stringify(options),
        },
      },
    ),
  );
  yield* sign ? retryTransientElectronPackaging(command) : command;
});
export const MAC_COMPUTER_USE_HELPER_BINARY_NAME = "threadlines-computer-use";
export const MAC_COMPUTER_USE_HELPER_RESOURCE_PATH = `bin/${MAC_COMPUTER_USE_HELPER_BINARY_NAME}`;
export const MAC_STORAGE_MEASURE_HELPER_RESOURCE_PATH = "bin/threadlines-storage-measure";

interface MacHelper {
  readonly label: string;
  readonly resourcePath: string;
  readonly buildScript: string;
}

/** Every one is built, staged, shipped and checked. notarize-after-sign.cjs keeps the same list. */
export const MAC_HELPERS: ReadonlyArray<MacHelper> = [
  {
    label: "computer-use",
    resourcePath: MAC_COMPUTER_USE_HELPER_RESOURCE_PATH,
    buildScript: "apps/desktop/scripts/build-macos-computer-use.mjs",
  },
  {
    label: "folder size",
    resourcePath: MAC_STORAGE_MEASURE_HELPER_RESOURCE_PATH,
    buildScript: "apps/desktop/scripts/build-macos-storage-measure.mjs",
  },
];

/**
 * Checks `lipo -archs` output for a bundled macOS helper against
 * the desktop build target arch. Returns null when valid, or an error message.
 */
export function checkMacHelperArchitectures(
  lipoArchsOutput: string,
  targetArch: typeof BuildArch.Type,
  label = "computer-use",
): string | null {
  const present = new Set(
    lipoArchsOutput
      .trim()
      .split(/\s+/u)
      .filter((entry) => entry.length > 0),
  );
  const required =
    targetArch === "universal"
      ? ["arm64", "x86_64"]
      : targetArch === "arm64"
        ? ["arm64"]
        : ["x86_64"];
  const missing = required.filter((arch) => !present.has(arch));
  if (missing.length === 0) return null;
  const found = [...present].join(", ") || "none";
  return `Bundled macOS ${label} helper is missing required architecture(s) [${missing.join(", ")}] for target '${targetArch}' (found: ${found}).`;
}

export function resolveMockUpdateServerUrl(mockUpdateServerPort: number | undefined): string {
  return `http://localhost:${mockUpdateServerPort ?? 3000}`;
}

export function resolveDesktopProductName(_version: string): string {
  return desktopPackageJson.productName ?? "Threadlines";
}

export const createBuildConfig = Effect.fn("createBuildConfig")(function* (
  platform: typeof BuildPlatform.Type,
  target: string,
  version: string,
  signed: boolean,
  mockUpdates: boolean,
  mockUpdateServerPort: number | undefined,
  stageResourcesDir?: string,
  /** Signs the main app with passkey entitlements and embeds the profile that allows them. */
  macPasskeys?: { readonly provisioningProfile: string; readonly entitlementsFileName: string },
  targetArch?: typeof BuildArch.Type,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stageResourcePath = (fileName: string) =>
    stageResourcesDir
      ? path.join(stageResourcesDir, fileName)
      : `apps/desktop/resources/${fileName}`;
  const buildConfig: Record<string, unknown> = {
    appId: DESKTOP_RELEASE_APP_ID,
    productName: resolveDesktopProductName(version),
    // The ${os} token (mac/win/linux) keeps downloads self-describing on the
    // GitHub releases page: without it a macOS updater zip reads as
    // "Threadlines-0.3.1-x64.zip" and Windows users grab it by mistake.
    artifactName: "Threadlines-${version}-${os}-${arch}.${ext}",
    directories: {
      buildResources: "apps/desktop/resources",
    },
  };
  const updateChannel = resolveDesktopUpdateChannel(version);
  // Links that open a thread in the app, one scheme per channel so a nightly
  // link never opens the stable app. macOS reads them as the bundle's URL
  // types, Linux as the desktop file's MimeType. The Windows installer writes
  // none, so the app claims its scheme itself at startup (DesktopThreadLinks).
  buildConfig.protocols = [
    { name: "Threadlines thread link", schemes: [APP_THREAD_LINK_SCHEMES[updateChannel]] },
  ];
  const publishConfig = resolveGitHubPublishConfig(updateChannel);
  if (publishConfig) {
    buildConfig.publish = [publishConfig];
  } else if (mockUpdates) {
    buildConfig.publish = [
      {
        provider: "generic",
        url: resolveMockUpdateServerUrl(mockUpdateServerPort),
      },
    ];
  }

  if (platform === "mac") {
    // Dictation records from the microphone and computer use captures approved
    // app windows; macOS displays these descriptions in Privacy & Security prompts.
    const macExtendInfo: Record<string, string> = {
      NSMicrophoneUsageDescription: "Threadlines uses the microphone for dictation.",
      NSScreenCaptureUsageDescription:
        "Threadlines captures windows of apps you approve for agent computer use.",
    };
    const macConfig: Record<string, unknown> = {
      target: target === "dmg" ? [target, "zip"] : [target],
      icon: "icon.icns",
      category: "public.app-category.developer-tools",
      extendInfo: macExtendInfo,
    };
    const macExtraResources: Array<{ readonly from: string; readonly to: string }> = [];
    // Ship the adaptive icon when staging produced one: Assets.car must live in
    // Contents/Resources (outside the asar) and CFBundleIconName points macOS
    // at it, letting the OS follow the system icon appearance on macOS 26+.
    const stagedAssetsCarPath = stageResourcePath(MAC_ADAPTIVE_ICON_ASSETS_CAR_FILE_NAME);
    const hasStagedAssetsCar = yield* fs
      .exists(stagedAssetsCarPath)
      .pipe(Effect.orElseSucceed(() => false));
    if (hasStagedAssetsCar) {
      macExtraResources.push({
        from: stagedAssetsCarPath,
        to: MAC_ADAPTIVE_ICON_ASSETS_CAR_FILE_NAME,
      });
      macExtendInfo.CFBundleIconName = MAC_ADAPTIVE_ICON_NAME;
    }
    // Ship the native helpers outside app.asar, in Contents/Resources/bin, so
    // they can be spawned directly and @electron/osx-sign signs them with
    // Hardened Runtime.
    for (const helper of MAC_HELPERS) {
      const stagedPath = stageResourcePath(helper.resourcePath);
      const isStaged = yield* fs.exists(stagedPath).pipe(Effect.orElseSucceed(() => false));
      if (isStaged) macExtraResources.push({ from: stagedPath, to: helper.resourcePath });
    }
    if (macExtraResources.length > 0) {
      macConfig.extraResources = macExtraResources;
    }
    if (signed) {
      macConfig.hardenedRuntime = true;
      macConfig.gatekeeperAssess = true;
      macConfig.entitlements = stageResourcePath(
        macPasskeys?.entitlementsFileName ?? "entitlements.mac.plist",
      );
      macConfig.entitlementsInherit = stageResourcePath("entitlements.mac.inherit.plist");
      if (macPasskeys !== undefined) {
        macConfig.provisioningProfile = macPasskeys.provisioningProfile;
        // An app that claims the keychain group must be signed, or the
        // after-sign launch check never runs and the claim ships unchecked.
        macConfig.forceCodeSigning = true;
      }
      macConfig.notarize = false;
      buildConfig.afterSign = stageResourcePath("notarize-after-sign.cjs");
    } else {
      macConfig.identity = "-";
      macConfig.hardenedRuntime = false;
      macConfig.gatekeeperAssess = false;
    }
    buildConfig.mac = macConfig;
  }

  if (platform === "linux") {
    // The default launcher needs FUSE 2 (libfuse.so.2), which Ubuntu 24.04 and
    // later don't install, so opening the file did nothing there. This one
    // brings its own.
    buildConfig.toolsets = { appimage: "1.0.3" };
    buildConfig.linux = {
      target: [target],
      executableName: "threadlines",
      icon: "icon.png",
      category: "Development",
      desktop: {
        entry: {
          StartupWMClass: "threadlines",
        },
      },
    };
  }

  if (platform === "win") {
    buildConfig.npmRebuild = false;
    // Ensure node-pty's Windows helper binaries/DLLs (conpty.node,
    // conpty_console_list.node, etc.) are unpacked outside app.asar.
    buildConfig.asarUnpack = ["**/node_modules/node-pty/**"];
    buildConfig.extraResources = [
      ...(targetArch === "x64"
        ? WINDOWS_BINARIES.map((to) => ({ from: stageResourcePath(to), to }))
        : []),
      {
        from: "apps/desktop/resources/icon.ico",
        to: "icon.ico",
      },
    ];
    const winConfig: Record<string, unknown> = {
      // The zip is the portable, no-install Windows build. Pair it with the
      // default nsis installer only; an explicitly requested target stays exact.
      target: target === "nsis" ? [target, "zip"] : [target],
      icon: "icon.ico",
    };
    if (signed) {
      winConfig.azureSignOptions = yield* AzureTrustedSigningOptionsConfig;
    }
    buildConfig.win = winConfig;
    // Uninstalling takes back the link scheme the app claimed for the user,
    // when it still points at this install (see installer.nsh).
    buildConfig.nsis = { include: stageResourcePath(WINDOWS_INSTALLER_INCLUDE_FILE_NAME) };
  }

  return buildConfig;
});

/** Written into the staged resources when a build signs with passkeys. */
const MAC_PASSKEY_ENTITLEMENTS_FILE_NAME = "entitlements.mac.passkeys.plist";

export function createStagePackageJson(input: StagePackageJsonInput): StagePackageJson {
  return {
    name: "threadlines",
    version: input.appVersion,
    buildVersion: input.appVersion,
    threadlinesCommitHash: input.commitHash,
    private: true,
    description: "Run coding agents on your computer",
    author: "Threadlines",
    main: "apps/desktop/dist-electron/main.cjs",
    packageManager: rootPackageJson.packageManager,
    build: input.build,
    dependencies: input.dependencies,
    devDependencies: {
      electron: input.electronVersion,
    },
    overrides: input.overrides,
    ...(input.passkeyKeychainGroup === undefined
      ? {}
      : { [DESKTOP_PASSKEY_KEYCHAIN_GROUP_FIELD]: input.passkeyKeychainGroup }),
  };
}

export function createDesktopArtifactBuildEnv(
  appVersion: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  options?: { readonly platform?: typeof BuildPlatform.Type | undefined },
): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    APP_VERSION: appVersion,
    THREADLINES_APP_VERSION: appVersion,
    VITE_APP_VERSION: appVersion,
    ...(options?.platform === "mac" ? { THREADLINES_UNIVERSAL_MAC_HELPER: "1" } : {}),
  };
}

function resolvePatchedDependencyPackageName(patchedDependencyKey: string): string {
  const versionSeparatorIndex = patchedDependencyKey.lastIndexOf("@");
  if (versionSeparatorIndex <= 0) {
    return patchedDependencyKey;
  }
  return patchedDependencyKey.slice(0, versionSeparatorIndex);
}

export function filterPatchedDependenciesForStage(
  patchedDependencies: Record<string, string>,
  dependencyNames: Iterable<string>,
): Record<string, string> {
  const stageDependencyNames = new Set(dependencyNames);
  return Object.fromEntries(
    Object.entries(patchedDependencies).filter(([key]) =>
      stageDependencyNames.has(resolvePatchedDependencyPackageName(key)),
    ),
  );
}

const assertPlatformBuildResources = Effect.fn("assertPlatformBuildResources")(function* (
  platform: typeof BuildPlatform.Type,
  stageResourcesDir: string,
  iconAssets: DesktopBuildIconAssets,
  verbose: boolean,
) {
  if (platform === "mac") {
    yield* stageMacIcons(
      stageResourcesDir,
      iconAssets.macIconPng,
      iconAssets.macDarkIconPng,
      iconAssets.macLightIconPng,
      verbose,
    );
    return;
  }

  if (platform === "linux") {
    yield* stageLinuxIcons(stageResourcesDir, iconAssets.linuxIconPng);
    return;
  }

  if (platform === "win") {
    yield* stageWindowsIcons(stageResourcesDir, iconAssets.windowsIconIco);
  }
});

/** Which build of the server an app ships (see lib/server-bundles.ts). */
export function shipsBundledServer(platform: typeof BuildPlatform.Type): boolean {
  return platform === "win";
}

/**
 * Copies the server and its web client into the staged app. Both builds of the
 * server land in the same place, so the app starts either one the same way.
 * Only `serverDist` holds the web client.
 */
export const stageServer = Effect.fn("stageServer")(function* (input: {
  readonly serverDist: string;
  readonly bundledServerDist: string | undefined;
  readonly target: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (input.bundledServerDist === undefined) {
    yield* fs.copy(input.serverDist, input.target);
    return;
  }
  yield* fs.copy(input.bundledServerDist, input.target);
  yield* fs.copy(path.join(input.serverDist, "client"), path.join(input.target, "client"));
});

const buildDesktopArtifact = Effect.fn("buildDesktopArtifact")(function* (
  options: ResolvedBuildOptions,
) {
  const repoRoot = yield* RepoRoot;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const workspaceConfig = yield* readWorkspaceConfig();
  const workspaceCatalog = workspaceConfig.catalog ?? {};
  const workspaceOverrides = workspaceConfig.overrides ?? {};
  const workspacePatchedDependencies = workspaceConfig.patchedDependencies ?? {};
  const vpBinary = resolveWorkspaceVpBinary(repoRoot, path);

  const platformConfig = PLATFORM_CONFIG[options.platform];
  if (!platformConfig) {
    return yield* new BuildScriptError({
      message: `Unsupported platform '${options.platform}'.`,
    });
  }

  const electronVersion = desktopPackageJson.dependencies.electron;

  const serverDependencies = serverPackageJson.dependencies;
  if (!serverDependencies || Object.keys(serverDependencies).length === 0) {
    return yield* new BuildScriptError({
      message: "Could not resolve production dependencies from apps/server/package.json.",
    });
  }

  const resolvedOverrides = yield* Effect.try({
    try: () => resolveCatalogDependencies(workspaceOverrides, workspaceCatalog, "apps/desktop"),
    catch: (cause) =>
      new BuildScriptError({
        message: "Could not resolve overrides from pnpm-workspace.yaml.",
        cause,
      }),
  });

  // Packages the server never loads in this app would only bloat app.asar and
  // the installers.
  const resolvedServerDependencies = yield* Effect.try({
    try: () =>
      resolveCatalogDependencies(
        desktopServerDependencies(serverDependencies, {
          bundledServer: shipsBundledServer(options.platform),
        }),
        workspaceCatalog,
        "apps/server",
      ),
    catch: (cause) =>
      new BuildScriptError({
        message: "Could not resolve production dependencies from apps/server/package.json.",
        cause,
      }),
  });
  const resolvedDesktopRuntimeDependencies = yield* Effect.try({
    try: () => resolveDesktopRuntimeDependencies(desktopPackageJson.dependencies, workspaceCatalog),
    catch: (cause) =>
      new BuildScriptError({
        message: "Could not resolve desktop runtime dependencies from apps/desktop/package.json.",
        cause,
      }),
  });

  const appVersion = options.version ?? serverPackageJson.version;
  const iconAssets = resolveDesktopBuildIconAssets(appVersion);
  const commitHash = yield* resolveGitCommitHash(repoRoot);
  const mkdir = options.keepStage ? fs.makeTempDirectory : fs.makeTempDirectoryScoped;
  const stageRoot = yield* mkdir({
    prefix: `threadlines-desktop-${options.platform}-stage-`,
  });

  const stageAppDir = path.join(stageRoot, "app");
  const stageResourcesDir = path.join(stageAppDir, "apps/desktop/resources");
  const distDirs = {
    desktopDist: path.join(repoRoot, "apps/desktop/dist-electron"),
    desktopResources: path.join(repoRoot, "apps/desktop/resources"),
    serverDist: path.join(repoRoot, "apps/server", SERVER_DIST_DIR),
  };
  const bundledServerDist = shipsBundledServer(options.platform)
    ? path.join(repoRoot, "apps/server", BUNDLED_SERVER_DIST_DIR)
    : undefined;
  const bundledClientEntry = path.join(distDirs.serverDist, "client/index.html");

  if (!options.skipBuild) {
    yield* Effect.log("[desktop-artifact] Building desktop/server/web artifacts...");
    yield* runCommand(
      makeCommandWithShell(vpBinary, ["run", "build:desktop"], {
        cwd: repoRoot,
        env: createDesktopArtifactBuildEnv(appVersion, process.env, {
          platform: options.platform,
        }),
        ...commandOutputOptions(options.verbose),
        // Windows needs shell mode to resolve .cmd shims.
        shell: process.platform === "win32",
      }),
    );
  }

  const requiredDirs = Object.entries({
    ...distDirs,
    ...(bundledServerDist === undefined ? {} : { bundledServerDist }),
  });
  for (const [label, dir] of requiredDirs) {
    if (!(yield* fs.exists(dir))) {
      return yield* new BuildScriptError({
        message: `Missing ${label} at ${dir}. Run 'vp run build:desktop' first.`,
      });
    }
  }

  if (!(yield* fs.exists(bundledClientEntry))) {
    return yield* new BuildScriptError({
      message: `Missing bundled server client at ${bundledClientEntry}. Run 'vp run build:desktop' first.`,
    });
  }

  // The bundler copies no assets, so this one is placed by a build step that is
  // easy to drop. Without it the app ships and runs, and only browser snapshots
  // fail -- at which point the model falls back to screenshots and the loss
  // looks like the agent being vague rather than a missing file.
  const vendoredInjectedScript = path.join(
    distDirs.desktopDist,
    VENDOR_DIRECTORY_NAME,
    VENDORED_INJECTED_SCRIPT_FILENAME,
  );
  if (!(yield* fs.exists(vendoredInjectedScript))) {
    return yield* new BuildScriptError({
      message: `Missing vendored preview automation script at ${vendoredInjectedScript}. Run 'vp run build:desktop' first.`,
    });
  }

  yield* validateBundledClientAssets(path.dirname(bundledClientEntry));

  yield* fs.makeDirectory(path.join(stageAppDir, "apps/desktop"), { recursive: true });
  yield* fs.makeDirectory(path.join(stageAppDir, "apps/server"), { recursive: true });

  yield* Effect.log("[desktop-artifact] Staging release app...");
  yield* fs.copy(distDirs.desktopDist, path.join(stageAppDir, "apps/desktop/dist-electron"));
  yield* fs.copy(distDirs.desktopResources, stageResourcesDir);
  yield* stageServer({
    serverDist: distDirs.serverDist,
    bundledServerDist,
    target: path.join(stageAppDir, "apps/server/dist"),
  });

  yield* assertPlatformBuildResources(
    options.platform,
    stageResourcesDir,
    {
      macIconPng: path.join(repoRoot, iconAssets.macIconPng),
      macDarkIconPng: path.join(repoRoot, iconAssets.macDarkIconPng),
      macLightIconPng: path.join(repoRoot, iconAssets.macLightIconPng),
      linuxIconPng: path.join(repoRoot, iconAssets.linuxIconPng),
      windowsIconIco: path.join(repoRoot, iconAssets.windowsIconIco),
    },
    options.verbose,
  );

  // electron-builder is filtering out stageResourcesDir directory in the AppImage for production
  yield* fs.copy(stageResourcesDir, path.join(stageAppDir, "apps/desktop/prod-resources"));

  // Build and stage the universal macOS helpers AFTER copying
  // prod-resources so each binary ships once via extraResources (Contents/Resources/bin/)
  // and is never duplicated inside app.asar. Runs even under --skip-build because
  // release CI compiles shared JS bundles on Linux before packaging on macOS.
  if (options.platform === "mac") {
    for (const helper of MAC_HELPERS) {
      yield* stageMacHelper(helper, repoRoot, stageResourcesDir, options.arch, options.verbose);
    }
  } else if (options.platform === "win" && options.arch === "x64") {
    if (process.platform !== "win32" || process.arch !== "x64")
      return yield* new BuildScriptError({
        message: "Windows x64 packaging requires a Windows x64 build host.",
      });
    yield* runCommand(
      ChildProcess.make(
        process.execPath,
        [path.join(repoRoot, "apps/desktop/scripts/build-windows-computer-use.mjs")],
        { cwd: repoRoot, ...commandOutputOptions(options.verbose) },
      ),
    );
    for (const file of WINDOWS_BINARIES) {
      const staged = path.join(stageResourcesDir, file);
      yield* fs.makeDirectory(path.dirname(staged), { recursive: true });
      yield* fs.copyFile(
        path.join(repoRoot, "apps/desktop/dist-native", path.basename(file)),
        staged,
      );
      yield* checkWindowsHelper(staged, options.signed, true);
    }
  }

  const stageDependencies = {
    ...resolvedServerDependencies,
    ...resolvedDesktopRuntimeDependencies,
  };
  const stagePatchedDependencies = filterPatchedDependenciesForStage(workspacePatchedDependencies, [
    ...Object.keys(stageDependencies),
    "electron",
  ]);

  // Only a signed macOS build can carry the profile: an unsigned one has no
  // team for it to vouch for.
  let passkeySigning: MacPasskeySigning | undefined;
  if (options.macProvisioningProfile !== undefined) {
    if (options.platform !== "mac" || !options.signed) {
      yield* Effect.logWarning(
        "[desktop-artifact] Ignoring THREADLINES_DESKTOP_MAC_PROVISIONING_PROFILE: only signed macOS builds use it.",
      );
    } else {
      const profilePath = options.macProvisioningProfile;
      passkeySigning = yield* Effect.try({
        try: () =>
          prepareMacPasskeySigning({
            profilePath,
            appId: DESKTOP_RELEASE_APP_ID,
            baseEntitlementsPath: path.join(stageResourcesDir, "entitlements.mac.plist"),
            outputEntitlementsPath: path.join(
              stageResourcesDir,
              MAC_PASSKEY_ENTITLEMENTS_FILE_NAME,
            ),
          }),
        catch: (cause) =>
          new BuildScriptError({
            message: `The macOS provisioning profile at ${profilePath} cannot turn on passkeys: ${cause instanceof Error ? cause.message : String(cause)}`,
            cause,
          }),
      });
      yield* Effect.log(
        `[desktop-artifact] Signing with passkeys (keychain group ${passkeySigning.keychainAccessGroup}).`,
      );
    }
  }

  const stagePackageJson = createStagePackageJson({
    appVersion,
    commitHash,
    build: yield* createBuildConfig(
      options.platform,
      options.target,
      appVersion,
      options.signed,
      options.mockUpdates,
      options.mockUpdateServerPort,
      stageResourcesDir,
      passkeySigning === undefined || options.macProvisioningProfile === undefined
        ? undefined
        : {
            provisioningProfile: options.macProvisioningProfile,
            entitlementsFileName: MAC_PASSKEY_ENTITLEMENTS_FILE_NAME,
          },
      options.arch,
    ),
    ...(passkeySigning === undefined
      ? {}
      : { passkeyKeychainGroup: passkeySigning.keychainAccessGroup }),
    dependencies: stageDependencies,
    electronVersion,
    overrides: resolvedOverrides,
  });

  const stagePackageJsonString = yield* encodeJsonString(stagePackageJson);
  yield* fs.writeFileString(path.join(stageAppDir, "package.json"), `${stagePackageJsonString}\n`);
  const stageWorkspaceConfig = stringifyYamlValue({
    onlyBuiltDependencies: ["electron", "node-pty"],
    overrides: resolvedOverrides,
    patchedDependencies: stagePatchedDependencies,
  });
  yield* fs.writeFileString(path.join(stageAppDir, "pnpm-workspace.yaml"), stageWorkspaceConfig);
  const patchesDir = path.join(repoRoot, "patches");
  if (Object.keys(stagePatchedDependencies).length > 0 && (yield* fs.exists(patchesDir))) {
    yield* fs.copy(patchesDir, path.join(stageAppDir, "patches"));
  }

  yield* Effect.log("[desktop-artifact] Installing staged production dependencies...");
  yield* runCommand(
    makeCommandWithShell(vpBinary, ["install", "--prod", "--no-optional"], {
      cwd: stageAppDir,
      ...commandOutputOptions(options.verbose),
      // Windows needs shell mode to resolve .cmd shims.
      shell: process.platform === "win32",
    }),
  );

  const buildEnv: NodeJS.ProcessEnv = {
    ...process.env,
  };
  for (const [key, value] of Object.entries(buildEnv)) {
    if (value === "") {
      delete buildEnv[key];
    }
  }
  if (!options.signed) {
    buildEnv.CSC_IDENTITY_AUTO_DISCOVERY = "false";
    delete buildEnv.CSC_LINK;
    delete buildEnv.CSC_KEY_PASSWORD;
    delete buildEnv.APPLE_API_KEY;
    delete buildEnv.APPLE_API_KEY_ID;
    delete buildEnv.APPLE_API_ISSUER;
    delete buildEnv.THREADLINES_NOTARY_TIMEOUT_SECONDS;
    delete buildEnv.THREADLINES_NOTARY_POLL_SECONDS;
    delete buildEnv.THREADLINES_NOTARY_SUBMIT_ATTEMPTS;
  }

  const python = yield* resolvePythonForNodeGyp();
  if (!python) {
    return yield* new BuildScriptError({
      message:
        "Could not find a usable Python executable for node-gyp. On macOS, make sure the Xcode license has been accepted (`sudo xcodebuild -license`) and rerun the desktop artifact build.",
    });
  }
  buildEnv.PYTHON = python;
  buildEnv.npm_config_python = python;
  buildEnv.NPM_CONFIG_PYTHON = python;
  buildEnv.NODE_GYP_FORCE_PYTHON = python;

  if (process.platform === "win32") {
    buildEnv.npm_config_msvs_version = buildEnv.npm_config_msvs_version ?? "2022";
    buildEnv.GYP_MSVS_VERSION = buildEnv.GYP_MSVS_VERSION ?? "2022";
  }

  yield* Effect.log(
    `[desktop-artifact] Building ${options.platform}/${options.target} (arch=${options.arch}, version=${appVersion})...`,
  );
  const electronBuilderCommand = runCommand(
    makeCommandWithShell(
      vpBinary,
      [
        "exec",
        "--filter",
        "@threadlines/desktop",
        "--",
        "electron-builder",
        "--projectDir",
        stageAppDir,
        platformConfig.cliFlag,
        `--${options.arch}`,
        "--publish",
        "never",
      ],
      {
        cwd: repoRoot,
        env: buildEnv,
        ...commandOutputOptions(options.verbose),
        // Windows needs shell mode to resolve .cmd shims.
        shell: process.platform === "win32",
      },
    ),
  );
  yield* retryTransientElectronPackaging(electronBuilderCommand);

  const stageDistDir = path.join(stageAppDir, "dist");
  if (!(yield* fs.exists(stageDistDir))) {
    return yield* new BuildScriptError({
      message: `Build completed but dist directory was not found at ${stageDistDir}`,
    });
  }

  const stageEntries = yield* fs.readDirectory(stageDistDir);
  if (options.platform === "win" && options.arch === "x64") {
    for (const file of WINDOWS_BINARIES)
      yield* checkWindowsHelper(
        path.join(stageDistDir, "win-unpacked", "resources", file),
        options.signed,
        false,
      );
  }

  if (options.platform === "mac") {
    yield* applyMacMinimumSystemVersion(stageDistDir, stageEntries);
    for (const helper of MAC_HELPERS) {
      yield* verifyPackagedMacHelper(helper, stageDistDir, stageEntries, options.arch);
    }
  }
  if (options.platform === "linux") {
    yield* checkLinuxLibraryFloor(stageDistDir, stageEntries);
  }
  yield* fs.makeDirectory(options.outputDir, { recursive: true });

  const copiedArtifacts: string[] = [];
  for (const entry of stageEntries) {
    const from = path.join(stageDistDir, entry);
    const stat = yield* fs.stat(from).pipe(Effect.catch(() => Effect.succeed(null)));
    if (!stat || stat.type !== "File") continue;

    const to = path.join(options.outputDir, entry);
    yield* fs.copyFile(from, to);
    copiedArtifacts.push(to);
  }

  if (copiedArtifacts.length === 0) {
    return yield* new BuildScriptError({
      message: `Build completed but no files were produced in ${stageDistDir}`,
    });
  }

  yield* Effect.log("[desktop-artifact] Done. Artifacts:").pipe(
    Effect.annotateLogs({ artifacts: copiedArtifacts }),
  );
});

/**
 * Builds one universal macOS helper (`arm64` + `x86_64`) and stages it into
 * `<stageResourcesDir>/bin`.
 */
const stageMacHelper = Effect.fn("stageMacHelper")(function* (
  helper: MacHelper,
  repoRoot: string,
  stageResourcesDir: string,
  targetArch: typeof BuildArch.Type,
  verbose: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const buildScriptPath = path.join(repoRoot, helper.buildScript);
  const builtBinaryPath = path.join(
    repoRoot,
    "apps/desktop/dist-native",
    path.basename(helper.resourcePath),
  );

  yield* Effect.log(`[desktop-artifact] Building universal macOS ${helper.label} helper...`);
  yield* runCommand(
    ChildProcess.make(process.execPath, [buildScriptPath, "--universal"], {
      cwd: repoRoot,
      ...commandOutputOptions(verbose),
    }),
  );

  if (!(yield* fs.exists(builtBinaryPath))) {
    return yield* new BuildScriptError({
      message: `Missing built macOS ${helper.label} helper at ${builtBinaryPath}.`,
    });
  }

  const archs = yield* runCommandCaptureStdout(
    ChildProcess.make("lipo", ["-archs", builtBinaryPath], {
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  const archProblem = checkMacHelperArchitectures(archs, targetArch, helper.label);
  if (archProblem !== null) {
    return yield* new BuildScriptError({ message: archProblem });
  }

  const stagedHelperPath = path.join(stageResourcesDir, helper.resourcePath);
  yield* fs.makeDirectory(path.dirname(stagedHelperPath), { recursive: true });
  yield* fs.copyFile(builtBinaryPath, stagedHelperPath);
  yield* fs.chmod(stagedHelperPath, 0o755);
  yield* Effect.log(
    `[desktop-artifact] Staged universal macOS ${helper.label} helper (${archs.trim()}) at ${helper.resourcePath}.`,
  );
});

const runCommandCaptureStdout = Effect.fn("runCommandCaptureStdout")(function* (
  command: ChildProcess.Command,
) {
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* commandSpawner.spawn(command);
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectStreamAsString(child.stdout),
      collectStreamAsString(child.stderr),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  );
  if (exitCode !== 0) {
    const output = [formatCommandOutput("stdout", stdout), formatCommandOutput("stderr", stderr)]
      .filter((section) => section !== undefined)
      .join("\n\n");
    return yield* new BuildScriptError({
      message: `Command failed with exit code ${exitCode}: ${formatCommand(command)}${output ? `\n\n${output}` : ""}`,
    });
  }
  return stdout;
});

/**
 * Verifies that every packaged macOS `.app` bundle carries the helper,
 * executable and covering the target arch.
 */
const verifyPackagedMacHelper = Effect.fn("verifyPackagedMacHelper")(function* (
  helper: MacHelper,
  stageDistDir: string,
  stageEntries: ReadonlyArray<string>,
  targetArch: typeof BuildArch.Type,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let checkedApps = 0;
  for (const entry of stageEntries.filter((name) => name.startsWith("mac"))) {
    const appNames = yield* fs
      .readDirectory(path.join(stageDistDir, entry))
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const appName of appNames.filter((name) => name.endsWith(".app"))) {
      checkedApps += 1;
      const helperPath = path.join(
        stageDistDir,
        entry,
        appName,
        "Contents",
        "Resources",
        helper.resourcePath,
      );
      if (!(yield* fs.exists(helperPath))) {
        return yield* new BuildScriptError({
          message: `Packaged macOS app ${appName} is missing ${helper.resourcePath}.`,
        });
      }
      yield* Effect.try({
        try: () => nodeFsAccessSync(helperPath, nodeFsConstants.X_OK),
        catch: (cause) =>
          new BuildScriptError({
            message: `Packaged macOS helper at ${helperPath} is not executable.`,
            cause,
          }),
      });
      const archs = yield* runCommandCaptureStdout(
        ChildProcess.make("lipo", ["-archs", helperPath], {
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      const archProblem = checkMacHelperArchitectures(archs, targetArch, helper.label);
      if (archProblem !== null) {
        return yield* new BuildScriptError({ message: archProblem });
      }
    }
  }
  if (checkedApps === 0) {
    return yield* new BuildScriptError({
      message: `Found no packaged macOS .app bundle in ${stageDistDir} to verify ${helper.resourcePath}.`,
    });
  }
});

/**
 * Names the oldest macOS in the update manifests, failing the build when the
 * packaged .app needs a different one than they would say.
 */
const applyMacMinimumSystemVersion = Effect.fn("applyMacMinimumSystemVersion")(function* (
  stageDistDir: string,
  stageEntries: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const entry of stageEntries.filter((name) => name.endsWith("-mac.yml"))) {
    const manifestPath = path.join(stageDistDir, entry);
    const manifest = yield* fs.readFileString(manifestPath);
    yield* fs.writeFileString(manifestPath, withMacMinimumSystemVersion(manifest, manifestPath));
  }
  for (const entry of stageEntries.filter((name) => name.startsWith("mac"))) {
    const appNames = yield* fs
      .readDirectory(path.join(stageDistDir, entry))
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const appName of appNames.filter((name) => name.endsWith(".app"))) {
      const infoPlist = yield* fs.readFileString(
        path.join(stageDistDir, entry, appName, "Contents", "Info.plist"),
      );
      const mismatch = checkMacMinimumSystemVersion(infoPlist);
      if (mismatch !== null) {
        return yield* new BuildScriptError({ message: mismatch });
      }
    }
  }
});

/**
 * Fails the build when a binary in the packaged Linux app needs newer system
 * libraries than the oldest systems we support have (LINUX_LIBRARY_FLOOR).
 */
const checkLinuxLibraryFloor = Effect.fn("checkLinuxLibraryFloor")(function* (
  stageDistDir: string,
  stageEntries: ReadonlyArray<string>,
) {
  const path = yield* Path.Path;
  // electron-builder leaves the app it packaged in linux-unpacked
  // (linux-arm64-unpacked for arm64) next to the AppImage.
  const unpackedDirs = stageEntries.filter(
    (name) => name.startsWith("linux") && name.endsWith("-unpacked"),
  );
  if (unpackedDirs.length === 0) {
    return yield* new BuildScriptError({
      message: `Found no unpacked Linux app in ${stageDistDir} to check for system library needs.`,
    });
  }
  for (const entry of unpackedDirs) {
    const appDir = path.join(stageDistDir, entry);
    const problem = yield* Effect.try({
      try: () => checkLinuxAppLibraryFloor(appDir),
      catch: (cause) =>
        new BuildScriptError({
          message: `Could not check the system libraries ${appDir} needs.`,
          cause,
        }),
    });
    if (problem !== null) {
      return yield* new BuildScriptError({ message: problem });
    }
  }
  yield* Effect.log("[desktop-artifact] Linux binaries load on the oldest supported systems.");
});

const buildDesktopArtifactCli = Command.make("build-desktop-artifact", {
  platform: Flag.Literals("platform", BuildPlatform.literals).pipe(
    Flag.withDescription("Build platform (env: THREADLINES_DESKTOP_PLATFORM)."),
    Flag.optional,
  ),
  target: Flag.String("target").pipe(
    Flag.withDescription(
      "Artifact target, for example dmg/AppImage/nsis (env: THREADLINES_DESKTOP_TARGET).",
    ),
    Flag.optional,
  ),
  arch: Flag.Literals("arch", BuildArch.literals).pipe(
    Flag.withDescription(
      "Build arch, for example arm64/x64/universal (env: THREADLINES_DESKTOP_ARCH).",
    ),
    Flag.optional,
  ),
  buildVersion: Flag.String("build-version").pipe(
    Flag.withDescription("Artifact version metadata (env: THREADLINES_DESKTOP_VERSION)."),
    Flag.optional,
  ),
  outputDir: Flag.String("output-dir").pipe(
    Flag.withDescription("Output directory for artifacts (env: THREADLINES_DESKTOP_OUTPUT_DIR)."),
    Flag.optional,
  ),
  skipBuild: Flag.Boolean("skip-build").pipe(
    Flag.withDescription(
      "Skip `vp run build:desktop` and use existing dist artifacts (env: THREADLINES_DESKTOP_SKIP_BUILD).",
    ),
    Flag.optional,
  ),
  keepStage: Flag.Boolean("keep-stage").pipe(
    Flag.withDescription("Keep temporary staging files (env: THREADLINES_DESKTOP_KEEP_STAGE)."),
    Flag.optional,
  ),
  signed: Flag.Boolean("signed").pipe(
    Flag.withDescription(
      "Enable signing/notarization discovery; Windows uses Azure Trusted Signing (env: THREADLINES_DESKTOP_SIGNED).",
    ),
    Flag.optional,
  ),
  verbose: Flag.Boolean("verbose").pipe(
    Flag.withDescription("Stream subprocess stdout (env: THREADLINES_DESKTOP_VERBOSE)."),
    Flag.optional,
  ),
  mockUpdates: Flag.Boolean("mock-updates").pipe(
    Flag.withDescription("Enable mock updates (env: THREADLINES_DESKTOP_MOCK_UPDATES)."),
    Flag.optional,
  ),
  mockUpdateServerPort: Flag.Int("mock-update-server-port").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
    Flag.withDescription(
      "Mock update server port (env: THREADLINES_DESKTOP_MOCK_UPDATE_SERVER_PORT).",
    ),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription("Build a desktop artifact for Threadlines."),
  Command.withHandler((input) => Effect.flatMap(resolveBuildOptions(input), buildDesktopArtifact)),
);

const cliRuntimeLayer = Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer);

if (import.meta.main) {
  Command.run(buildDesktopArtifactCli, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(cliRuntimeLayer),
    NodeRuntime.runMain,
  );
}
