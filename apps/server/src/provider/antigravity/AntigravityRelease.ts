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

const BUILD_1_5_26 = "1.5.26-5842117080252416";

/**
 * Google's 1.5.26 builds, from the update feed on 2026-12-08. Archive and
 * unpacked executable sizes were verified directly against Google's downloads.
 */
export const ANTIGRAVITY_RELEASE: AntigravityRelease = {
  version: "1.5.26",
  assets: {
    "darwin-arm64": asset(
      "darwin-arm64",
      BUILD_1_5_26,
      "b284b807fe754bd6bf8902077bf1584cce979553663759337aa2c7e6519ffc5032f004c7a4e87bc63d18e7f885fb8fc5befb720801a12210cdda9c236c0ec162",
      90_876_686,
      263_363_568,
    ),
    "darwin-x64": asset(
      "darwin-x64",
      BUILD_1_5_26,
      "085a65a46b46aa2e37ce1683c3265b3274f1e115a0c0e10b36ba5dcbaafb436156168df7604333de003906ef58b0c0e1bcf73c375347d4d79962fba569af3802",
      97_021_450,
      275_030_288,
    ),
    "linux-arm64": asset(
      "linux-arm64",
      BUILD_1_5_26,
      "e4c21ab9f2d4e201f987eac13a57a984874d5ac5baea8f8aed7a976bd218f1a691c6cb6ac67aa9316f1653c4da83bc1df2d44748d00b4748cfe507ee5f0c7f4a",
      99_744_999,
      300_700_648,
    ),
    "linux-x64": asset(
      "linux-x64",
      BUILD_1_5_26,
      "329e6075826b130477140cc53d19c51dc92336d417283902d33414a0bef4e3fbc9c504c93d8c3174ed5e2449d9378edffefbaeaca0c0a1c40a4b2fb74fb7fe81",
      109_211_890,
      320_197_608,
    ),
    "linux-arm64-musl": asset(
      "linux-arm64-musl",
      BUILD_1_5_26,
      "8e4fed4ceacc980cdaeafbaa94783073e5a6ce6e7e82dde276c03b35f5c7c7b853b19b88d9ec733c216c0f55968377fbb5becbb10a8f6bbad1d5c48e77e373a1",
      94_902_779,
      271_976_744,
    ),
    "linux-x64-musl": asset(
      "linux-x64-musl",
      BUILD_1_5_26,
      "5a4431a730ec72f8bd6e049bc921ca34d310eb6c785f0796c64c08e210cd529c9c6fedee9386653e2dc1820e819341988473114ccc4b597f2159907d00435cb6",
      101_155_925,
      287_239_376,
    ),
    "win32-arm64": asset(
      "win32-arm64",
      BUILD_1_5_26,
      "0bc3525fb076d743a11e9a9a60eb2aabdd95d969ea819590908e0caec48f03e36fe3142b1ea04340c6430728fb74113d03da6a2cd80e7c519210d4413ae81fc1",
      267_436_944,
      undefined,
    ),
    "win32-x64": asset(
      "win32-x64",
      BUILD_1_5_26,
      "9cfbf2253b0f7dd4d9bf8b9e8cef9f7d3b62726a567bc7af151baa85616130b8c8673dbe8a3e45119eecd69978ba2ef98a4bec84d1286b088b9ac3f72cc99745",
      282_555_672,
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
