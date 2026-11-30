// @effect-diagnostics nodeBuiltinImport:off
import * as OS from "node:os";
import fsPromises from "node:fs/promises";
import type * as Path from "effect/Path";

export const WINDOWS_KNOWN_HOME_FOLDER_NAMES = [
  "Desktop",
  "Documents",
  "Downloads",
  "Pictures",
  "Music",
  "Videos",
] as const;

const WINDOWS_KNOWN_HOME_FOLDER_NAME_BY_LOWERCASE = new Map(
  WINDOWS_KNOWN_HOME_FOLDER_NAMES.map((name) => [name.toLowerCase(), name]),
);

export type WindowsKnownHomeFolderName = (typeof WINDOWS_KNOWN_HOME_FOLDER_NAMES)[number];

export interface HomePathOptions {
  readonly directoryExists?: (path: string) => Promise<boolean>;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDirectory?: string;
  readonly platform?: NodeJS.Platform;
}

async function defaultDirectoryExists(path: string): Promise<boolean> {
  try {
    const stat = await fsPromises.stat(path);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

function uniquePaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const candidate of paths) {
    const normalizedPath = candidate.toLowerCase();
    if (seen.has(normalizedPath)) {
      continue;
    }
    seen.add(normalizedPath);
    unique.push(candidate);
  }
  return unique;
}

function parseHomeRelativeSegments(input: string, platform: NodeJS.Platform): string[] | null {
  if (input === "~") {
    return [];
  }
  if (platform === "win32") {
    if (input.startsWith("~/") || input.startsWith("~\\")) {
      return input
        .slice(2)
        .split(/[\\/]+/)
        .filter((segment) => segment.length > 0);
    }
    return null;
  }
  if (input.startsWith("~/")) {
    return input
      .slice(2)
      .split(/\/+/)
      .filter((segment) => segment.length > 0);
  }
  return null;
}

function canonicalWindowsKnownHomeFolderName(input: string): WindowsKnownHomeFolderName | null {
  return WINDOWS_KNOWN_HOME_FOLDER_NAME_BY_LOWERCASE.get(input.toLowerCase()) ?? null;
}

function oneDriveBasePaths(
  homeDirectory: string,
  env: NodeJS.ProcessEnv,
  path: Pick<Path.Path, "join" | "resolve">,
): string[] {
  return uniquePaths(
    [
      env.OneDrive,
      env.OneDriveConsumer,
      env.OneDriveCommercial,
      path.join(homeDirectory, "OneDrive"),
    ]
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      .map((value) => path.resolve(value)),
  );
}

function windowsKnownHomeFolderCandidates(
  folderName: WindowsKnownHomeFolderName,
  path: Pick<Path.Path, "join" | "resolve">,
  options: HomePathOptions = {},
): string[] {
  const homeDirectory = path.resolve(options.homeDirectory ?? OS.homedir());
  const env = options.env ?? process.env;
  const homeCandidate = path.join(homeDirectory, folderName);
  const oneDriveCandidates = oneDriveBasePaths(homeDirectory, env, path).map((basePath) =>
    path.join(basePath, folderName),
  );

  if (folderName === "Desktop" || folderName === "Documents" || folderName === "Pictures") {
    return uniquePaths([...oneDriveCandidates, homeCandidate]);
  }

  return uniquePaths([homeCandidate, ...oneDriveCandidates]);
}

export async function resolveWindowsKnownHomeFolder(
  folderName: string,
  path: Pick<Path.Path, "join" | "resolve">,
  options: HomePathOptions = {},
): Promise<string | null> {
  if ((options.platform ?? process.platform) !== "win32") {
    return null;
  }

  const canonicalFolderName = canonicalWindowsKnownHomeFolderName(folderName);
  if (!canonicalFolderName) {
    return null;
  }

  const directoryExists = options.directoryExists ?? defaultDirectoryExists;
  for (const candidate of windowsKnownHomeFolderCandidates(canonicalFolderName, path, options)) {
    if (await directoryExists(candidate)) {
      return candidate;
    }
  }

  return null;
}

/**
 * Expands `~`, `~/...`, and `~\...` against the host home directory, resolving
 * OneDrive-redirected Windows known folders (Desktop, Documents, Pictures) so
 * browsing and workspace creation agree on the target directory.
 */
export async function expandHomePath(
  input: string,
  path: Pick<Path.Path, "join" | "resolve">,
  options: HomePathOptions = {},
): Promise<string> {
  const platform = options.platform ?? process.platform;
  const homeSegments = parseHomeRelativeSegments(input, platform);
  if (homeSegments === null) {
    return input;
  }

  const homeDirectory = path.resolve(options.homeDirectory ?? OS.homedir());
  if (homeSegments.length === 0) {
    return homeDirectory;
  }

  const [firstSegment, ...remainingSegments] = homeSegments;
  const knownHomeFolderPath = firstSegment
    ? await resolveWindowsKnownHomeFolder(firstSegment, path, {
        ...options,
        homeDirectory,
      })
    : null;

  if (knownHomeFolderPath) {
    return path.join(knownHomeFolderPath, ...remainingSegments);
  }

  return path.join(homeDirectory, ...homeSegments);
}
