/**
 * AntigravityRelease — which build of Google's Antigravity CLI (`agy`)
 * Threadlines installs, and how it launches it as an ACP agent (`agy acp`).
 *
 * Google publishes one build per platform through the CLI's own update feed
 * (`antigravityFeedUrl`): a manifest naming the version, the download and
 * its sha512. Unix builds are a tar.gz holding one executable, `antigravity`;
 * Windows builds are the bare `.exe`. The built-in release below is what
 * installs when the feed can't be read, and the oldest version offered; its
 * sizes were measured from Google's downloads. A newer one the feed lists is
 * offered as an update (`parseAntigravityFeedManifest`), checked by its
 * sha512 and capped in size, since the feed lists no sizes.
 *
 * This module has no runtime imports: `scripts/check-upstream-drift.ts`
 * loads it with plain Node.
 *
 * @module provider/antigravity/AntigravityRelease
 */

/**
 * The oldest `agy` Threadlines starts sessions with, managed or custom.
 * From Google's changelog: 1.5.10 delivers what the agent does after a turn
 * ends, 1.5.13 honors attached file contents and runs commands in the
 * session's folder, 1.5.14 stops a network path in a file mention or rule
 * from sending Windows credentials to a remote host, 1.5.22 adds `agy usage
 * --json` for account quota reads without starting a conversation, 1.5.23
 * adds standard ACP `session/fork` and `-32002` unknown-session errors, and
 * 1.5.24 fixes `default`, `accept-edits`, and `auto` modes bypassing
 * sensitive-path protections, explicit `Ask` rules, and `force_ask` hooks on
 * file reads and writes.
 */
export const ANTIGRAVITY_MIN_VERSION = "1.5.24";

/**
 * First Antigravity CLI version where ACP client-configured MCP servers load
 * lazily by default, honoring per-tool `_meta["antigravity/alwaysLoad"]: true`
 * and session setup `_meta.antigravity.eagerMcpServers`.
 */
export const ANTIGRAVITY_NATIVE_LAZY_MCP_MIN_VERSION = "1.5.26";

/**
 * First Antigravity CLI version where `agy acp` accepts embedded binary
 * `resource` blocks (`audio/*`, `video/*`, and `application/pdf`) in
 * `session/prompt` alongside inline `audio` blocks.
 */
export const ANTIGRAVITY_EMBEDDED_MEDIA_MIN_VERSION = "1.5.27";

/**
 * Compares a semver `version` against a plain `major.minor.patch` `floor`,
 * treating prerelease tags (e.g. `1.5.26-rc1`) as older than the release.
 * Returns `undefined` when `version` is not parseable.
 */
export function antigravityMeetsVersionFloor(version: string, floor: string): boolean | undefined {
  const parse = (value: string) => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/u.exec(
      value.trim(),
    );
    return match
      ? { core: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease: !!match[4] }
      : undefined;
  };
  const got = parse(version);
  const target = parse(floor);
  if (!got || !target) return undefined;
  for (let index = 0; index < 3; index += 1) {
    const difference = got.core[index]! - target.core[index]!;
    if (difference !== 0) return difference > 0;
  }
  return !got.prerelease;
}

/**
 * Whether an Antigravity CLI version defaults ACP client MCP servers to lazy
 * loading (`1.5.26+`). Returns `false` when the version is missing or unknown.
 */
export function antigravitySupportsNativeLazyMcpVersion(
  version: string | null | undefined,
): boolean {
  if (!version) return false;
  return antigravityMeetsVersionFloor(version, ANTIGRAVITY_NATIVE_LAZY_MCP_MIN_VERSION) === true;
}

/**
 * Whether an Antigravity CLI version accepts embedded binary media resources
 * (`audio/*`, `video/*`, `application/pdf`) in `session/prompt` (`1.5.27+`).
 * Returns `false` when the version is missing or unknown.
 */
