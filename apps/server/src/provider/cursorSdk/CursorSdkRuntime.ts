// @effect-diagnostics nodeBuiltinImport:off - installs and verifies the managed @cursor/sdk library
/**
 * CursorSdkRuntime — manages Threadlines' on-demand copy of `@cursor/sdk`.
 *
 * `@cursor/sdk` is proprietary and ships ~33-38 MB per platform (JS bundle plus
 * a per-platform native package). Installing it on demand into
 * `<stateDir>/tools/cursor-sdk/` keeps proprietary code out of the repo, npm
 * tarball, and desktop installers while guaranteeing Node >= 22.13 via
 * Threadlines' pinned `ManagedNode`.
 *
 * Uses `ManagedRuntimeStore` for atomic activation, ref-counted leases across
 * processes, and safe pruning; shares `ManagedNode` releases through
 * `acpRegistryNodes` so node pruning keeps the release `@cursor/sdk` runs on.
 *
 * @module provider/cursorSdk/CursorSdkRuntime
 */
import { createHash } from "node:crypto";
import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import { compareSemverVersions, parseSemver } from "@threadlines/shared/semver";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import {
  type AcpRegistryInstallProgress,
  npmPinnedFlags,
} from "../acpRegistry/AcpRegistryInstaller.ts";
import { acpRegistryNodes } from "../acpRegistry/AcpRegistryNodes.ts";
import { AcpRegistryNodeRelease } from "../acpRegistry/AcpRegistryTrust.ts";
import {
  deleteInstallLockLeftovers,
  releaseInstallLock,
  tryAcquireInstallLock,
} from "../acpRegistry/InstallLock.ts";
import {
  isExactNpmVersion,
  managedNodeEnvironment,
  nodeSatisfiesRange,
  runNode,
} from "../acpRegistry/NpmPackage.ts";
import { downloadProxyEnv } from "../managedRuntime/downloadProxy.ts";
import {
  type ManagedNode,
  type ManagedNodePaths,
  type ManagedNodePlatformRelease,
  makeManagedNode,
  managedNodeReleaseFor,
} from "../managedRuntime/ManagedNode.ts";
import {
  abortable,
  MANAGED_RELEASE_ID_PATTERN,
  managedFsTry,
  type ManagedRuntimeError,
  managedRuntimeError,
  type ManagedStaging,
  type ManagedVersion,
  makeManagedRuntimeStore,
} from "../managedRuntime/ManagedRuntimeStore.ts";
import { cursorSdkToolsDir } from "./CursorSdkPaths.ts";

export const CURSOR_SDK_PACKAGE_NAME = "@cursor/sdk";
export const CURSOR_SDK_PINNED_VERSION = "1.7.0";
export const MINIMUM_CURSOR_TOOL_APPROVAL_VERSION = "1.6.0";
/** The first version whose Smart Auto follows rules in a project's `.cursor/permissions.json`. */
const MINIMUM_CURSOR_PROJECT_AUTO_RULES_VERSION = "1.7.0";

export const CURSOR_SDK_PEER_ZOD_VERSION = "4.6.7";
export const CURSOR_SDK_UPDATE_LOCK = "cursor-sdk-runtime";

const isAtLeast = (version: string | undefined, minimum: string): boolean =>
  version !== undefined &&
  parseSemver(version) !== null &&
  compareSemverVersions(version, minimum) >= 0;

export const cursorSdkSupportsToolApprovals = (version: string | undefined): boolean =>
  isAtLeast(version, MINIMUM_CURSOR_TOOL_APPROVAL_VERSION);

export const cursorSdkReadsProjectAutoRules = (version: string | undefined): boolean =>
  isAtLeast(version, MINIMUM_CURSOR_PROJECT_AUTO_RULES_VERSION);

/** Platforms for which `@cursor/sdk` publishes a native platform package. */
const CURSOR_SDK_PLATFORM_PACKAGES: Readonly<Record<string, string>> = {
  "darwin-arm64": "@cursor/sdk-darwin-arm64",
  "darwin-x64": "@cursor/sdk-darwin-x64",
  "linux-arm64": "@cursor/sdk-linux-arm64",
  "linux-x64": "@cursor/sdk-linux-x64",
  "win32-x64": "@cursor/sdk-win32-x64",
};

