import type {
  GitCommitHookFailure,
  GitCommitIdentityMissing,
  GitPushNonFastForwardFailure,
  GitRemoteAuthFailure,
  NewWorktreeBaseSettings,
  VcsRef,
  SourceControlProviderInfo,
  VcsStatusLocalResult,
  VcsStatusRemoteResult,
  VcsStatusResult,
  VcsStatusStreamEvent,
} from "@threadlines/contracts";
import { randomUUIDv4 } from "./uuid.ts";
import * as Effect from "effect/Effect";
import {
  canonicalSourceControlHost,
  detectSourceControlProviderFromRemoteUrl,
} from "./sourceControl.ts";
import { trimMatchingCharacters, trimMatchingCharactersEnd } from "./String.ts";

export const WORKTREE_BRANCH_PREFIX = "threadlines";
const LEGACY_WORKTREE_BRANCH_PREFIXES = ["t3code"] as const;
// 8 hex from a client's own pick; 16 from a token the server derives from a
// setup's key, long enough that two setups never share one.
const TEMP_WORKTREE_BRANCH_PATTERNS = [
  WORKTREE_BRANCH_PREFIX,
  ...LEGACY_WORKTREE_BRANCH_PREFIXES,
].map((prefix) => new RegExp(`^${prefix}\\/(?:[0-9a-f]{8}|[0-9a-f]{16})$`));

const isSlash = (character: string) => character === "/";

function stripGitSuffix(value: string): string {
  return value.toLowerCase().endsWith(".git") ? value.slice(0, -4) : value;
}

/**
 * Sanitize an arbitrary string into a valid, lowercase git refName fragment.
 * Strips quotes, collapses separators, limits to 64 chars.
 */
export function sanitizeBranchFragment(raw: string): string {
  const isOuterSeparator = (character: string) =>
    character === "." ||
    character === "/" ||
    character === "_" ||
    character === "-" ||
    /\s/u.test(character);
  const normalized = trimMatchingCharacters(
    [...raw.trim().toLowerCase()]
      .filter((character) => !["'", '"', "`"].includes(character))
      .join(""),
    isOuterSeparator,
  );

  const characters: string[] = [];
  for (const character of normalized) {
    const sanitized = /[a-z0-9/_-]/u.test(character) ? character : "-";
    const previous = characters.at(-1);
    if ((sanitized === "/" || sanitized === "-") && previous === sanitized) continue;
    characters.push(sanitized);
  }
  const branchFragment = trimMatchingCharacters(
    characters.join(""),
    (character) => character === "." || character === "/" || character === "_" || character === "-",
  ).slice(0, 64);
  const boundedFragment = trimMatchingCharacters(
    branchFragment,
    (character) => character === "." || character === "/" || character === "_" || character === "-",
  );

  return boundedFragment.length > 0 ? boundedFragment : "update";
}

/**
 * Sanitize a string into a `feature/…` refName name.
 * Preserves an existing `feature/` prefix or slash-separated namespace.
 */
export function sanitizeFeatureBranchName(raw: string): string {
  const sanitized = sanitizeBranchFragment(raw);
  if (sanitized.includes("/")) {
    return sanitized.startsWith("feature/") ? sanitized : `feature/${sanitized}`;
  }
  return `feature/${sanitized}`;
}

const AUTO_FEATURE_BRANCH_FALLBACK = "feature/update";

/**
 * Sanitize an optional user-configured branch prefix (e.g. `will/` or
 * `team/will`) into a safe slash-separated git ref prefix without leading or
 * trailing slashes. Returns `""` when empty or invalid.
 */
export function normalizeBranchPrefix(raw: string | null | undefined): string {
  if (!raw) return "";
  const trimmed = raw
    .trim()
    .replace(/^refs\/heads\//iu, "")
    .replaceAll("\\", "/");
  if (trimmed.length === 0) return "";
  const isOuterSeparator = (character: string) =>
    character === "." || character === "/" || character === "_" || character === "-";
  const segments: string[] = [];
  for (const part of trimmed.split("/")) {
    const cleanedChars: string[] = [];
    for (const character of part.trim().toLowerCase()) {
      if (character === "'" || character === '"' || character === "`") continue;
      const sanitized = /[a-z0-9._-]/u.test(character) ? character : "-";
      const previous = cleanedChars.at(-1);
      if (sanitized === "-" && previous === "-") continue;
      if (sanitized === "." && previous === ".") continue;
      cleanedChars.push(sanitized);
    }
    let segment = trimMatchingCharacters(cleanedChars.join(""), isOuterSeparator);
    while (segment.endsWith(".lock")) {
      segment = trimMatchingCharacters(segment.slice(0, -".lock".length), isOuterSeparator);
    }
    if (segment.length > 0) {
      segments.push(segment);
    }
  }
  const joined = segments.join("/").slice(0, 48);
  return trimMatchingCharacters(joined, isOuterSeparator);
}

export type CustomBinaryPathPlatform = "posix" | "windows" | "any";

function validateCustomVcsBinaryPath(input: {
  readonly raw: string | null | undefined;
  readonly defaultCommand: "git" | "jj";
  readonly label: "Git" | "Jujutsu";
  readonly examplePosix: string;
  readonly exampleWindows: string;
  readonly platform: CustomBinaryPathPlatform;
}): string | null {
  const trimmed = input.raw?.trim() ?? "";
  if (trimmed.length === 0 || trimmed === input.defaultCommand) {
    return null;
  }
  if (trimmed.includes("\0")) {
    return `${input.label} binary path contains invalid characters.`;
  }
  const isPosixAbsolute = trimmed.startsWith("/");
  const isWindowsDriveAbsolute = /^[a-zA-Z]:[\\/]/u.test(trimmed);
  const isWindowsUncAbsolute = /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/u.test(trimmed);
  if (input.platform === "posix") {
    if (isPosixAbsolute) {
      return null;
    }
    return `${input.label} binary path must be an absolute path (for example ${input.examplePosix}), or leave blank to use ${input.defaultCommand} from PATH.`;
  }
  if (input.platform === "windows") {
    if (isWindowsDriveAbsolute || isWindowsUncAbsolute) {
      return null;
    }
    return `${input.label} binary path must be an absolute Windows path (for example ${input.exampleWindows}), or leave blank to use ${input.defaultCommand} from PATH.`;
  }
  if (isPosixAbsolute || isWindowsDriveAbsolute || isWindowsUncAbsolute) {
    return null;
  }
  return `${input.label} binary path must be an absolute path (for example ${input.examplePosix}), or leave blank to use ${input.defaultCommand} from PATH.`;
}

/**
 * Validate an optional custom `gitBinaryPath` setting. Returns `null` when
 * blank, bare `"git"`, or an absolute path for `platform`; returns a
 * user-facing error message for relative or wrong-OS paths so a checked-out
 * repository can never supply the server's Git executable.
 */
export function validateCustomGitBinaryPath(
  raw: string | null | undefined,
  platform: CustomBinaryPathPlatform = "any",
): string | null {
  return validateCustomVcsBinaryPath({
    raw,
    defaultCommand: "git",
    label: "Git",
    examplePosix: "/opt/homebrew/bin/git",
    exampleWindows: "C:\\Program Files\\Git\\cmd\\git.exe",
    platform,
  });
}

/**
 * Validate an optional custom `jjBinaryPath` setting. Returns `null` when
 * blank, bare `"jj"`, or an absolute path for `platform`; returns a
 * user-facing error message for relative or wrong-OS paths so a checked-out
 * repository can never supply the server's Jujutsu executable.
 */
export function validateCustomJjBinaryPath(
  raw: string | null | undefined,
  platform: CustomBinaryPathPlatform = "any",
): string | null {
  return validateCustomVcsBinaryPath({
    raw,
    defaultCommand: "jj",
    label: "Jujutsu",
    examplePosix: "/opt/homebrew/bin/jj",
    exampleWindows: "C:\\Users\\you\\AppData\\Local\\Programs\\jj\\jj.exe",
    platform,
  });
}

export type WorktreesDirectoryPlatform = "posix" | "windows" | "any";

/**
 * Validate an optional custom `worktreesDirectory` setting for the target
 * server platform. Returns `null` when blank (default `~/.threadlines/worktrees`)
 * or a safe absolute/home-relative subfolder path; returns a user-facing error
 * string otherwise.
 */
export function validateWorktreesDirectory(
  raw: string | null | undefined,
  platform: WorktreesDirectoryPlatform = "any",
): string | null {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.includes("\0")) {
    return "Worktrees directory contains invalid characters.";
  }
  if (/^~[^/\\]/u.test(trimmed)) {
    return "Use ~/ followed by a folder name, or an absolute path.";
  }
  if (trimmed === "~" || trimmed === "~/" || trimmed === "~\\") {
    return "Choose a subfolder inside your home directory, such as ~/worktrees.";
  }

  let remainder: string | null = null;
  if (trimmed.startsWith("~/")) {
    remainder = trimmed.slice(2);
  } else if (trimmed.startsWith("~\\")) {
    if (platform === "posix") {
      return "Use forward slashes on macOS and Linux, such as ~/worktrees.";
    }
    remainder = trimmed.slice(2);
  } else if (trimmed.startsWith("/")) {
    if (platform === "windows") {
      return "Worktrees directory must be an absolute Windows path (for example C:\\worktrees) or start with ~/.";
    }
    remainder = trimmed.replace(/^\/+/u, "");
  } else if (/^[a-zA-Z]:[\\/]/u.test(trimmed)) {
    if (platform === "posix") {
      return "Worktrees directory must be a POSIX absolute path (for example /Users/you/worktrees) or start with ~/.";
    }
    remainder = trimmed.slice(3);
  } else if (/^\\\\[^\\]+\\[^\\]+/u.test(trimmed)) {
    if (platform === "posix") {
      return "Worktrees directory must be a POSIX absolute path (for example /Users/you/worktrees) or start with ~/.";
    }
    const uncRemainder = trimmed.replace(/^\\\\[^\\]+\\[^\\]+/u, "").replace(/^[\\/]+/u, "");
    remainder = uncRemainder;
  } else {
    return platform === "windows"
      ? "Worktrees directory must be an absolute path (for example C:\\worktrees or ~/worktrees), or leave blank for the default."
      : "Worktrees directory must be an absolute path (for example ~/worktrees or /Users/you/worktrees), or leave blank for the default.";
  }

  const segments = remainder.split(/[\\/]+/u).filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    return "Choose a subfolder rather than a filesystem root or share root.";
  }
  if (segments.some((segment) => segment === "." || segment === "..")) {
    return "Worktrees directory cannot contain relative '.' or '..' segments.";
  }
  if (segments.some((segment) => segment.toLowerCase() === ".git")) {
    return "Worktrees directory cannot point inside a .git folder.";
  }
  if (segments.some((segment) => segment.toLowerCase() === ".jj")) {
    return "Worktrees directory cannot point inside a .jj folder.";
  }
  return null;
}