export function antigravitySupportsEmbeddedMediaVersion(
  version: string | null | undefined,
): boolean {
  if (!version) return false;
  return antigravityMeetsVersionFloor(version, ANTIGRAVITY_EMBEDDED_MEDIA_MIN_VERSION) === true;
}

export type AntigravityAssetKey =
  | "darwin-arm64"
  | "darwin-x64"
  | "linux-arm64"
  | "linux-x64"
  | "linux-arm64-musl"
  | "linux-x64-musl"
  | "win32-arm64"
  | "win32-x64";

export type AntigravityArchiveFormat = "tar.gz" | "exe";

export interface AntigravityReleaseAsset {
  readonly url: string;
  /** Lowercase hex sha512 of the download. */
  readonly sha512: string;
  readonly format: AntigravityArchiveFormat;
  /** Exact download size when known (the built-in release); otherwise capped. */
  readonly archiveBytes?: number;
  /** The executable's file name on disk, and its exact size when known. */
  readonly executable: { readonly name: string; readonly bytes?: number };
}

export interface AntigravityRelease {
  readonly version: string;
  readonly assets: Readonly<Record<AntigravityAssetKey, AntigravityReleaseAsset>>;
}

/** One platform's download, as `makeAntigravityRuntime` installs it. */
export interface AntigravityPlatformRelease {
  readonly version: string;
  readonly asset: AntigravityReleaseAsset;
}

/** The only host Antigravity is downloaded from. */
export const ANTIGRAVITY_DOWNLOAD_HOST = "storage.googleapis.com";
const DOWNLOAD_ROOT = `https://${ANTIGRAVITY_DOWNLOAD_HOST}/antigravity-public/antigravity-cli`;

/** The host of Google's update feed for the CLI. */
export const ANTIGRAVITY_FEED_HOST =
  "antigravity-cli-auto-updater-974169037036.us-central1.run.app";

/**
 * Per build: the feed's manifest name, Google's download folder, and the
 * download's file name.
 */
const BUILDS: Readonly<
  Record<
    AntigravityAssetKey,
    { readonly feed: string; readonly folder: string; readonly file: string }
  >
> = {
  "darwin-arm64": { feed: "darwin_arm64", folder: "darwin-arm", file: "cli_mac_arm64.tar.gz" },
  "darwin-x64": { feed: "darwin_amd64", folder: "darwin-x64", file: "cli_mac_x64.tar.gz" },
  "linux-arm64": { feed: "linux_arm64", folder: "linux-arm", file: "cli_linux_arm64.tar.gz" },
  "linux-x64": { feed: "linux_amd64", folder: "linux-x64", file: "cli_linux_x64.tar.gz" },
  "linux-arm64-musl": {
    feed: "linux_arm64_musl",
    folder: "linux-arm-musl",
    file: "cli_linux_arm64_musl.tar.gz",
  },
  "linux-x64-musl": {
    feed: "linux_amd64_musl",
    folder: "linux-x64-musl",
    file: "cli_linux_x64_musl.tar.gz",
  },
  "win32-arm64": { feed: "windows_arm64", folder: "windows-arm", file: "cli_windows_arm64.exe" },
  "win32-x64": { feed: "windows_amd64", folder: "windows-x64", file: "cli_windows_x64.exe" },
};

/** Where Google's update feed describes the newest build for this asset. */
export function antigravityFeedUrl(assetKey: AntigravityAssetKey): string {
  return `https://${ANTIGRAVITY_FEED_HOST}/manifests/${BUILDS[assetKey].feed}.json`;
}

const isWindowsKey = (assetKey: AntigravityAssetKey) => assetKey.startsWith("win32-");

/** The executable's name: the tarball's one entry, or `agy.exe` for the Windows download. */
export const antigravityExecutableName = (assetKey: AntigravityAssetKey) =>
  isWindowsKey(assetKey) ? "agy.exe" : "antigravity";

const BUILD_NUMBER = /^\d{1,24}$/u;