const PAYLOAD_DIR = "payload";
const NEEDED_DISK_BYTES = 160 * 1024 * 1024;
const NPM_INSTALL_TIMEOUT_MS = 60 * 60 * 1000;
const NPM_VIEW_TIMEOUT_MS = 2 * 60 * 1000;
const LOCK_WAIT_MS = 10_000;
const LOCK_POLL_MS = 100;

/** Platform package name for `(platform, arch)`, or undefined when unsupported. */
export function cursorSdkPlatformPackageFor(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  return CURSOR_SDK_PLATFORM_PACKAGES[`${platform}-${arch}`];
}

/** True when Threadlines can install both ManagedNode and `@cursor/sdk` on this machine. */
export function isCursorSdkPlatformSupported(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): boolean {
  return (
    cursorSdkPlatformPackageFor(platform, arch) !== undefined &&
    managedNodeReleaseFor(platform, arch) !== undefined
  );
}

const SdkReceiptMarker = Schema.Struct({
  releaseId: Schema.String.check(Schema.isPattern(MANAGED_RELEASE_ID_PATTERN)),
  version: Schema.String,
  packageName: Schema.String,
  platformPackage: Schema.String,
  zodVersion: Schema.String,
  manifestSha256: Schema.String,
  node: AcpRegistryNodeRelease,
  installedAt: Schema.String,
});
type SdkReceiptMarker = typeof SdkReceiptMarker.Type;
const SdkReceiptMarkerJson = Schema.fromJsonString(SdkReceiptMarker);
const decodeSdkReceiptMarker = Schema.decodeUnknownOption(SdkReceiptMarkerJson);
const encodeSdkReceiptMarker = Schema.encodeSync(SdkReceiptMarkerJson);

const NpmViewOutput = Schema.Struct({ engines: Schema.optional(Schema.Unknown) });
const decodeNpmViewOutput = Schema.decodeUnknownOption(Schema.fromJsonString(NpmViewOutput));

export interface CursorSdkInstalled {
  readonly version: string;
  readonly releaseId: string;
  readonly payloadDir: string;
  /** Absolute path to `<payloadDir>/node_modules/@cursor/sdk/dist/esm/index.js`. */
  readonly sdkEntryPath: string;
  readonly node: ManagedNodePaths;
  readonly nodeRelease: ManagedNodePlatformRelease;
}

export interface CursorSdkManagedRuntime {
  /** The active version string if intact on disk with its Node.js. Never fails. */
  readonly installed: Effect.Effect<string | undefined>;
  /** Installs `version` (default pinned `CURSOR_SDK_PINNED_VERSION`) and activates it. */
  readonly install: (
    version?: string,
    onProgress?: (progress: AcpRegistryInstallProgress) => void,
  ) => Effect.Effect<string, ManagedRuntimeError>;
  /** Leases the active SDK version and its ManagedNode until the caller's scope closes. */
  readonly acquire: Effect.Effect<CursorSdkInstalled, ManagedRuntimeError, Scope.Scope>;
  /** Best-effort cleanup of unleased old versions and leftovers. */
  readonly prune: Effect.Effect<void>;
  /** Removes all installed versions. Refuses while leased. */
  readonly remove: Effect.Effect<void, ManagedRuntimeError>;
}

export interface CursorSdkRuntimeOptions {
  /** `<stateDir>/tools/cursor-sdk`. */
  readonly toolsDir: string;
  /** `<stateDir>/tools/node`. */
  readonly nodeToolsDir: string;
  readonly label?: string;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  /** Test seam: Node.js release to install with. */
  readonly nodeRelease?: ManagedNodePlatformRelease | null;
  /** Test seam: ManagedNode factory for a release. */
  readonly makeNode?: (release: ManagedNodePlatformRelease) => ManagedNode;
  /** Test seam: base environment for npm invocations. */
  readonly env?: NodeJS.ProcessEnv;
  /** Test seam: override npm invocation runner. */
  readonly runNpm?: (input: {
    readonly node: ManagedNodePaths;
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly timeoutMs: number;
    readonly signal: AbortSignal;
    readonly onLine?: (line: string) => void;
  }) => Promise<{
    readonly exitCode: number | null;
    readonly stdout: string;
    readonly tail: string;
    readonly timedOut: boolean;
  }>;
  readonly lockWaitMs?: number;
}

