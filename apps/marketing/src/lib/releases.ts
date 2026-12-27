import { compareVersions } from "./changelog";
import type { CpuArch, Device } from "./platform";

const REPO = "Threadlines/threadlines";

const LATEST_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
const RELEASE_DOWNLOAD_BASE = `https://github.com/${REPO}/releases/download`;
const CACHE_KEY = "threadlines-latest-stable-release-v3";

export interface ReleaseAsset {
  name: string;
  browser_download_url: string;
  size: number;
}

export interface Release {
  tag_name: string;
  html_url: string;
  assets: ReleaseAsset[];
}

function isRelease(value: unknown): value is Release {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as Release).assets) &&
    typeof (value as Release).tag_name === "string"
  );
}

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!response.ok) throw new Error(`GitHub API ${response.status}`);
  return response.json();
}

function bareVersion(tagOrVersion: string): string {
  return tagOrVersion.replace(/^v/i, "");
}

export function isReleaseAtLeast(tagOrVersion: string, minVersion: string | undefined): boolean {
  if (!minVersion) return true;
  return compareVersions(bareVersion(tagOrVersion), bareVersion(minVersion)) >= 0;
}

export async function fetchLatestRelease(minVersion?: string): Promise<Release> {
  const cached = sessionStorage.getItem(CACHE_KEY);
  if (cached) {
    const parsed: unknown = JSON.parse(cached);
    if (isRelease(parsed) && isReleaseAtLeast(parsed.tag_name, minVersion)) return parsed;
  }

  const data = await fetchJson(LATEST_URL);

  if (!isRelease(data)) throw new Error("No release available");

  sessionStorage.setItem(CACHE_KEY, JSON.stringify(data));
  return data;
}

export interface InstallerSet {
  macArm?: ReleaseAsset;
  macX64?: ReleaseAsset;
  winX64?: ReleaseAsset;
  winArm?: ReleaseAsset;
  linuxX64?: ReleaseAsset;
}

export type InstallerSlot = keyof InstallerSet;

/**
 * Direct installer links for a published stable version, matching docs/release.md.
 * Renders real links in initial HTML before the browser fetches live sizes from GitHub.
 */
export function stableInstallers(version: string): InstallerSet {
  const tag = version.startsWith("v") ? version : `v${version}`;
  const bare = tag.slice(1);
  const asset = (name: string): ReleaseAsset => ({
    name,
    browser_download_url: `${RELEASE_DOWNLOAD_BASE}/${tag}/${name}`,
    size: 0,
  });
  return {
    macArm: asset(`Threadlines-${bare}-mac-arm64.dmg`),
    macX64: asset(`Threadlines-${bare}-mac-x64.dmg`),
    winX64: asset(`Threadlines-${bare}-win-x64.exe`),
    linuxX64: asset(`Threadlines-${bare}-linux-x86_64.AppImage`),
  };
}

export function installerSlotFor(
  installers: InstallerSet,
  asset: ReleaseAsset | undefined,
): InstallerSlot | undefined {
  if (!asset) return undefined;
  for (const slot of ["macArm", "macX64", "winX64", "winArm", "linuxX64"] as const) {
    if (installers[slot] === asset) return slot;
  }
  return undefined;
}

export function classifyAssets(assets: ReadonlyArray<ReleaseAsset>): InstallerSet {
  const set: InstallerSet = {};
  for (const asset of assets) {
    const name = asset.name.toLowerCase();
    if (name.endsWith(".dmg")) {
      if (name.includes("arm64")) set.macArm ??= asset;
      else if (name.includes("x64") || name.includes("x86_64")) set.macX64 ??= asset;
    } else if (name.endsWith(".exe") && !name.includes("blockmap")) {
      if (name.includes("arm64")) set.winArm ??= asset;
      else if (name.includes("x64")) set.winX64 ??= asset;
    } else if (name.endsWith(".appimage")) {
      if (name.includes("x86_64") || name.includes("x64")) set.linuxX64 ??= asset;
    }
  }
  return set;
}

export function hasAnyInstaller(installers: InstallerSet): boolean {
  return Object.values(installers).some(Boolean);
}

// The installer a visitor can be handed without asking. Undefined when they
// have to choose (a Mac or Linux machine whose chip the browser won't reveal),
// when their CPU isn't packaged (ARM Linux), or when they can't install here.
export function pickInstaller(
  installers: InstallerSet,
  device: Device,
  arch: CpuArch | undefined,
): ReleaseAsset | undefined {
  switch (device) {
    case "windows":
      return installers.winX64 ?? installers.winArm;
    case "linux":
      return arch === "x64" ? installers.linuxX64 : undefined;
    case "mac":
      return arch === "arm64" ? installers.macArm : arch === "x64" ? installers.macX64 : undefined;
    default:
      return undefined;
  }
}

/** From this release on, the AppImage brings the FUSE that opens it. */
const FIRST_WITHOUT_FUSE2 = "0.15.3";

/** Whether this release's AppImage opens on Ubuntu 24.04 and later without installing libfuse2. */
export function opensWithoutFuse2(tagOrVersion: string): boolean {
  return isReleaseAtLeast(tagOrVersion, FIRST_WITHOUT_FUSE2);
}

/**
 * The installer a button can link to directly, away from /download. Undefined where
 * `pickInstaller` has none, and for a Linux release that needs the extra step /download explains.
 */
export function pickDirectInstaller(
  installers: InstallerSet,
  tagOrVersion: string,
  device: Device,
  arch: CpuArch | undefined,
): ReleaseAsset | undefined {
  if (device === "linux" && !opensWithoutFuse2(tagOrVersion)) return undefined;
  return pickInstaller(installers, device, arch);
}

export function formatAssetSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
}
