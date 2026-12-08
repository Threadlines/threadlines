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

const BUILD_1_5_25 = "1.5.25-4542227695927296";

/**
 * Google's 1.5.25 builds, from the update feed on 2026-12-07. Archive and
 * unpacked executable sizes were verified directly against Google's downloads.
 */
export const ANTIGRAVITY_RELEASE: AntigravityRelease = {
  version: "1.5.25",
  assets: {
    "darwin-arm64": asset(
      "darwin-arm64",
      BUILD_1_5_25,
      "e007426b67a3fbff14bd954c1061cb839b3229562731a5a4968448bddcf4a68c0d6d55e5ed6de0bbf049673e31a4fd3b50522848b6e0c142996ed79352c2e40a",
      90_615_429,
      262_077_584,
    ),
    "darwin-x64": asset(
      "darwin-x64",
      BUILD_1_5_25,
      "243220c0275aa4349300cbbe9e59da3ed0eb60c753d0acaada777aa5bfe5862a03cc883df19e2cd126ed3e537d10faf1d38681ec61cb0e4edf278fb6300ccac5",
      96_716_938,
      273_678_672,
    ),
    "linux-arm64": asset(
      "linux-arm64",
      BUILD_1_5_25,
      "dc0b974affde9623b159eec34d72fd48f0d220538a7fa60c68ff78615e65b732a3e02069f0c46c3c7d25493a19f9a6da6fe60dd71d35dc3eb1dc5718b747d446",
      99_467_579,
      299_324_392,
    ),
    "linux-x64": asset(
      "linux-x64",
      BUILD_1_5_25,
      "b14aeb6be86ba4111ed327e18c6b7b624bb17d34dbf9d72b9e3abb77af7caf1108a45fe6f480764f1e95adeb684bc4112642bc0ce4d5a7637a6eef74edf85e0a",
      108_905_425,
      318_768_104,
    ),
    "linux-arm64-musl": asset(
      "linux-arm64-musl",
      BUILD_1_5_25,
      "cb8e95157889f8b38b32eaa75b530473e602cdc800b7026ca30aae31fe3acd0ccfe7ad4f77f682350455f9507756811fe83d6835e7198eb89109cef1bf250195",
      94_648_198,
      270_687_720,
    ),
    "linux-x64-musl": asset(
      "linux-x64-musl",
      BUILD_1_5_25,
      "2b61481376d21aae1bd1f940b23b10a84aa7c123e7fd6c07983b9de1899969eabdc1a19a480d4aa94a30eed02ab7f4a6eefae5922c67f486aea93fb8b5f8820a",
      100_877_657,
      285_890_384,
    ),
    "win32-arm64": asset(
      "win32-arm64",
      BUILD_1_5_25,
      "c8483184c71401b8dd8aff99e4fa5cefe0b927cc0cae5e872a023ca2628ed6e6d886f1884a307dab6e824c4cd4dbe01a36176135d72aebed717d48da15f1d401",
      266_103_648,
      undefined,
    ),
    "win32-x64": asset(
      "win32-x64",
      BUILD_1_5_25,
      "e1fed5a7e87a1235822a3714f898481bffa0597be98fa72bc6b1fce7e31930daf1b0d47c1d6ba949202d8853862551b3c9ab382d7c935a7af0e1d0bbc646f2e5",
      281_153_824,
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