const sdkReleaseIdFor = (input: {
  readonly sdkVersion: string;
  readonly zodVersion: string;
  readonly platformPackage: string;
  readonly nodeVersion: string;
  readonly nodeAssetKey: string;
}): string =>
  createHash("sha256")
    .update(
      JSON.stringify([
        CURSOR_SDK_PACKAGE_NAME,
        input.sdkVersion,
        input.zodVersion,
        input.platformPackage,
        input.nodeVersion,
        input.nodeAssetKey,
      ]),
    )
    .digest("hex")
    .slice(0, 16);

const manifestDigest = (packageJson: string, packageLock: string) =>
  createHash("sha256")
    .update(JSON.stringify([packageJson, packageLock]))
    .digest("hex");

async function isRegularFile(target: string): Promise<boolean> {
  try {
    return (await NodeFS.lstat(target)).isFile();
  } catch {
    return false;
  }
}

async function readFileIfExists(target: string): Promise<string | undefined> {
  if (!(await isRegularFile(target))) return undefined;
  return NodeFS.readFile(target, "utf8");
}

function sdkEntryInPayload(payloadDir: string): string {
  return NodePath.join(payloadDir, "node_modules", "@cursor", "sdk", "dist", "esm", "index.js");
}

function platformPackageDirInPayload(payloadDir: string, platformPackage: string): string {
  const parts = platformPackage.split("/");
  return NodePath.join(payloadDir, "node_modules", ...parts);
}

function zodManifestInPayload(payloadDir: string): string {
  return NodePath.join(payloadDir, "node_modules", "zod", "package.json");
}

async function platformNativeFilesIntact(
  payloadDir: string,
  platformPackage: string,
): Promise<boolean> {
  const pkgDir = platformPackageDirInPayload(payloadDir, platformPackage);
  const rawManifest = await readFileIfExists(NodePath.join(pkgDir, "package.json"));
  if (rawManifest === undefined) return false;
  let manifest: {
    readonly bin?: string | Readonly<Record<string, unknown>>;
    readonly publishConfig?: { readonly executableFiles?: ReadonlyArray<unknown> };
  };
  try {
    manifest = JSON.parse(rawManifest) as typeof manifest;
  } catch {
    return false;
  }

  const requiredRelative = new Set<string>();
  if (typeof manifest.bin === "string" && manifest.bin.trim().length > 0) {
    requiredRelative.add(manifest.bin.trim());
  } else if (manifest.bin && typeof manifest.bin === "object") {
    for (const value of Object.values(manifest.bin)) {
      if (typeof value === "string" && value.trim().length > 0) {
        requiredRelative.add(value.trim());
      }
    }
  }
  const execFiles = manifest.publishConfig?.executableFiles;
  if (Array.isArray(execFiles)) {
    for (const value of execFiles) {
      if (typeof value === "string" && value.trim().length > 0) {
        requiredRelative.add(value.trim());
      }
    }
  }

  // Every @cursor/sdk-<platform>-<arch> package declares at least its native bin targets.
  if (requiredRelative.size === 0) return false;

  const checks = await Promise.all(
    Array.from(requiredRelative, async (rel) => {
      const target = NodePath.resolve(pkgDir, rel);
      const relativeBack = NodePath.relative(pkgDir, target);
      if (relativeBack.startsWith("..") || NodePath.isAbsolute(relativeBack)) return false;
      return isRegularFile(target);
    }),
  );
  return checks.every(Boolean);
}

async function sdkPayloadIntact(versionDir: string, marker: SdkReceiptMarker): Promise<boolean> {
  const payloadDir = NodePath.join(versionDir, PAYLOAD_DIR);
  const [entryOk, platformOk, zodOk] = await Promise.all([
    isRegularFile(sdkEntryInPayload(payloadDir)),
    platformNativeFilesIntact(payloadDir, marker.platformPackage),
    isRegularFile(zodManifestInPayload(payloadDir)),
  ]);
  return entryOk && platformOk && zodOk;
}

