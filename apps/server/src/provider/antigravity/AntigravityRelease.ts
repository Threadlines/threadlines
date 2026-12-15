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
 * First Antigravity CLI version where built-in skills unpacked under
 * `<appDataDir>/builtin/skills` are excluded from the 20,000-token user
 * customization budget.
 */
export const ANTIGRAVITY_BUILTIN_SKILLS_EXEMPT_MIN_VERSION = "1.5.30";

/**
 * First Antigravity CLI version where customization manifests (`skills.json`,
 * `plugins.json`, `rules.json`) expand leading `~` and `~/` paths to the
 * user's home directory.
 */
export const ANTIGRAVITY_TILDE_MANIFEST_MIN_VERSION = "1.5.30";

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

/**
 * Whether an Antigravity CLI version excludes built-in skills from the
 * 20,000-token user customization budget (`1.5.30+`). Returns `false` when
 * the version is missing or unknown.
 */
export function antigravityExemptsBuiltinSkillsVersion(
  version: string | null | undefined,
): boolean {
  if (!version) return false;
  return (
    antigravityMeetsVersionFloor(version, ANTIGRAVITY_BUILTIN_SKILLS_EXEMPT_MIN_VERSION) === true
  );
}

/**
 * Whether an Antigravity CLI version expands leading `~` and `~/` paths in
 * customization manifests (`1.5.30+`). Returns `false` only when a known
 * version is strictly older than `1.5.30`.
 */
export function antigravitySupportsTildeManifestPaths(version: string | null | undefined): boolean {
  const trimmed = version?.trim();
  if (!trimmed) return true;
  const meets = antigravityMeetsVersionFloor(trimmed, ANTIGRAVITY_TILDE_MANIFEST_MIN_VERSION);
  return meets ?? true;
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

const BUILD_1_5_31 = "1.5.31-6688508300099584";

/**
 * Google's 1.5.31 builds, from the update feed on 2026-12-15. Archive and
 * unpacked executable sizes were verified directly against Google's downloads.
 */
export const ANTIGRAVITY_RELEASE: AntigravityRelease = {
  version: "1.5.31",
  assets: {
    "darwin-arm64": asset(
      "darwin-arm64",
      BUILD_1_5_31,
      "2020075cd98915b64e9dbeb2344ad774e6b1119b568473b492e94c7943f2524d80d2f9b31f685b1c1a84e55d89c8648d9ef8dc6b25221bd3e3968b7b01fce76b",
      102_184_103,
      285_299_280,
    ),
    "darwin-x64": asset(
      "darwin-x64",
      BUILD_1_5_31,
      "02c0d1ba73a8f0b8f5971463d8188aad4f9a21cf29d159b90ec0f3f2166e4ecbb8943734b3dbd4c29255f7882eb524ddde77fabd82be305334e7b7093ed5dcf4",
      109_273_394,
      299_104_256,
    ),
    "linux-arm64": asset(
      "linux-arm64",
      BUILD_1_5_31,
      "1d9356f01104f43ad851009ad0afd28edf909fe8e3d217469714841a44e38f788617468fa46990b95a53d3e56b7fe3602b76dc8781364215ddd6d498cd1527b9",
      115_205_542,
      331_633_640,
    ),
    "linux-x64": asset(
      "linux-x64",
      BUILD_1_5_31,
      "b9ac5518d117a83a2e785a9d8e82f923a3b90fc2babf412fce90d374d82627a1b40e3b54896420e70b2cb2ecbdd92ba83f14b1400ca543d377da1ade3437bb9b",
      125_675_469,
      352_691_176,
    ),
    "linux-arm64-musl": asset(
      "linux-arm64-musl",
      BUILD_1_5_31,
      "7be88be634e9bfa30189c5660c71ef2f0e5b24392c4468ae96b83dbb331880b79b68c7afee190c74f891a7486d52b22da5cea8d9dd71246f30f6ec0269cdb00e",
      110_232_030,
      301_082_112,
    ),
    "linux-x64-musl": asset(
      "linux-x64-musl",
      BUILD_1_5_31,
      "11a0ce133eaa77ecfe392b569a25eea1fda26f2a468d975f466dddb16b943c5699d522681913106d2b36f375af59cc3c2878196385224a9208e1dd60e1b5a0f6",
      117_681_290,
      317_887_192,
    ),
    "win32-arm64": asset(
      "win32-arm64",
      BUILD_1_5_31,
      "e9f3d0af2140893a09ce23d8d636b40ce84602fdd8dae3a678f3322a5639ab7d9add53beb5d0e9b864cd78b1ef77135635992ec8f380d022053d8899363db2b6",
      289_599_216,
      undefined,
    ),
    "win32-x64": asset(
      "win32-x64",
      BUILD_1_5_31,
      "3908c615d207cade5a119d94c91dfd00de7e23013fffa5fc7892911991de0fe9a24bd4b0a68a191fdf0cc510d44eb03dfd1ddd801973ee62bc5218986782a65f",
      308_200_680,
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
 * `agy acp` for one instance's profile. The CLI joins `--app-data-dir` beneath
 * `--gemini-dir` with Go's `filepath.Join` without resolving symlinks. Plain
 * launches pass the bare folder name. Overlay sessions pass a relative path
 * back to `<profileDir>/antigravity-acp` so saved media and artifact paths stay
 * valid after the ephemeral overlay dir is removed.
 */
export function antigravityLaunchArgs(
  profileDir: string,
  appDataDir: string = ANTIGRAVITY_APP_DATA_DIR,
): ReadonlyArray<string> {
  return ["acp", "--gemini-dir", profileDir, "--app-data-dir", appDataDir];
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
