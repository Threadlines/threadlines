// @effect-diagnostics nodeBuiltinImport:off - unpacks a program and moves it into place
/**
 * OpenCodeDownload — installs OpenCode without npm or OpenCode's own script.
 *
 * OpenCode 2 has no installer for Windows, and its script for macOS and Linux
 * needs `curl`, which a new Ubuntu computer doesn't have. npm publishes the
 * same programs as one package per platform. This downloads that package,
 * checks it against the hash npm lists, starts it once, and puts it where
 * OpenCode's own installer does (`~/.opencode/bin`). Running it again replaces
 * the copy there, which is how that copy updates.
 *
 * Which build to use follows `@opencode/cli`'s own install step: the one for
 * this processor, then the one for older processors (`-baseline`) if the first
 * doesn't start.
 *
 * @module provider/opencode/OpenCodeDownload
 */
import { randomBytes } from "node:crypto";
import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ArchiveError, extractArchive } from "../managedRuntime/ArchiveExtractor.ts";
import { makeHttpsFetch } from "../managedRuntime/HttpsFetch.ts";
import { linuxLibc, runOnce } from "../managedRuntime/ManagedNode.ts";
import {
  abortable,
  managedFsTry,
  managedIoError,
  managedRename,
  type ManagedRuntimeError,
  managedRuntimeError,
  statIfExists,
} from "../managedRuntime/ManagedRuntimeStore.ts";
import { type DownloadFetch, downloadVerified } from "../managedRuntime/VerifiedDownload.ts";

const LABEL = "OpenCode";
const REGISTRY_HOST = "registry.npmjs.org";
const PACKAGE = "@opencode/cli";
/** 2.6.7 is a 131 MB download that unpacks to 273 MB. */
const MAX_DOWNLOAD_BYTES = 600 * 1024 ** 2;
const MAX_UNPACKED = { maxBytes: 1536 * 1024 ** 2, maxEntries: 1_000 };
/** Only a backstop: a slow download may take hours, and a stalled one ends by itself. */
const INSTALL_TIMEOUT = Duration.hours(6);
/** The first start of a program this size waits for Windows' virus scan. */
const FIRST_START_TIMEOUT_MS = 120_000;
const STAGING_PREFIX = ".threadlines-install-";
/** The program that was there, set aside while the new one takes its place. */
const PREVIOUS_PREFIX = ".threadlines-previous-";
/** Staging older than this was left by a Threadlines that closed mid-install. */
const ABANDONED_STAGING_MS = 24 * 60 * 60 * 1_000;

const RootPackage = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.String,
    optionalDependencies: Schema.Record(Schema.String, Schema.String),
  }),
);
const decodeRootPackage = Schema.decodeUnknownSync(RootPackage);
const PlatformPackage = Schema.fromJsonString(
  Schema.Struct({ dist: Schema.Struct({ tarball: Schema.String, integrity: Schema.String }) }),
);
const decodePlatformPackage = Schema.decodeUnknownSync(PlatformPackage);

export interface OpenCodeDownloadOptions {
  /** Where the program goes: `~/.opencode/bin/opencode`, or `opencode.exe` on Windows. */
  readonly target: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly libc?: "glibc" | "musl";
  /** Test seam. Default: npm's registry only, through the environment's proxy. */
  readonly fetch?: DownloadFetch;
  /** Test seam: starts the unpacked program once. Default: runs `--version`. */
  readonly start?: (program: string, signal: AbortSignal) => Promise<unknown>;
}

/** The builds that can run here, the best one first. */
export function openCodePackages(input: {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly env: NodeJS.ProcessEnv;
  readonly libc: "glibc" | "musl";
}): ReadonlyArray<string> {
  const { platform } = input;
  const system = platform === "win32" ? "windows" : platform;
  // An x64 Threadlines runs emulated on an ARM PC; the variable still names the real processor.
  const isArmPc = platform === "win32" && input.env.PROCESSOR_IDENTIFIER?.startsWith("ARM");
  const arch = isArmPc ? "arm64" : input.arch;
  const suffix = platform === "linux" && input.libc === "musl" ? "-musl" : "";
  const builds = [`${arch}${suffix}`, `${arch}-baseline${suffix}`];
  // An ARM PC can run the x64 build when its own doesn't start.
  if (platform === "win32" && arch === "arm64") builds.push("x64-baseline");
  return builds.map((build) => `${PACKAGE}-${system}-${build}`);
}