export function makeCursorSdkRuntime(options: CursorSdkRuntimeOptions): CursorSdkManagedRuntime {
  const label = options.label ?? "Grok Build SDK";
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const root = options.toolsDir;
  const lockWaitMs = options.lockWaitMs ?? LOCK_WAIT_MS;
  const platformPackage = cursorSdkPlatformPackageFor(platform, arch);
  const configuredNodeRelease =
    options.nodeRelease === undefined ? managedNodeReleaseFor(platform, arch) : options.nodeRelease;
  const nodeFor =
    options.makeNode ??
    ((release: ManagedNodePlatformRelease) =>
      makeManagedNode({ toolsDir: options.nodeToolsDir, release }));
  const operationLock = Semaphore.makeUnsafe(1);

  const store = makeManagedRuntimeStore<SdkReceiptMarker>({
    root,
    label,
    marker: {
      decode: (raw) => Option.getOrUndefined(decodeSdkReceiptMarker(raw)),
      encode: encodeSdkReceiptMarker,
    },
    intact: sdkPayloadIntact,
  });

  const fsTry = <A>(action: string, run: () => Promise<A>) => managedFsTry(label, action, run);
  const fsStep = (action: string, run: () => Promise<unknown>) =>
    fsTry(action, run).pipe(Effect.asVoid);

  const withCrossProcessLock = <A, E>(
    mode: { readonly createFolder: boolean; readonly wait: boolean },
    body: Effect.Effect<A, E>,
  ): Effect.Effect<
    | { readonly held: true; readonly value: A }
    | { readonly held: false; readonly why: "busy" | "noFolder" },
    E | ManagedRuntimeError
  > =>
    operationLock.withPermit(
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const deadline = (yield* Clock.currentTimeMillis) + (mode.wait ? lockWaitMs : 0);
          for (;;) {
            if (mode.createFolder) {
              yield* fsStep(`create ${label}'s folder`, () =>
                NodeFS.mkdir(root, { recursive: true }),
              );
            }
            const attempt = yield* fsTry(`lock ${label}'s folder`, () =>
              tryAcquireInstallLock(root),
            );
            if (attempt.outcome === "acquired") {
              return yield* restore(body).pipe(
                Effect.map((value) => ({ held: true, value }) as const),
                Effect.ensuring(Effect.promise(() => releaseInstallLock(root, attempt.token))),
              );
            }
            if (attempt.outcome === "noFolder" && !mode.createFolder) {
              return { held: false, why: "noFolder" } as const;
            }
            if ((yield* Clock.currentTimeMillis) >= deadline) {
              return { held: false, why: "busy" } as const;
            }
            yield* restore(
              Effect.sleep(
                Duration.millis(LOCK_POLL_MS + Math.floor(Math.random() * LOCK_POLL_MS)),
              ),
            );
          }
        }),
      ),
    );

  const requireCrossProcessLock = <A>(
    body: Effect.Effect<A, ManagedRuntimeError>,
  ): Effect.Effect<A, ManagedRuntimeError> =>
    withCrossProcessLock({ createFolder: true, wait: true }, body).pipe(
      Effect.flatMap((result) =>
        result.held
          ? Effect.succeed(result.value)
          : Effect.fail(
              managedRuntimeError(
                "io",
                `${label} is being installed by another Threadlines window. Try again in a moment.`,
              ),
            ),
      ),
    );

  const invokeNpm = (
    node: ManagedNodePaths,
    cwd: string,
    args: ReadonlyArray<string>,
    timeoutMs: number,
    onLine?: (line: string) => void,
  ) =>
    abortable(
      (signal) =>
        options.runNpm
          ? options.runNpm({ node, cwd, args, timeoutMs, signal, ...(onLine ? { onLine } : {}) })
          : runNode({
              node: node.node,
              args: [node.npmCli, ...args],
              cwd,
              env: managedNodeEnvironment(
                { ...(options.env ?? process.env), ...downloadProxyEnv(options.env) },
                node.binDir,
                platform,
              ),
              signal,
              timeoutMs,
              ...(onLine ? { onLine } : {}),
            }),
      (cause) =>
        managedRuntimeError("io", `Couldn't start npm to install ${label}.`, {
          detail: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    );

  const checkEngines = (node: ManagedNodePaths, cwd: string, spec: string) =>
    Effect.gen(function* () {
      const view = yield* invokeNpm(
        node,
        cwd,
        ["view", spec, "name", "version", "engines", "--json", "--no-update-notifier"],
        NPM_VIEW_TIMEOUT_MS,
      );
      if (view.exitCode !== 0) {
        return yield* managedRuntimeError(
          "download",
          `Couldn't look up ${label} on the npm registry. Check your internet connection and try again.`,
          { detail: view.tail || `npm view exited with code ${view.exitCode}` },
        );
      }
      const parsed = Option.getOrUndefined(decodeNpmViewOutput(view.stdout));
      const engines = parsed?.engines;
      const range =
        typeof engines === "object" &&
        engines !== null &&
        "node" in engines &&
        typeof (engines as { readonly node?: unknown }).node === "string"
          ? (engines as { readonly node: string }).node
          : undefined;
      if (range === undefined) return;
      const fits = nodeSatisfiesRange(node.version, range);
      if (fits === false) {
        return yield* managedRuntimeError(
          "unsupportedPlatform",
          `${label} requires Node.js ${range.trim()}, and Threadlines installs ${node.version}.`,
        );
      }
    });

  const installedVersionRecord = Effect.gen(function* () {
    const active = yield* store.installed;
    if (!active) return undefined;
    const nodeInstalled = yield* nodeFor(active.marker.node).installed;
    if (!nodeInstalled) return undefined;
    return active;
  });

  const installed: CursorSdkManagedRuntime["installed"] = installedVersionRecord.pipe(
    Effect.map((active) => active?.version),
  );

  const install: CursorSdkManagedRuntime["install"] = (
    version = CURSOR_SDK_PINNED_VERSION,
    onProgress,
  ) =>
    requireCrossProcessLock(
      Effect.gen(function* () {
        const report = (progress: AcpRegistryInstallProgress) => {
          try {
            onProgress?.(progress);
          } catch {
            // Progress reporting is best effort.
          }
        };
        if (!isExactNpmVersion(version)) {
          return yield* managedRuntimeError("validate", `Invalid ${label} version '${version}'.`);
        }
        if (!platformPackage || !configuredNodeRelease) {
          return yield* managedRuntimeError(
            "unsupportedPlatform",
            `${label} is not available on this platform (${platform}/${arch}).`,
          );
        }

        const nodeManager = nodeFor(configuredNodeRelease);
        const nodePaths = yield* nodeManager.install(report);
        const pinnedNodeRelease: AcpRegistryNodeRelease = {
          ...configuredNodeRelease,
          releaseId: nodePaths.releaseId,
        };
        const releaseId = sdkReleaseIdFor({
          sdkVersion: version,
          zodVersion: CURSOR_SDK_PEER_ZOD_VERSION,
          platformPackage,
          nodeVersion: configuredNodeRelease.version,
          nodeAssetKey: configuredNodeRelease.assetKey,
        });

        const build = (staging: ManagedStaging) =>
          Effect.gen(function* () {
            const payloadDir = NodePath.join(staging.unpackDir, PAYLOAD_DIR);
            yield* fsStep(`create ${label}'s folder`, () =>
              NodeFS.mkdir(payloadDir, { recursive: true }),
            );
            const prefix = yield* fsTry(`read ${label}'s folder`, () =>
              NodeFS.realpath(payloadDir),
            );
            const sdkSpec = `${CURSOR_SDK_PACKAGE_NAME}@${version}`;
            const zodSpec = `zod@${CURSOR_SDK_PEER_ZOD_VERSION}`;

            yield* checkEngines(nodePaths, prefix, sdkSpec);
            report({ phase: "installing" });
            const result = yield* invokeNpm(
              nodePaths,
              prefix,
              [
                "install",
                "--prefix",
                prefix,
                sdkSpec,
                zodSpec,
                "--save=true",
                "--save-exact",
                ...npmPinnedFlags(true),
              ],
              NPM_INSTALL_TIMEOUT_MS,
              (line) => report({ phase: "installing", line }),
            );
            if (result.exitCode !== 0) {
              return yield* managedRuntimeError(
                "download",
                result.timedOut
                  ? `Installing ${label} took too long, so it was stopped. Try again.`
                  : `npm couldn't install ${label}, so nothing was installed.`,
                { detail: result.tail || `npm exited with code ${result.exitCode}` },
              );
            }

            const [packageJson, packageLock] = yield* fsTry(`read ${label}'s files`, () =>
              Promise.all([
                readFileIfExists(NodePath.join(payloadDir, "package.json")),
                readFileIfExists(NodePath.join(payloadDir, "package-lock.json")),
              ]),
            );
            if (packageJson === undefined || packageLock === undefined) {
              return yield* managedRuntimeError(
                "download",
                `npm couldn't install ${label}, so nothing was installed.`,
                { detail: "npm finished without writing package.json and package-lock.json" },
              );
            }

            return {
              releaseId,
              version,
              packageName: CURSOR_SDK_PACKAGE_NAME,
              platformPackage,
              zodVersion: CURSOR_SDK_PEER_ZOD_VERSION,
              manifestSha256: manifestDigest(packageJson, packageLock),
              node: pinnedNodeRelease,
              installedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
            } satisfies SdkReceiptMarker;
          });

        const validate = (versionEntry: ManagedVersion<SdkReceiptMarker>) =>
          Effect.gen(function* () {
            const intact = yield* fsTry(`verify ${label}'s files`, () =>
              sdkPayloadIntact(versionEntry.dir, versionEntry.marker),
            );
            if (!intact) {
              return yield* managedRuntimeError(
                "validate",
                `${label} finished installing, but its package files are missing.`,
              );
            }
          });

        const activated = yield* store.install({
          releaseId,
          version,
          neededBytes: NEEDED_DISK_BYTES,
          build,
          validate,
          onPhase: (phase) => report({ phase }),
        });
        return activated.version;
      }),
    );

  const acquire: CursorSdkManagedRuntime["acquire"] = Effect.gen(function* () {
    const version = yield* store.acquire;
    const node = yield* nodeFor(version.marker.node).acquire;
    const payloadDir = NodePath.join(version.dir, PAYLOAD_DIR);
    return {
      version: version.version,
      releaseId: version.releaseId,
      payloadDir,
      sdkEntryPath: sdkEntryInPayload(payloadDir),
      node,
      nodeRelease: version.marker.node,
    } satisfies CursorSdkInstalled;
  });

  const prune: CursorSdkManagedRuntime["prune"] = withCrossProcessLock(
    { createFolder: false, wait: false },
    Effect.gen(function* () {
      yield* Effect.promise(() => deleteInstallLockLeftovers(root)).pipe(Effect.ignore);
      yield* store.prune;
    }),
  ).pipe(Effect.asVoid, Effect.ignore);

  const remove: CursorSdkManagedRuntime["remove"] = requireCrossProcessLock(store.remove);

  return { installed, install, acquire, prune, remove };
}

const sharedRuntimes = new Map<string, CursorSdkManagedRuntime>();

/**
 * Shared managed `@cursor/sdk` runtime under `stateDir`, or undefined on
 * platforms where `@cursor/sdk` or ManagedNode has no build.
 */
export function cursorSdkManagedRuntime(stateDir: string): CursorSdkManagedRuntime | undefined {
  if (!isCursorSdkPlatformSupported(process.platform, process.arch)) return undefined;
  const existing = sharedRuntimes.get(stateDir);
  if (existing) return existing;

  const nodeDir = NodePath.join(stateDir, "tools", "node");
  const toolsDir = cursorSdkToolsDir(stateDir);
  const nodes = acpRegistryNodes(nodeDir);
  const base = makeCursorSdkRuntime({
    toolsDir,
    nodeToolsDir: nodeDir,
    label: "Grok Build SDK",
    makeNode: nodes.nodeFor,
  });

  // Register our installed Node release with the shared node pruner so
  // community-agent pruning never deletes the Node.js `@cursor/sdk` runs on.
  const storeForKeep = makeManagedRuntimeStore<SdkReceiptMarker>({
    root: toolsDir,
    label: "Grok Build SDK",
    marker: {
      decode: (raw) => Option.getOrUndefined(decodeSdkReceiptMarker(raw)),
      encode: encodeSdkReceiptMarker,
    },
    intact: sdkPayloadIntact,
  });
  nodes.keepAlso(
    storeForKeep.installed.pipe(
      Effect.map((active) => (active?.marker.node ? [active.marker.node] : [])),
    ),
  );

  const runtime: CursorSdkManagedRuntime = {
    ...base,
    install: (version, onProgress) => nodes.whileInstalling(base.install(version, onProgress)),
  };
  sharedRuntimes.set(stateDir, runtime);
  return runtime;
}