/**
 * Resolve a unique auto-created feature branch name that doesn't collide with
 * any existing branch (including Git directory/file ref conflicts such as
 * `team` vs `team/add-login`). Uses `branchPrefix` when configured (for example
 * `will/add-login`), otherwise defaults to `feature/…`. Appends a numeric
 * suffix when needed.
 */
export function resolveAutoFeatureBranchName(
  existingBranchNames: readonly string[],
  preferredBranch?: string,
  branchPrefix?: string | null,
): string {
  const preferred = preferredBranch?.trim();
  const prefix = normalizeBranchPrefix(branchPrefix);
  const existingNames = new Set(existingBranchNames.map((refName) => refName.toLowerCase()));
  const hasRefConflict = (candidate: string): boolean => {
    const normalized = candidate.toLowerCase();
    if (existingNames.has(normalized)) {
      return true;
    }
    for (const existing of existingNames) {
      if (normalized.startsWith(`${existing}/`) || existing.startsWith(`${normalized}/`)) {
        return true;
      }
    }
    return false;
  };
  const hasAncestorBranchConflict = (candidate: string): boolean => {
    const normalized = candidate.toLowerCase();
    for (const existing of existingNames) {
      if (normalized.startsWith(`${existing}/`)) {
        return true;
      }
    }
    return false;
  };

  let resolvedBase: string;
  if (prefix.length > 0) {
    const rawFragment = sanitizeBranchFragment(
      preferred && preferred.length > 0 ? preferred : "update",
    );
    if (rawFragment === prefix || rawFragment.startsWith(`${prefix}/`)) {
      resolvedBase = rawFragment;
    } else if (rawFragment.startsWith("feature/") && prefix !== "feature") {
      resolvedBase = `${prefix}/${rawFragment.slice("feature/".length) || "update"}`;
    } else {
      resolvedBase = `${prefix}/${rawFragment}`;
    }
  } else {
    resolvedBase = sanitizeFeatureBranchName(
      preferred && preferred.length > 0 ? preferred : AUTO_FEATURE_BRANCH_FALLBACK,
    );
  }

  // If an existing branch occupies a directory prefix of `resolvedBase` (for
  // example branch `team` exists and prefix is `team/`), appending `-2` still
  // stays under `team/` and fails Git ref creation. Flatten slashes to `-`.
  if (hasAncestorBranchConflict(resolvedBase)) {
    resolvedBase = resolvedBase.replaceAll("/", "-");
  }

  if (!hasRefConflict(resolvedBase)) {
    return resolvedBase;
  }

  let suffix = 2;
  while (hasRefConflict(`${resolvedBase}-${suffix}`)) {
    suffix += 1;
  }

  return `${resolvedBase}-${suffix}`;
}

/**
 * Strip the remote prefix from a remote ref such as `origin/feature/demo`.
 */
export function deriveLocalBranchNameFromRemoteRef(branchName: string): string {
  const firstSeparatorIndex = branchName.indexOf("/");
  if (firstSeparatorIndex <= 0 || firstSeparatorIndex === branchName.length - 1) {
    return branchName;
  }
  return branchName.slice(firstSeparatorIndex + 1);
}

export function buildTemporaryWorktreeBranchName(): string {
  const token = Effect.runSync(randomUUIDv4).replace(/-/g, "").slice(0, 8).toLowerCase();
  return `${WORKTREE_BRANCH_PREFIX}/${token}`;
}

export function isTemporaryWorktreeBranch(refName: string): boolean {
  const normalizedRefName = refName.trim().toLowerCase();
  return TEMP_WORKTREE_BRANCH_PATTERNS.some((pattern) => pattern.test(normalizedRefName));
}

/**
 * Folder name for a worktree created without an explicit path. A placeholder
 * branch gives just its token (`7508bb23`): the branch is renamed after the
 * first message, but the folder never moves, so the placeholder's prefix would
 * outlive it on disk.
 */