/** Whether `url` is Google's download of `version` for this build (any build number). */
export function isAntigravityDownloadUrl(
  url: string,
  version: string,
  assetKey: AntigravityAssetKey,
): boolean {
  const prefix = `${DOWNLOAD_ROOT}/${version}-`;
  if (!url.startsWith(prefix)) return false;
  const [build, folder, file, ...rest] = url.slice(prefix.length).split("/");
  const { folder: wantFolder, file: wantFile } = BUILDS[assetKey];
  return (
    rest.length === 0 &&
    build !== undefined &&
    BUILD_NUMBER.test(build) &&
    folder === wantFolder &&
    file === wantFile
  );
}

const asset = (
  assetKey: AntigravityAssetKey,
  build: string,
  sha512: string,
  archiveBytes: number,
  executableBytes: number | undefined,
): AntigravityReleaseAsset => {
  const { folder, file } = BUILDS[assetKey];
  const windows = isWindowsKey(assetKey);
  return {
    url: `${DOWNLOAD_ROOT}/${build}/${folder}/${file}`,
    sha512,
    format: windows ? "exe" : "tar.gz",
    archiveBytes,
    // The Windows download is the executable itself.
    executable: {
      name: antigravityExecutableName(assetKey),
      ...((windows ? archiveBytes : executableBytes) !== undefined
        ? { bytes: windows ? archiveBytes : executableBytes! }
        : {}),
    },
  };
};

const BUILD_1_5_27 = "1.5.27-6126849739325440";

/**
 * Google's 1.5.27 builds, from the update feed on 2026-12-08. Archive and
 * unpacked executable sizes were verified directly against Google's downloads.
 */
export const ANTIGRAVITY_RELEASE: AntigravityRelease = {
  version: "1.5.27",
  assets: {
    "darwin-arm64": asset(
      "darwin-arm64",
      BUILD_1_5_27,
      "3a6b3b50c27d2977439518818bfedb18f76df7248be7b0a9fe8cfdc2fd70e1fdd761be1fff08ef58311f9b90484ae80cf169d00a4925ecbdd8307875423b1ff2",
      91_720_790,
      265_953_392,
    ),
    "darwin-x64": asset(
      "darwin-x64",
      BUILD_1_5_27,
      "bb9490c4279769d4e5a0c9e8719ef16e77a40815bc42f5ea5a7f67c6b93148d39c8e8ced5faacdd225532967f7b42bf6363dd525b9974a443bd0d30f5e75289a",
      97_968_290,
      277_795_552,
    ),
    "linux-arm64": asset(
      "linux-arm64",
      BUILD_1_5_27,
      "a3fd0c0844122e9c49471dca97064a34767291243466465be87ade0a258c2f3f36b206b3d0b3c4d281464a8541f56f8675c179952bb258b75d018b95e4d2bf23",
      100_618_040,
      303_518_696,
    ),
    "linux-x64": asset(
      "linux-x64",
      BUILD_1_5_27,
      "10e4b681c388e020d56f25e07c1838d5dee2a23a57b2cd36bc354c02a58d212b6cbc3b0b7e713c8acd697ac1e74317abbd60aeebb6351ae21c3a158c7ecef8be",
      110_165_050,
      323_187_688,
    ),
    "linux-arm64-musl": asset(
      "linux-arm64-musl",
      BUILD_1_5_27,
      "f5eb581d81cebb247c7a5aefb8d6cdb1db75cb2e5a44aa438697486a1df95e919716dccd681978cbff3ecf6e401651c3decd2587cdddce1090207f609d1e66ab",
      95_745_698,
      274_556_864,
    ),
    "linux-x64-musl": asset(
      "linux-x64-musl",
      BUILD_1_5_27,
      "636f1ac4050ea1a3b6c322fa74b758805c35323e5c17d652820916d1c1e249925fea0f5a84a43a238db6cf0b5a5114462d6925ed7281a601508cfb1703d130fb",
      102_083_326,
      289_985_560,
    ),
    "win32-arm64": asset(
      "win32-arm64",
      BUILD_1_5_27,
      "e0b2ab6f9dfaf4fbdf114d0a8eec1ec22789d9f7f275b752da92864b14d450987e6b7f5267474b8548e8e89f6dcd415412665ff96f396e78c79ab4e8fc70ee79",
      270_035_776,
      undefined,
    ),
    "win32-x64": asset(
      "win32-x64",
      BUILD_1_5_27,
      "de9b1eb9e7d32996152a3432ad3a6eadce4ca29ee60356e002a6d16849ffc15976bc8b3455d2289b2b661ec31c35e7ad7efb8cd58ecd495df73499493cdd0b39",
      285_342_472,
      undefined,
    ),
  },
};