/** npm's `sha512-<base64>` as hex, or undefined when it lists no sha512. */
function sha512Hex(integrity: string): string | undefined {
  const entry = integrity.split(/\s+/u).find((hash) => hash.startsWith("sha512-"));
  return entry ? Buffer.from(entry.slice("sha512-".length), "base64").toString("hex") : undefined;
}

const unexpectedRelease = (cause: unknown) =>
  managedRuntimeError(
    "download",
    "Couldn't read OpenCode's release info from npm. Try again later.",
    { detail: cause instanceof Error ? cause.message : String(cause), cause },
  );

/** Downloads the newest OpenCode, proves it starts, and puts it at `target`. */
export const installOpenCodeDownload = Effect.fn("installOpenCodeDownload")(function* (
  options: OpenCodeDownloadOptions,
) {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const fetch = options.fetch ?? makeHttpsFetch({ allowedHosts: [REGISTRY_HOST] });
  const start =
    options.start ??
    ((candidate: string, signal: AbortSignal) => {
      // The server's own Node flags are not OpenCode's.
      const { NODE_OPTIONS: _serverNodeOptions, ...env } = { ...process.env, ...options.env };
      return runOnce(candidate, ["--version"], env, signal, FIRST_START_TIMEOUT_MS);
    });
  const binDir = NodePath.dirname(options.target);
  const homeDir = NodePath.dirname(binDir);
  const program = NodePath.basename(options.target);

  const readRelease = <A>(path: string, decode: (body: string) => A) =>
    abortable(async (signal) => {
      const unreachable = (cause: unknown) =>
        managedRuntimeError(
          "download",
          "Couldn't get OpenCode's download info from npm. Check your internet connection and try again.",
          { cause },
        );
      let body: string;
      try {
        const response = await fetch(`https://${REGISTRY_HOST}/${path}`, {
          headers: { accept: "application/json" },
          signal,
        });
        if (!response.ok) throw new Error(`npm answered ${response.status} for ${path}`);
        body = await response.text();
      } catch (cause) {
        throw unreachable(cause);
      }
      return decode(body);
    }, unexpectedRelease);

  yield* managedFsTry(LABEL, "prepare OpenCode's folder", async () => {
    await NodeFS.mkdir(binDir, { recursive: true });
    await clearLeftovers(homeDir, options.target);
  });
  const findBuilds = Effect.gen(function* () {
    const root = yield* readRelease(`${encodeURIComponent(PACKAGE)}/latest`, decodeRootPackage);
    const builds = openCodePackages({
      platform,
      arch,
      env: options.env,
      libc: options.libc ?? (platform === "linux" ? linuxLibc() : "glibc"),
    }).flatMap((name) => {
      const version = root.optionalDependencies[name];
      return version ? [{ name, version }] : [];
    });
    if (builds.length === 0) {
      return yield* managedRuntimeError(
        "unsupportedPlatform",
        "OpenCode has no version for this computer.",
        { detail: `${platform}-${arch}` },
      );
    }
    return { version: root.version, builds };
  });

  /** One build, unpacked and started. Fails with `validate` when it doesn't start here. */
  const tryBuild = (build: { readonly name: string; readonly version: string }, staging: string) =>
    Effect.gen(function* () {
      const { dist } = yield* readRelease(
        `${encodeURIComponent(build.name)}/${encodeURIComponent(build.version)}`,
        decodePlatformPackage,
      );
      const sha512 = sha512Hex(dist.integrity);
      if (!sha512) {
        return yield* unexpectedRelease(new Error(`${build.name} lists no sha512`));
      }
      const archivePath = NodePath.join(staging, "package.tgz");
      const unpacked = NodePath.join(staging, "package");
      yield* abortable(
        async (signal) => {
          await NodeFS.rm(unpacked, { recursive: true, force: true });
          await NodeFS.mkdir(unpacked);
          await downloadVerified({
            fetch,
            label: LABEL,
            url: dist.tarball,
            sha512,
            maxBytes: MAX_DOWNLOAD_BYTES,
            destination: archivePath,
            signal,
            onReceived: () => {},
          });
        },
        (cause) => managedIoError(LABEL, "save the OpenCode download", cause),
      );
      const candidate = NodePath.join(unpacked, "bin", program);
      yield* abortable(
        async (signal) => {
          await extractArchive({
            archivePath,
            kind: "tar.gz",
            outDir: unpacked,
            stripComponents: 1,
            limits: MAX_UNPACKED,
            platform,
            signal,
          });
          await NodeFS.rm(archivePath, { force: true });
          // The file itself: a link would point somewhere else once it is moved.
          if (!(await NodeFS.lstat(candidate).catch(() => undefined))?.isFile()) {
            throw new ArchiveError({
              reason: "format",
              message: `${build.name} holds no bin/${program}`,
            });
          }
          if (platform !== "win32") await NodeFS.chmod(candidate, 0o755);
        },
        (cause) =>
          cause instanceof ArchiveError
            ? managedRuntimeError(
                "archive",
                "Couldn't unpack the OpenCode download. Try again later.",
                { detail: cause.message, cause },
              )
            : managedIoError(LABEL, "save OpenCode's files", cause),
      );
      return yield* abortable(
        async (signal) => {
          await start(candidate, signal);
          return candidate;
        },
        (cause) =>
          managedRuntimeError("validate", "OpenCode didn't start on this computer.", {
            detail: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
      );
    });

  const installed = yield* Effect.acquireUseRelease(
    managedFsTry(LABEL, "create a folder for the download", () =>
      NodeFS.mkdtemp(NodePath.join(homeDir, STAGING_PREFIX)),
    ),
    (staging) =>
      Effect.gen(function* () {
        const { version, candidate } = yield* Effect.gen(function* () {
          const { version, builds } = yield* findBuilds;
          const [first, ...others] = builds;
          let started = tryBuild(first!, staging);
          for (const build of others) {
            started = started.pipe(
              Effect.catchIf(
                (error) => error.reason === "validate",
                () => tryBuild(build, staging),
              ),
            );
          }
          return { version, candidate: yield* started };
        }).pipe(
          Effect.timeoutOrElse({
            duration: INSTALL_TIMEOUT,
            orElse: () =>
              Effect.fail(
                managedRuntimeError(
                  "download",
                  "The OpenCode download took too long. Check your internet connection and try again.",
                ),
              ),
          }),
        );
        // Past the limit above, so a slow computer never reads as a failure
        // after the new program is already in place.
        yield* replaceProgram(candidate, options.target, platform).pipe(Effect.uninterruptible);
        return version;
      }),
    (staging) =>
      Effect.promise(() =>
        NodeFS.rm(staging, { recursive: true, force: true, maxRetries: 5 }).catch(() => {}),
      ),
  );
  return { output: `OpenCode ${installed} is installed.` };
});

/**
 * Moves the new program over the old one. Windows can't replace a program that
 * is running, but it can rename it, so the old one steps aside and goes back if
 * the new one can't take its place.
 */
const replaceProgram = (
  candidate: string,
  target: string,
  platform: NodeJS.Platform,
): Effect.Effect<void, ManagedRuntimeError> =>
  Effect.gen(function* () {
    const existing = yield* managedFsTry(LABEL, "read OpenCode's folder", () =>
      statIfExists(target),
    );
    if (platform !== "win32" || !existing) {
      yield* managedRename(LABEL, candidate, target, { replacesFile: true });
      return;
    }
    const previous = NodePath.join(
      NodePath.dirname(target),
      `${PREVIOUS_PREFIX}${randomBytes(4).toString("hex")}`,
    );
    // A virus scanner can hold the new program for a while. Waiting here, with
    // the old one still in place, keeps the swap below short.
    const ready = `${candidate}.ready`;
    yield* managedRename(LABEL, candidate, ready);
    yield* managedRename(LABEL, target, previous);
    yield* managedRename(LABEL, ready, target).pipe(
      Effect.tapError(() => managedRename(LABEL, previous, target).pipe(Effect.ignore)),
    );
    // Still running: the next install deletes it.
    yield* Effect.promise(() => NodeFS.rm(previous, { force: true }).catch(() => {}));
  });

/**
 * What an install that was cut short, or a program that was still running, left
 * behind. A program that was set aside and never replaced goes back first.
 */
async function clearLeftovers(homeDir: string, target: string): Promise<void> {
  const remove = (path: string) =>
    NodeFS.rm(path, { recursive: true, force: true }).catch(() => {});
  const abandonedBefore = Date.now() - ABANDONED_STAGING_MS;
  for (const name of await NodeFS.readdir(homeDir)) {
    if (!name.startsWith(STAGING_PREFIX)) continue;
    const path = NodePath.join(homeDir, name);
    const stat = await statIfExists(path);
    if (stat && stat.mtimeMs < abandonedBefore) await remove(path);
  }
  const binDir = NodePath.dirname(target);
  for (const name of await NodeFS.readdir(binDir)) {
    if (!name.startsWith(PREVIOUS_PREFIX)) continue;
    const previous = NodePath.join(binDir, name);
    if (await statIfExists(target)) await remove(previous);
    else await NodeFS.rename(previous, target);
  }
}