export function worktreeFolderNameForBranch(refName: string): string {
  if (isTemporaryWorktreeBranch(refName)) {
    return refName.trim().toLowerCase().split("/").at(-1) ?? refName;
  }
  return refName.replace(/\//g, "-");
}

/**
 * The kinds of work a generated thread branch name starts with, in the order
 * the naming prompt lists them. `chore` covers anything the others don't.
 */
export const WORK_BRANCH_KINDS = [
  { kind: "feat", description: "new feature or behavior" },
  { kind: "fix", description: "bug fix" },
  { kind: "docs", description: "documentation only" },
  { kind: "refactor", description: "restructuring without changing behavior" },
  { kind: "perf", description: "performance" },
  { kind: "test", description: "tests only" },
  { kind: "chore", description: "anything else" },
] as const;
type WorkBranchKind = (typeof WORK_BRANCH_KINDS)[number]["kind"];

const WORK_BRANCH_KIND_ALIASES: ReadonlyMap<string, WorkBranchKind> = new Map([
  ["feature", "feat"],
  ["features", "feat"],
  ["bug", "fix"],
  ["bugfix", "fix"],
  ["hotfix", "fix"],
  ["doc", "docs"],
  ["refactoring", "refactor"],
  ["performance", "perf"],
  ["tests", "test"],
]);

function resolveWorkBranchKind(segment: string): WorkBranchKind | null {
  return (
    WORK_BRANCH_KINDS.find((entry) => entry.kind === segment)?.kind ??
    WORK_BRANCH_KIND_ALIASES.get(segment) ??
    null
  );
}

/**
 * Normalize a model-suggested branch name into `<kind>/<description>`, e.g.
 * `Bugfix/Login Timeout` becomes `fix/login-timeout`. A missing or unknown
 * kind becomes `chore`, and the description is kept to one path segment.
 * Prepends `branchPrefix` when non-empty and not already present.
 */
export function buildWorkBranchName(raw: string, branchPrefix?: string | null): string {
  const [head = "", ...rest] = sanitizeBranchFragment(raw.trim().replace(/^refs\/heads\//i, ""))
    .split("/")
    .filter((segment) => segment.length > 0);
  const kind = resolveWorkBranchKind(head);
  const base =
    kind !== null
      ? `${kind}/${rest.join("-") || "update"}`
      : `chore/${[head, ...rest].join("-") || "update"}`;
  const prefix = normalizeBranchPrefix(branchPrefix);
  if (prefix.length === 0 || base === prefix || base.startsWith(`${prefix}/`)) {
    return base;
  }
  return `${prefix}/${base}`;
}

function parseAzureDevOpsSshSegments(
  host: string,
  repositoryPath: string,
): { readonly organization: string; readonly project: string; readonly repository: string } | null {
  if (host !== "ssh.dev.azure.com" && host !== "vs-ssh.visualstudio.com") {
    return null;
  }
  const segments = repositoryPath.split("/").filter((segment) => segment.length > 0);
  if (segments.length !== 4 || segments[0]?.toLowerCase() !== "v3") {
    return null;
  }
  const [, organization, project, repository] = segments;
  return organization && project && repository ? { organization, project, repository } : null;
}

function parseAzureDevOpsHttpsSegments(
  host: string,
  repositoryPath: string,
): { readonly organization: string; readonly project: string; readonly repository: string } | null {
  if (host !== "dev.azure.com") {
    return null;
  }
  const segments = repositoryPath.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 4 && segments[2]?.toLowerCase() === "_git") {
    const [organization, project, , repository] = segments;
    return organization && project && repository ? { organization, project, repository } : null;
  }
  if (segments.length === 3 && segments[1]?.toLowerCase() === "_git") {
    const [organization, , repository] = segments;
    return organization && repository ? { organization, project: repository, repository } : null;
  }
  return null;
}

function normalizeHostAndRepositoryPath(host: string, repositoryPath: string): string {
  const azureSsh = parseAzureDevOpsSshSegments(host, repositoryPath);
  if (azureSsh) {
    return `dev.azure.com/${azureSsh.organization}/${azureSsh.project}/_git/${azureSsh.repository}`;
  }
  const azureHttps = parseAzureDevOpsHttpsSegments(host, repositoryPath);
  if (azureHttps) {
    return `dev.azure.com/${azureHttps.organization}/${azureHttps.project}/_git/${azureHttps.repository}`;
  }
  if (host === "altssh.bitbucket.org") {
    return `bitbucket.org/${repositoryPath}`;
  }
  return `${host}/${repositoryPath}`;
}

/**
 * Normalize a git remote URL into a stable comparison key: `host/path`,
 * lowercased, without `.git`, credentials or a port, so the SSH and HTTPS
 * forms of one repository match. Credentials never reach the key, whatever
 * the URL's shape.
 */
export function normalizeGitRemoteUrl(value: string): string {
  const normalized = stripGitSuffix(trimMatchingCharactersEnd(value.trim(), isSlash)).toLowerCase();

  if (/^(?:ssh|https?|git):\/\//i.test(normalized)) {
    try {
      const url = new URL(normalized);
      const repositoryPath = url.pathname
        .split("/")
        .filter((segment) => segment.length > 0)
        .join("/");
      if (url.hostname && repositoryPath.length > 0) {
        return normalizeHostAndRepositoryPath(url.hostname, repositoryPath);
      }
    } catch {
      // Not a URL after all: fall through, without its credentials.
    }
    return normalized.replace(/^([a-z+]+:\/\/)[^/]*@/, "$1");
  }

  // scp-style `user@host:path`, whatever the user's name, one path part or more.
  const scpStyleHostAndPath = /^[^@\s/:]+@([^:/\s]+):\/?([^/\s]+(?:\/[^/\s]+)*)$/i.exec(normalized);
  if (scpStyleHostAndPath?.[1] && scpStyleHostAndPath[2]) {
    return normalizeHostAndRepositoryPath(scpStyleHostAndPath[1], scpStyleHostAndPath[2]);
  }

  return normalized;
}

const GIT_SIZE_UNITS: Record<string, number> = {
  bytes: 1,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
};

const gitSize = (amount: string, unit: string) => {
  const value = Number(amount);
  const scale = GIT_SIZE_UNITS[unit.toLowerCase()];
  return Number.isFinite(value) && scale !== undefined ? Math.round(value * scale) : null;
};

/**
 * What a clone's "Receiving objects" line says it has transferred: the part
 * after the counts, "286.46 MiB | 19.23 MiB/s". Null when it says no amount.
 */
export function parseGitTransferProgress(
  detail: string | null,
): { readonly receivedBytes: number; readonly bytesPerSecond: number | null } | null {
  const match =
    /^([\d.]+)\s*(bytes|KiB|MiB|GiB)\b(?:\s*\|\s*([\d.]+)\s*(bytes|KiB|MiB|GiB)\/s)?/i.exec(
      detail?.trim() ?? "",
    );
  if (match === null) return null;
  const receivedBytes = gitSize(match[1]!, match[2]!);
  if (receivedBytes === null) return null;
  const bytesPerSecond =
    match[3] !== undefined && match[4] !== undefined ? gitSize(match[3], match[4]) : null;
  return { receivedBytes, bytesPerSecond };
}

export type GitRemoteProtocol = "ssh" | "https" | "other";

const SCP_REMOTE = /^([^@\s/:]+)@([^:/\s]+):(?!\/\/)(.+)$/;

/** How a remote URL is reached: SSH (`ssh://` or scp-style), HTTPS, or anything else. */
export function gitRemoteProtocol(url: string): GitRemoteProtocol {
  const trimmed = url.trim();
  if (/^ssh:\/\//i.test(trimmed) || SCP_REMOTE.test(trimmed)) return "ssh";
  if (/^https?:\/\//i.test(trimmed)) return "https";
  return "other";
}

/**
 * A remote URL with what could be a secret taken out: all of an HTTP(S)
 * URL's user part (tokens hide there), an `ssh://` URL's password. The SSH
 * user (`git@`) stays: it names the account, it isn't a secret.
 */
export function stripGitRemoteCredentials(url: string): string {
  const trimmed = url.trim();
  // A password may hold "@": the user part runs to the last "@" before the path.
  if (/^(?:https?|git):\/\//i.test(trimmed)) {
    return trimmed.replace(/^([a-z+]+:\/\/)[^/]*@/i, "$1");
  }
  if (/^ssh:\/\//i.test(trimmed)) {
    return trimmed.replace(/^(ssh:\/\/[^:@/]+):[^/]*@/i, "$1@");
  }
  return trimmed;
}

/**
 * The same repository over the other protocol, or null when there's no plain
 * equivalent (a custom port, a local path, another scheme). SSH comes out
 * scp-style as `git@host:path`; HTTPS as `https://host/path`.
 */
export function convertGitRemoteUrl(url: string, to: "ssh" | "https"): string | null {
  const trimmed = stripGitRemoteCredentials(url);
  const from = gitRemoteProtocol(trimmed);
  if (from === "other") return null;
  if (from === to) return trimmed;
  if (from === "ssh") {
    const scp = SCP_REMOTE.exec(trimmed);
    if (scp?.[2] && scp[3]) {
      const host = scp[2].toLowerCase();
      const path = scp[3].replace(/^\//, "");
      if (host === "ssh.dev.azure.com" || host === "vs-ssh.visualstudio.com") {
        const azure = parseAzureDevOpsSshSegments(host, stripGitSuffix(path));
        return azure
          ? `https://dev.azure.com/${azure.organization}/${azure.project}/_git/${azure.repository}`
          : null;
      }
      if (host === "altssh.bitbucket.org") {
        return `https://bitbucket.org/${path}`;
      }
      return `https://${scp[2]}/${path}`;
    }
    try {
      const parsed = new URL(trimmed);
      if (!parsed.hostname) return null;
      const host = parsed.hostname.toLowerCase();
      if (host === "altssh.bitbucket.org" && (parsed.port === "" || parsed.port === "443")) {
        return `https://bitbucket.org${parsed.pathname}`;
      }
      if (parsed.port !== "") return null;
      if (host === "ssh.dev.azure.com" || host === "vs-ssh.visualstudio.com") {
        const azure = parseAzureDevOpsSshSegments(
          host,
          stripGitSuffix(parsed.pathname.replace(/^\//, "")),
        );
        return azure
          ? `https://dev.azure.com/${azure.organization}/${azure.project}/_git/${azure.repository}`
          : null;
      }
      return `https://${parsed.hostname}${parsed.pathname}`;
    } catch {
      return null;
    }
  }
  try {
    const parsed = new URL(trimmed);
    const path = parsed.pathname.replace(/^\//, "");
    if (parsed.port !== "" || !parsed.hostname || path.length === 0) return null;
    const host = parsed.hostname.toLowerCase();
    if (host === "dev.azure.com") {
      const azure = parseAzureDevOpsHttpsSegments(host, stripGitSuffix(path));
      return azure
        ? `git@ssh.dev.azure.com:v3/${azure.organization}/${azure.project}/${azure.repository}`
        : null;
    }
    return `git@${parsed.hostname}:${path}`;
  } catch {
    return null;
  }
}

const HTTPS_REMOTE_IN_MESSAGE = /['"](https?:\/\/[^'"]+)['"]/i;

function extractHttpsHostFromMessage(message: string): string | null {
  const raw = HTTPS_REMOTE_IN_MESSAGE.exec(message)?.[1];
  if (!raw) {
    return null;
  }
  try {
    const hostname = new URL(raw).hostname.trim().toLowerCase();
    return hostname.length > 0 ? hostname : null;
  } catch {
    return null;
  }
}

function extractSshHostFromMessage(message: string): string | null {
  const userAtHost = /(?:^|[\s(])(?:[a-z0-9._-]+@)([a-z0-9.-]+):\s*permission denied/i.exec(
    message,
  );
  if (userAtHost?.[1]) {
    return userAtHost[1].toLowerCase();
  }
  const connectToHost = /connect to host ([a-z0-9.-]+)/i.exec(message);
  return connectToHost?.[1] ? connectToHost[1].toLowerCase() : null;
}

/**
 * Classify a git failure message as a remote authentication failure.
 * Matches the stderr git emits when credentials are missing (no terminal to
 * prompt on), rejected, or when SSH access is not set up. Returns null for
 * messages that are not auth-related.
 */
export function classifyGitRemoteAuthFailure(message: string): GitRemoteAuthFailure | null {
  const normalized = message.toLowerCase();

  if (
    /could not read (?:username|password) for ['"]https?:\/\//.test(normalized) ||
    (normalized.includes("terminal prompts disabled") && normalized.includes("http"))
  ) {
    return {
      kind: "https_credentials_unavailable",
      scheme: "https",
      host: extractHttpsHostFromMessage(message),
    };
  }

  if (/authentication failed for ['"]?https?:\/\//.test(normalized)) {
    return {
      kind: "https_credentials_rejected",
      scheme: "https",
      host: extractHttpsHostFromMessage(message),
    };
  }

  if (normalized.includes("permission denied (publickey")) {
    return {
      kind: "ssh_permission_denied",
      scheme: "ssh",
      host: extractSshHostFromMessage(message),
    };
  }

  if (normalized.includes("host key verification failed")) {
    return {
      kind: "ssh_host_key_verification_failed",
      scheme: "ssh",
      host: extractSshHostFromMessage(message),
    };
  }

  return null;
}

/**
 * Extract a remote auth failure from any error shape: prefers the structured
 * `remoteAuth` field the server attaches to GitCommandError, falling back to
 * classifying the error message text.
 */
export function gitRemoteAuthFailureFromError(error: unknown): GitRemoteAuthFailure | null {
  if (typeof error === "object" && error !== null) {
    const remoteAuth = (error as { remoteAuth?: GitRemoteAuthFailure | undefined }).remoteAuth;
    if (remoteAuth !== undefined) {
      return remoteAuth;
    }
  }
  if (error instanceof Error) {
    return classifyGitRemoteAuthFailure(error.message);
  }
  return typeof error === "string" ? classifyGitRemoteAuthFailure(error) : null;
}

export function describeGitRemoteAuthFailure(failure: GitRemoteAuthFailure): string {
  const host = failure.host ?? "the remote host";
  switch (failure.kind) {
    case "https_credentials_unavailable":
      return `Git needs credentials for ${host}, but none are configured for non-interactive use. The repository is private or requires sign-in over HTTPS.`;
    case "https_credentials_rejected":
      return `${host} rejected the stored HTTPS credentials. They may be expired or lack access to this repository.`;
    case "ssh_permission_denied":
      return `${host} rejected the SSH connection (permission denied). No usable SSH key is configured for it.`;
    case "ssh_host_key_verification_failed":
      return `SSH host key verification failed for ${host}. Connect once from a terminal to trust the host, then retry.`;
  }
}

/**
 * GitHub refuses a push that adds or changes a workflow file when the sign-in
 * was never given the `workflow` permission.
 */
export function isGitHubWorkflowPermissionFailure(message: string): boolean {
  return /without [`'"]?workflow[`'"]? scope/iu.test(message);
}

export const GITHUB_WORKFLOW_PERMISSION_REASON =
  "GitHub needs your permission to push GitHub Actions files. Sign out of GitHub and sign in again in Settings, under Source Control, then try again.";

const REPOSITORY_NOT_FOUND_PATTERN =
  /repository not found|repository ['"][^\n'"]*['"] (?:not found|does not exist)|does not appear to be a git repository|project you were looking for could not be found/iu;
const HOST_UNREACHABLE_PATTERN =
  /could not resolve host(?:name)?:? ['"]?([a-z0-9.-]+)|failed to connect to ([a-z0-9.-]+)|connect to host ([a-z0-9.-]+)|connection (?:refused|reset|timed out)|network is unreachable|operation timed out/iu;

export const isGitRepositoryNotFound = (message: string) =>
  REPOSITORY_NOT_FOUND_PATTERN.test(message);

/**
 * Why Git couldn't reach or open a remote repository, in plain words, for a
 * clone or a first push. Null when the message says something else.
 */
export function describeGitRemoteFailure(message: string): string | null {
  const auth = classifyGitRemoteAuthFailure(message);
  if (auth !== null) {
    const host = auth.host ?? "The host";
    // Only GitHub's sign-in in Settings also signs Git itself in.
    const signIn =
      auth.host === "github.com"
        ? "sign in to GitHub in Settings, under Source Control"
        : `sign in to ${auth.host ?? "it"} with Git in a terminal`;
    switch (auth.kind) {
      case "https_credentials_unavailable":
        return `${host} asked for a sign-in, so the repository is private or the address is wrong. Check the address, or ${signIn}, then try again.`;
      case "https_credentials_rejected":
        return `${host} didn't accept the sign-in saved on this computer. Check it, or ${signIn} again, then try again.`;
      case "ssh_permission_denied":
        return `${host} didn't accept an SSH key from this computer. Add this computer's key to your account there, or use HTTPS instead.`;
      case "ssh_host_key_verification_failed":
        return `Git can't confirm over SSH that this is the real ${auth.host ?? "host"}. Connect to it once in a terminal to confirm it, or use HTTPS instead.`;
    }
  }
  if (isGitRepositoryNotFound(message)) {
    return "There is no repository at this address, or your account can't open it. Check the address and your sign-in, then try again.";
  }
  const unreachable = HOST_UNREACHABLE_PATTERN.exec(message);
  if (unreachable !== null) {
    const host = unreachable[1] ?? unreachable[2] ?? unreachable[3];
    return `This computer couldn't reach ${host ?? "the host"}. Check the address and your internet connection, then try again.`;
  }
  return isGitHubWorkflowPermissionFailure(message) ? GITHUB_WORKFLOW_PERMISSION_REASON : null;
}

const FULL_COMMIT_SHA_PATTERN = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/u;

/**
 * Fallback stderr classifier for bypassable Git commit hooks (`pre-commit` and
 * `commit-msg`) when Trace2 hook exit telemetry is unavailable. Never matches
 * `prepare-commit-msg`, GPG signing errors, or generic commit failures.
 */
export function classifyGitCommitHookFailure(message: string): "pre-commit" | "commit-msg" | null {
  const normalized = message.trim();
  if (normalized.length === 0) {
    return null;
  }
  const lower = normalized.toLowerCase();
  if (
    /\bhusky\s*-\s*commit-msg\s+(?:script|hook)\s+failed\b/u.test(lower) ||
    /(?<![a-z0-9-])commit-msg\s+hook\s+(?:failed|exited|rejected)\b/u.test(lower) ||
    /\.git[\\/]hooks[\\/]commit-msg\b/u.test(lower)
  ) {
    return "commit-msg";
  }
  if (
    /\bhusky\s*-\s*pre-commit\s+(?:script|hook)\s+failed\b/u.test(lower) ||
    /(?<![a-z0-9-])pre-commit\s+hook\s+(?:failed|exited|rejected)\b/u.test(lower) ||
    /\.git[\\/]hooks[\\/]pre-commit\b/u.test(lower) ||
    /\blefthook\b[\s\S]*(?<![a-z0-9-])pre-commit\b/u.test(lower)
  ) {
    return "pre-commit";
  }
  return null;
}

/** The name and email a commit stopped for, as attached by the server on `GitCommandError`. */
export function gitCommitIdentityMissingFromError(error: unknown): GitCommitIdentityMissing | null {
  if (typeof error !== "object" || error === null) return null;
  const raw = (error as { commitIdentityMissing?: unknown }).commitIdentityMissing;
  if (typeof raw !== "object" || raw === null) return null;
  const { name, email } = raw as Record<string, unknown>;
  return {
    name: typeof name === "string" ? name : null,
    email: typeof email === "string" ? email : null,
  };
}

/**
 * Reads structured commit-hook failure details attached by the server on
 * `GitCommandError`. Returns null when absent so the UI never guesses
 * checkout/hook metadata from unstructured error strings.
 */
export function gitCommitHookFailureFromError(error: unknown): GitCommitHookFailure | null {
  if (typeof error !== "object" || error === null) {
    return null;
  }
  const raw = (error as { commitHookFailed?: unknown }).commitHookFailed;
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const candidate = raw as Record<string, unknown>;
  const hookName =
    candidate.hookName === null || typeof candidate.hookName === "string"
      ? candidate.hookName
      : undefined;
  const branch =
    candidate.branch === null || typeof candidate.branch === "string"
      ? candidate.branch
      : undefined;
  if (hookName === undefined || branch === undefined) {
    return null;
  }
  const headSha =
    candidate.headSha === undefined ||
    candidate.headSha === null ||
    (typeof candidate.headSha === "string" && FULL_COMMIT_SHA_PATTERN.test(candidate.headSha))
      ? (candidate.headSha as string | null | undefined)
      : undefined;
  const expectedTreeSha =
    typeof candidate.expectedTreeSha === "string" &&
    FULL_COMMIT_SHA_PATTERN.test(candidate.expectedTreeSha)
      ? candidate.expectedTreeSha
      : undefined;
  const commitMessage =
    typeof candidate.commitMessage === "string" && candidate.commitMessage.trim().length > 0
      ? candidate.commitMessage
      : undefined;
  return {
    hookName,
    branch,
    ...(headSha !== undefined ? { headSha } : {}),
    ...(expectedTreeSha !== undefined ? { expectedTreeSha } : {}),
    ...(commitMessage !== undefined ? { commitMessage } : {}),
  };
}

const GIT_PUSH_REJECTED_MARKER_PATTERN = /\[\s*rejected\s*\]/u;
const GIT_PUSH_NON_FAST_FORWARD_REASONS = [
  "(non-fast-forward)",
  "(fetch first)",
  "(stale info)",
] as const;

function hasGitPushNonFastForwardRejectionLine(lower: string): boolean {
  for (const line of lower.split("\n")) {
    const rejectedMatch = GIT_PUSH_REJECTED_MARKER_PATTERN.exec(line);
    if (rejectedMatch === null) {
      continue;
    }
    const afterRejected = rejectedMatch.index + rejectedMatch[0].length;
    if (
      GIT_PUSH_NON_FAST_FORWARD_REASONS.some((reason) => line.indexOf(reason, afterRejected) !== -1)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true when `git push` stderr reports a non-fast-forward / diverged
 * remote tip rejection. Explicitly excludes authentication, permission,
 * protected-branch, and server hook rejections so those are never treated as
 * force-with-lease candidates.
 */
export function isGitPushNonFastForwardErrorMessage(message: string): boolean {
  const normalized = message.trim();
  if (normalized.length === 0) {
    return false;
  }
  if (classifyGitRemoteAuthFailure(normalized) !== null) {
    return false;
  }
  const lower = normalized.toLowerCase();
  if (
    lower.includes("remote rejected") ||
    lower.includes("protected branch") ||
    lower.includes("gh006") ||
    lower.includes("gh013") ||
    lower.includes("pre-receive hook declined") ||
    lower.includes("hook declined") ||
    lower.includes("permission denied") ||
    lower.includes("denied to ") ||
    lower.includes("authentication failed") ||
    lower.includes("could not read username") ||
    lower.includes("returned error: 403")
  ) {
    return false;
  }
  return (
    hasGitPushNonFastForwardRejectionLine(lower) ||
    lower.includes("updates were rejected because the tip of your current branch is behind") ||
    lower.includes("updates were rejected because the remote contains work that you do not have") ||
    lower.includes("updates were rejected because a pushed branch tip is behind its remote")
  );
}

/**
 * Reads structured non-fast-forward push rejection details attached by the
 * server on `GitCommandError`. Requires valid full commit SHAs and never
 * guesses remote tips from error strings.
 */
export function gitPushNonFastForwardFailureFromError(
  error: unknown,
): GitPushNonFastForwardFailure | null {
  if (typeof error !== "object" || error === null) {
    return null;
  }
  const raw = (error as { pushRejected?: unknown }).pushRejected;
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const candidate = raw as Record<string, unknown>;
  if (
    typeof candidate.branch !== "string" ||
    candidate.branch.trim().length === 0 ||
    typeof candidate.remoteName !== "string" ||
    candidate.remoteName.trim().length === 0 ||
    typeof candidate.remoteBranch !== "string" ||
    candidate.remoteBranch.trim().length === 0 ||
    typeof candidate.remoteRef !== "string" ||
    !candidate.remoteRef.startsWith("refs/heads/") ||
    typeof candidate.remoteDisplayRef !== "string" ||
    candidate.remoteDisplayRef.trim().length === 0 ||
    typeof candidate.pushEndpointHash !== "string" ||
    !FULL_COMMIT_SHA_PATTERN.test(candidate.pushEndpointHash) ||
    typeof candidate.remoteHeadSha !== "string" ||
    !FULL_COMMIT_SHA_PATTERN.test(candidate.remoteHeadSha) ||
    typeof candidate.localHeadSha !== "string" ||
    !FULL_COMMIT_SHA_PATTERN.test(candidate.localHeadSha)
  ) {
    return null;
  }
  return {
    branch: candidate.branch,
    remoteName: candidate.remoteName,
    remoteBranch: candidate.remoteBranch,
    remoteRef: candidate.remoteRef,
    remoteDisplayRef: candidate.remoteDisplayRef,
    pushEndpointHash: candidate.pushEndpointHash,
    remoteHeadSha: candidate.remoteHeadSha,
    localHeadSha: candidate.localHeadSha,
  };
}

export interface GitRemoteEndpoint {
  readonly scheme: "https" | "ssh";
  readonly host: string;
  /** Repository path without a leading slash or `.git` suffix, e.g. `owner/repo`. */
  readonly path: string;
}

function parseUrlRemoteEndpoint(url: string, scheme: "https" | "ssh"): GitRemoteEndpoint | null {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname
      .split("/")
      .filter((segment) => segment.length > 0)
      .join("/")
      .replace(/\.git$/i, "");
    const host = parsed.hostname.trim().toLowerCase();
    return host.length > 0 && path.length > 0 ? { scheme, host, path } : null;
  } catch {
    return null;
  }
}

/**
 * Parse a git remote URL into its transport scheme, host, and repository
 * path. Supports https://, ssh://, and scp-style `user@host:path` remotes;
 * returns null for local paths and other unsupported shapes.
 */
export function parseGitRemoteEndpoint(url: string): GitRemoteEndpoint | null {
  const trimmed = url.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return parseUrlRemoteEndpoint(trimmed, "https");
  }
  if (/^ssh:\/\//i.test(trimmed)) {
    return parseUrlRemoteEndpoint(trimmed, "ssh");
  }
  const scpStyle = /^[a-z0-9._-]+@([a-z0-9.-]+):([^/\s].*)$/i.exec(trimmed);
  if (scpStyle?.[1] && scpStyle[2]) {
    const path = stripGitSuffix(trimMatchingCharactersEnd(scpStyle[2], isSlash));
    return path.length > 0 ? { scheme: "ssh", host: scpStyle[1].toLowerCase(), path } : null;
  }
  return null;
}

export function buildSshRemoteUrl(endpoint: Pick<GitRemoteEndpoint, "host" | "path">): string {
  const host = endpoint.host.toLowerCase();
  if (host === "dev.azure.com") {
    const azure = parseAzureDevOpsHttpsSegments(host, endpoint.path);
    if (azure) {
      return `git@ssh.dev.azure.com:v3/${azure.organization}/${azure.project}/${azure.repository}`;
    }
  }
  return `git@${endpoint.host}:${endpoint.path}.git`;
}

export function isGitRepositoryMetadataCorruptionErrorMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    /\bbad object refs\/(?:remotes|heads|tags)\//.test(normalized) ||
    normalized.includes("invalid sha1 pointer") ||
    /\bpack has \d+ unresolved deltas\b/.test(normalized) ||
    /\bmissing (?:blob|commit|tree) [0-9a-f]{7,40}\b/.test(normalized) ||
    (normalized.includes("object file") && normalized.includes(" is empty")) ||
    (normalized.includes("loose object") && normalized.includes(" is corrupt")) ||
    normalized.includes("bad tree object") ||
    normalized.includes("unable to read sha1 file") ||
    normalized.includes("repository is corrupt")
  );
}

/**
 * Failures from the server whose `message` leads with the step's internal name
 * ("Git command failed in GitVcsDriver.commit.commit: ..."), which is for logs.
 * Their `detail` is the reason by itself.
 */
const STEP_NAMING_GIT_ERROR_TAGS: ReadonlySet<unknown> = new Set([
  "GitCommandError",
  "GitManagerError",
  "SourceControlProviderError",
  "TextGenerationError",
]);

function gitErrorDetail(error: Error): string | null {
  const { _tag, detail } = error as { readonly _tag?: unknown; readonly detail?: unknown };
  return STEP_NAMING_GIT_ERROR_TAGS.has(_tag) && typeof detail === "string" && detail.trim()
    ? detail.trim()
    : null;
}

export function formatGitErrorMessage(error: unknown): string {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "An error occurred.";

  const authFailure = classifyGitRemoteAuthFailure(message);
  if (authFailure) {
    return describeGitRemoteAuthFailure(authFailure);
  }
  if (isGitHubWorkflowPermissionFailure(message)) {
    return GITHUB_WORKFLOW_PERMISSION_REASON;
  }

  return (error instanceof Error ? gitErrorDetail(error) : null) ?? message;
}

function getLastRepositoryPathSegment(value: string): string | null {
  let lastSegment: string | null = null;
  for (const segment of value.split(/[\\/]+/)) {
    const trimmed = segment.trim();
    if (trimmed.length > 0) {
      lastSegment = trimmed;
    }
  }
  return lastSegment;
}

function sanitizeRepositoryDirectoryCharacter(character: string): string {
  if (character.charCodeAt(0) < 32 || /[<>:"|?*]/.test(character)) {
    return "-";
  }
  return character;
}

function sanitizeRepositoryDirectoryName(value: string): string | null {
  let decoded = value.trim();
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // Keep the original segment if it is not URI-encoded.
  }

  const characters: string[] = [];
  for (const character of stripGitSuffix(decoded)) {
    const sanitizedCharacter = sanitizeRepositoryDirectoryCharacter(character);
    if (sanitizedCharacter === "/" || sanitizedCharacter === "\\") {
      if (characters.at(-1) !== "-") characters.push("-");
    } else {
      characters.push(sanitizedCharacter);
    }
  }
  const sanitized = trimMatchingCharacters(
    characters.join(""),
    (character) => character === "." || /\s/u.test(character),
  );
  return sanitized.length > 0 ? sanitized : null;
}

/**
 * Derive the local clone directory name from an owner/repo value or remote URL.
 */
export function deriveRepositoryDirectoryName(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  if (trimmed.length === 0) {
    return null;
  }

  const withoutQueryOrHash = trimmed.split(/[?#]/, 1)[0]?.trim() ?? "";
  let candidate: string | null = null;

  if (/^(?:ssh|https?|git):\/\//i.test(withoutQueryOrHash)) {
    try {
      candidate = getLastRepositoryPathSegment(new URL(withoutQueryOrHash).pathname);
    } catch {
      candidate = null;
    }
  }

  if (!candidate) {
    const scpStylePath = /^[^@\s]+@[^:/\s]+[:/](.+)$/i.exec(withoutQueryOrHash)?.[1];
    candidate = scpStylePath ? getLastRepositoryPathSegment(scpStylePath) : null;
  }

  candidate ??= getLastRepositoryPathSegment(withoutQueryOrHash);
  return candidate ? sanitizeRepositoryDirectoryName(candidate) : null;
}

export interface GitHubRemoteSpec {
  /** Canonical lowercase host, e.g. `github.com` or `github.acme.internal`. */
  readonly host: string;
  /** `owner/name` with original casing preserved. */
  readonly repository: string;
  /** Value for `gh --repo`: `owner/name` on `github.com`, `host/owner/name` on GHES. */
  readonly repoArg: string;
}

const GITHUB_OWNER_REPO_PATTERN = /^([^/\s-][^/\s]*\/[^/\s]+)$/u;

/**
 * Parse a GitHub or GitHub Enterprise Server remote URL into its canonical
 * host, `owner/name` repository, and `gh --repo` argument. Accepts `github.com`
 * and `*github*` hosts by default; pass `allowAnyHost: true` when the caller
 * already verified a custom domain is a GitHub host.
 */
export function parseGitHubRemoteSpecFromRemoteUrl(
  url: string | null | undefined,
  options?: { readonly allowAnyHost?: boolean },
): GitHubRemoteSpec | null {
  const trimmed = url?.trim() ?? "";
  if (trimmed.length === 0) {
    return null;
  }

  let host: string | null = null;
  let rawPath: string | null = null;

  if (/^(?:https?|ssh|git):\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      host =
        parsed.protocol === "http:" || parsed.protocol === "https:"
          ? parsed.host.trim().toLowerCase()
          : parsed.hostname.trim().toLowerCase();
      rawPath = parsed.pathname.replace(/^\/+/u, "");
    } catch {
      return null;
    }
  } else {
    const scpMatch = /^[^@\s/:]+@([^:/\s]+):\/?(.+)$/u.exec(trimmed);
    if (scpMatch?.[1] && scpMatch[2]) {
      host = scpMatch[1].trim().toLowerCase();
      rawPath = scpMatch[2].trim();
    }
  }

  if (!host || !rawPath) {
    return null;
  }

  const canonicalHost = canonicalSourceControlHost(host);
  if (canonicalHost === null) {
    return null;
  }
  const hostname = canonicalHost.replace(/:\d+$/u, "");
  if (!options?.allowAnyHost && hostname !== "github.com" && !hostname.includes("github")) {
    return null;
  }

  const cleanedPath = stripGitSuffix(trimMatchingCharactersEnd(rawPath, isSlash));
  const match = GITHUB_OWNER_REPO_PATTERN.exec(cleanedPath);
  if (!match?.[1]) {
    return null;
  }
  const repository = match[1];
  return {
    host: canonicalHost,
    repository,
    repoArg: canonicalHost === "github.com" ? repository : `${canonicalHost}/${repository}`,
  };
}

/**
 * Best-effort parse of a `github.com` `owner/repo` identifier from common remote URL shapes.
 */
export function parseGitHubRepositoryNameWithOwnerFromRemoteUrl(url: string | null): string | null {
  const spec = parseGitHubRemoteSpecFromRemoteUrl(url);
  return spec?.host === "github.com" ? spec.repository : null;
}

/**
 * Best-effort conversion of a git remote URL into the repository's web URL
 * (e.g. `https://github.com/owner/repo`). Returns null for local paths and
 * other shapes without a host and repository path.
 */
export function parseRepositoryWebUrlFromRemoteUrl(url: string | null): string | null {
  if (url === null) return null;
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const path = parsed.pathname
        .split("/")
        .filter((segment) => segment.length > 0)
        .join("/")
        .replace(/\.git$/i, "");
      const host = parsed.host.trim().toLowerCase();
      return host.length > 0 && path.length > 0 ? `https://${host}/${path}` : null;
    } catch {
      return null;
    }
  }
  if (/^git:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const path = parsed.pathname
        .split("/")
        .filter((segment) => segment.length > 0)
        .join("/")
        .replace(/\.git$/i, "");
      const host = parsed.hostname.trim().toLowerCase();
      return host.length > 0 && path.length > 0 ? `https://${host}/${path}` : null;
    } catch {
      return null;
    }
  }
  const endpoint = parseGitRemoteEndpoint(trimmed);
  if (!endpoint) return null;
  if (endpoint.host === "ssh.dev.azure.com" || endpoint.host === "vs-ssh.visualstudio.com") {
    const azure = parseAzureDevOpsSshSegments(endpoint.host, endpoint.path);
    return azure
      ? `https://dev.azure.com/${azure.organization}/${azure.project}/_git/${azure.repository}`
      : null;
  }
  if (endpoint.host === "altssh.bitbucket.org") {
    return `https://bitbucket.org/${endpoint.path}`;
  }
  return `https://${endpoint.host}/${endpoint.path}`;
}

const COMMIT_SHA_PATTERN = /^[0-9a-f]{7,64}$/i;

/**
 * Convert a git remote URL and commit SHA into the hosting site's commit web URL
 * across GitHub, GitLab, Bitbucket Cloud, and Azure DevOps.
 */
export function parseCommitWebUrlFromRemoteUrl(url: string | null, sha: string): string | null {
  const trimmedSha = sha.trim();
  if (!COMMIT_SHA_PATTERN.test(trimmedSha) || url === null) {
    return null;
  }

  const provider = detectSourceControlProviderFromRemoteUrl(url);
  const repositoryWebUrl = parseRepositoryWebUrlFromRemoteUrl(url);
  if (!provider || !repositoryWebUrl || provider.kind === "unknown") {
    return null;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(repositoryWebUrl);
  } catch {
    return null;
  }
  const pathSegments = parsedUrl.pathname.split("/").filter((segment) => segment.length > 0);

  switch (provider.kind) {
    case "github":
      return pathSegments.length === 2 ? `${repositoryWebUrl}/commit/${trimmedSha}` : null;
    case "gitlab":
      return pathSegments.length >= 2 ? `${repositoryWebUrl}/-/commit/${trimmedSha}` : null;
    case "bitbucket":
      return pathSegments.length === 2 ? `${repositoryWebUrl}/commits/${trimmedSha}` : null;
    case "gitea":
      return pathSegments.length === 2 ? `${repositoryWebUrl}/commit/${trimmedSha}` : null;
    case "azure-devops": {
      const gitSegmentIndex = pathSegments.findIndex((segment) => segment.toLowerCase() === "_git");
      const minGitSegmentIndex = parsedUrl.hostname.toLowerCase().endsWith(".visualstudio.com")
        ? 0
        : 1;
      return gitSegmentIndex >= minGitSegmentIndex && gitSegmentIndex === pathSegments.length - 2
        ? `${repositoryWebUrl}/commit/${trimmedSha}`
        : null;
    }
  }
}

function deriveLocalBranchNameCandidatesFromRemoteRef(
  branchName: string,
  remoteName?: string,
): ReadonlyArray<string> {
  const candidates = new Set<string>();
  const firstSlashCandidate = deriveLocalBranchNameFromRemoteRef(branchName);
  if (firstSlashCandidate.length > 0) {
    candidates.add(firstSlashCandidate);
  }

  if (remoteName) {
    const remotePrefix = `${remoteName}/`;
    if (branchName.startsWith(remotePrefix) && branchName.length > remotePrefix.length) {
      candidates.add(branchName.slice(remotePrefix.length));
    }
  }

  return [...candidates];
}

/**
 * Hide `origin/*` remote refs when a matching local refName already exists.
 */
export function dedupeRemoteBranchesWithLocalMatches(
  refs: ReadonlyArray<VcsRef>,
): ReadonlyArray<VcsRef> {
  const localBranchNames = new Set(
    refs.filter((refName) => !refName.isRemote).map((refName) => refName.name),
  );

  return refs.filter((refName) => {
    if (!refName.isRemote) {
      return true;
    }

    if (refName.remoteName !== "origin") {
      return true;
    }

    const localBranchCandidates = deriveLocalBranchNameCandidatesFromRemoteRef(
      refName.name,
      refName.remoteName,
    );
    return !localBranchCandidates.some((candidate) => localBranchNames.has(candidate));
  });
}

type NamedRef = Pick<VcsRef, "name" | "isRemote" | "remoteName">;

/**
 * Whether `ref` is the branch called `branchName`: the local branch of that
 * name, a remote branch written in full (`upstream/develop`), or a remote's
 * copy of it (`origin/develop` for `develop`).
 */
export function isRefNamed(ref: NamedRef, branchName: string): boolean {
  if (ref.name === branchName) return true;
  return (
    ref.isRemote === true &&
    ref.remoteName !== undefined &&
    ref.name === `${ref.remoteName}/${branchName}`
  );
}

/**
 * The name a setting gives `ref`'s branch: a local branch's own name, a
 * remote branch's without its remote (`origin/develop` is `develop`).
 * `isRefNamed(ref, settingBranchName(ref))` always holds.
 */
export function settingBranchName(ref: NamedRef): string {
  const prefix = ref.isRemote === true && ref.remoteName !== undefined ? `${ref.remoteName}/` : "";
  return prefix.length > 0 && ref.name.startsWith(prefix)
    ? ref.name.slice(prefix.length)
    : ref.name;
}

/**
 * The ref a branch name means among `refs`: the local branch first, then a
 * remote branch written in full, then a remote's copy (`origin` first).
 */
export function findRefForBranchName<T extends NamedRef>(
  refs: ReadonlyArray<T>,
  branchName: string,
): T | null {
  const name = branchName.trim();
  if (name.length === 0) return null;
  const matches = refs.filter((ref) => isRefNamed(ref, name));
  return (
    matches.find((ref) => ref.isRemote !== true) ??
    matches.find((ref) => ref.name === name) ??
    matches.find((ref) => ref.remoteName === "origin") ??
    matches[0] ??
    null
  );
}

/**
 * The branch a new worktree starts from when nobody picks one, by the
 * computer's "New worktrees from" setting. The repository's default branch
 * stands in when the setting's branch isn't there (a detached checkout has no
 * current branch; a project may lack the named one), and the current branch
 * when no default branch is known. The composer and scheduled runs both ask
 * this with the refs they have, which must include a lookup of the named
 * branch.
 */
export function resolveNewWorktreeBaseBranch(input: {
  readonly base: NewWorktreeBaseSettings;
  readonly refs: ReadonlyArray<Pick<VcsRef, "name" | "isDefault" | "isRemote" | "remoteName">>;
  readonly currentBranch: string | null;
}): string | null {
  const defaultBranch = input.refs.find((ref) => ref.isDefault && ref.isRemote !== true)?.name;
  const preferred =
    input.base.from === "current"
      ? input.currentBranch
      : input.base.from === "named"
        ? findRefForBranchName(input.refs, input.base.branch)?.name
        : undefined;
  return preferred ?? defaultBranch ?? input.currentBranch;
}

/**
 * The branch the "New worktrees from" setting will give, from what is known
 * before the branch list loads (which takes seconds on a busy repository):
 * the checkout's branch when the setting is the current branch, or when it is
 * the default branch and the checkout is on it; the named branch. Null when
 * only the list can say.
 */
export function predictNewWorktreeBaseBranch(input: {
  readonly base: NewWorktreeBaseSettings | undefined;
  readonly currentGitBranch: string | null;
  readonly currentIsDefault: boolean;
}): string | null {
  const { base, currentGitBranch, currentIsDefault } = input;
  if (base === undefined) return null;
  if (base.from === "current") return currentGitBranch;
  if (base.from === "named" && base.branch.length > 0) return base.branch;
  return currentIsDefault ? currentGitBranch : null;
}

export function detectSourceControlProviderFromGitRemoteUrl(
  remoteUrl: string,
): SourceControlProviderInfo | null {
  return detectSourceControlProviderFromRemoteUrl(remoteUrl);
}

const EMPTY_GIT_STATUS_REMOTE: VcsStatusRemoteResult = {
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
  pr: null,
};

export function mergeGitStatusParts(
  local: VcsStatusLocalResult,
  remote: VcsStatusRemoteResult | null,
): VcsStatusResult {
  return {
    ...local,
    ...(remote ?? EMPTY_GIT_STATUS_REMOTE),
  };
}

function toRemoteStatusPart(status: VcsStatusResult): VcsStatusRemoteResult {
  return {
    hasUpstream: status.hasUpstream,
    aheadCount: status.aheadCount,
    behindCount: status.behindCount,
    ...(status.aheadOfDefaultCount === undefined
      ? {}
      : { aheadOfDefaultCount: status.aheadOfDefaultCount }),
    ...(status.upstreamHeadSha === undefined ? {} : { upstreamHeadSha: status.upstreamHeadSha }),
    ...(status.pushRef === undefined ? {} : { pushRef: status.pushRef }),
    ...(status.pushAheadCount === undefined ? {} : { pushAheadCount: status.pushAheadCount }),
    ...(status.pushBehindCount === undefined ? {} : { pushBehindCount: status.pushBehindCount }),
    ...(status.awaitsFirstPush === undefined ? {} : { awaitsFirstPush: status.awaitsFirstPush }),
    pr: status.pr,
  };
}

function toLocalStatusPart(status: VcsStatusResult): VcsStatusLocalResult {
  return {
    isRepo: status.isRepo,
    ...(status.vcsKind === undefined ? {} : { vcsKind: status.vcsKind }),
    ...(status.jj === undefined ? {} : { jj: status.jj }),
    // Dropping this on a remote update would flip a deleted checkout back to a
    // plain "not a repo", collapsing the recovery UI moments after it appeared.
    ...(status.pathMissing === undefined ? {} : { pathMissing: status.pathMissing }),
    ...(status.gitMissing === undefined ? {} : { gitMissing: status.gitMissing }),
    ...(status.untrustedRepository === undefined
      ? {}
      : { untrustedRepository: status.untrustedRepository }),
    ...(status.storedWorktreeThreadId === undefined
      ? {}
      : { storedWorktreeThreadId: status.storedWorktreeThreadId }),
    ...(status.repositoryRoot === undefined ? {} : { repositoryRoot: status.repositoryRoot }),
    ...(status.repositoryRootRelation === undefined
      ? {}
      : { repositoryRootRelation: status.repositoryRootRelation }),
    ...(status.requiresCheckoutPrLookup ? { requiresCheckoutPrLookup: true } : {}),
    ...(status.sourceControlProvider
      ? { sourceControlProvider: status.sourceControlProvider }
      : {}),
    ...(status.remoteWebUrl === undefined ? {} : { remoteWebUrl: status.remoteWebUrl }),
    hasPrimaryRemote: status.hasPrimaryRemote,
    isDefaultRef: status.isDefaultRef,
    refName: status.refName,
    ...(status.headSha === undefined ? {} : { headSha: status.headSha }),
    hasWorkingTreeChanges: status.hasWorkingTreeChanges,
    workingTree: status.workingTree,
  };
}

export function applyGitStatusStreamEvent(
  current: VcsStatusResult | null,
  event: VcsStatusStreamEvent,
): VcsStatusResult {
  switch (event._tag) {
    case "snapshot":
      return mergeGitStatusParts(event.local, event.remote);
    case "localUpdated":
      return mergeGitStatusParts(event.local, current ? toRemoteStatusPart(current) : null);
    case "remoteUpdated":
      if (current === null) {
        return mergeGitStatusParts(
          {
            isRepo: true,
            hasPrimaryRemote: false,
            isDefaultRef: false,
            refName: null,
            hasWorkingTreeChanges: false,
            workingTree: { files: [], insertions: 0, deletions: 0 },
          },
          event.remote,
        );
      }
      return mergeGitStatusParts(toLocalStatusPart(current), event.remote);
  }
}