/**
 * The asset key for a Node platform, `process.arch` and C library, or
 * undefined when Google publishes no build for it.
 */
export function antigravityAssetKey(
  platform: NodeJS.Platform,
  arch: string,
  libc: "glibc" | "musl" = "glibc",
): AntigravityAssetKey | undefined {
  if (arch !== "arm64" && arch !== "x64") return undefined;
  switch (platform) {
    case "linux":
      return libc === "musl" ? `linux-${arch}-musl` : `linux-${arch}`;
    case "darwin":
    case "win32":
      return `${platform}-${arch}`;
    default:
      return undefined;
  }
}

/** The built-in release for this machine, or undefined when there is no build for it. */
export function antigravityReleaseFor(
  platform: NodeJS.Platform,
  arch: string,
  libc: "glibc" | "musl" = "glibc",
): (AntigravityPlatformRelease & { readonly assetKey: AntigravityAssetKey }) | undefined {
  const assetKey = antigravityAssetKey(platform, arch, libc);
  if (!assetKey) return undefined;
  return {
    assetKey,
    version: ANTIGRAVITY_RELEASE.version,
    asset: ANTIGRAVITY_RELEASE.assets[assetKey],
  };
}

/**
 * Short, path-safe id for an asset: the first 16 hex digits of its sha512.
 * Names the version directory, so it stays short for Windows MAX_PATH.
 */
export function antigravityReleaseId(asset: Pick<AntigravityReleaseAsset, "sha512">): string {
  return asset.sha512.slice(0, 16).toLowerCase();
}

/** The agent's state folder inside the profile, as `--app-data-dir` names it. */
export const ANTIGRAVITY_APP_DATA_DIR = "antigravity-acp";

/**
 * `agy acp` for one instance's profile. The CLI joins `--app-data-dir`
 * beneath `--gemini-dir`, so a bare name keeps the agent's state there.
 */
export function antigravityLaunchArgs(profileDir: string): ReadonlyArray<string> {
  return ["acp", "--gemini-dir", profileDir, "--app-data-dir", ANTIGRAVITY_APP_DATA_DIR];
}

const PLAIN_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/u;
const SHA512_HEX = /^[0-9a-fA-F]{128}$/u;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A feed manifest (`{ version, url, sha512 }`) as a release Threadlines can
 * install for this build, or undefined when it isn't one: a plain version,
 * a sha512, and a download in Google's own folder for that version and
 * build, under the name Google uses. Anything else waits for a Threadlines
 * release that knows it. Sizes stay unknown: the install caps them.
 */
export function parseAntigravityFeedManifest(
  manifest: unknown,
  assetKey: AntigravityAssetKey,
): AntigravityPlatformRelease | undefined {
  if (!isRecord(manifest)) return undefined;
  const { version, url, sha512 } = manifest;
  if (
    typeof version !== "string" ||
    typeof url !== "string" ||
    typeof sha512 !== "string" ||
    !PLAIN_VERSION.test(version) ||
    !SHA512_HEX.test(sha512) ||
    !isAntigravityDownloadUrl(url, version, assetKey)
  ) {
    return undefined;
  }
  return {
    version,
    asset: {
      url,
      sha512: sha512.toLowerCase(),
      format: isWindowsKey(assetKey) ? "exe" : "tar.gz",
      executable: { name: antigravityExecutableName(assetKey) },
    },
  };
}
