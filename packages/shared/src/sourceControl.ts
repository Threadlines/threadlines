import type {
  PullRequestViewerPermissions,
  PullRequestWriteAccess,
  RepositoryIdentity,
  SourceControlCloneProtocol,
  SourceControlProviderInfo,
  SourceControlProviderKind,
} from "@threadlines/contracts";

/** The hosts Threadlines reads change requests from. */
const CHANGE_REQUEST_PROVIDER_KINDS = [
  "github",
  "gitlab",
  "bitbucket",
  "azure-devops",
  "gitea",
] as const satisfies ReadonlyArray<SourceControlProviderKind>;

export type ChangeRequestProviderKind = (typeof CHANGE_REQUEST_PROVIDER_KINDS)[number];

/** A recorded provider, but only as one of the hosts with change requests. */
export function toChangeRequestProviderKind(
  value: string | undefined,
): ChangeRequestProviderKind | null {
  const kinds: ReadonlyArray<string> = CHANGE_REQUEST_PROVIDER_KINDS;
  return kinds.includes(value ?? "") ? (value as ChangeRequestProviderKind) : null;
}

/**
 * How a host names the repository a change request lives in, which is the name
 * the server asks with and the client compares rows against.
 *
 * `displayName` is the whole path below the host, which is what a nested GitLab
 * group needs; `owner/name` is the two-segment fallback for an identity
 * recorded before that field existed. Azure DevOps qualifies repositories as
 * `org/project/repo` so two repositories sharing a name across organizations or
 * projects stay distinct; the Azure provider strips back to the final segment
 * when calling `az repos`.
 *
 * Null for an identity that names no repository, and for a host with no change
 * requests to read.
 */
export function changeRequestRepositoryName(
  identity: RepositoryIdentity | null | undefined,
): string | null {
  const provider = toChangeRequestProviderKind(identity?.provider);
  if (!identity || provider === null) {
    return null;
  }

  const displayName = identity.displayName?.trim() ?? "";
  const owner = identity.owner?.trim() ?? "";
  const name = identity.name?.trim() ?? "";

  if (provider === "azure-devops") {
    const rawSegments = displayName
      .split("/")
      .map((segment) => segment.trim())
      .filter((segment) => segment.length > 0);
    const segments = rawSegments.filter((segment) => segment.toLowerCase() !== "_git");
    const firstKeySegment = identity.canonicalKey.split("/")[0]?.trim().toLowerCase() ?? "";
    if (
      firstKeySegment.endsWith(".visualstudio.com") &&
      firstKeySegment !== "vs-ssh.visualstudio.com"
    ) {
      const organization = firstKeySegment.slice(0, -".visualstudio.com".length);
      if (organization.length > 0) {
        if (segments.length === 2) {
          return `${organization}/${segments[0]}/${segments[1]}`;
        }
        if (segments.length === 1) {
          return `${organization}/${segments[0]}/${segments[0]}`;
        }
      }
    }
    if (segments.length >= 3) {
      return segments.join("/");
    }
    if (segments.length === 2) {
      const hasGitMarker = rawSegments.some((segment) => segment.toLowerCase() === "_git");
      return hasGitMarker ? `${segments[0]}/${segments[1]}/${segments[1]}` : segments.join("/");
    }
    if (segments.length === 1) {
      return segments[0]!;
    }
    return name.length > 0 ? name : null;
  }
  if (displayName.includes("/")) {
    return displayName;
  }
  return owner.length > 0 && name.length > 0 ? `${owner}/${name}` : null;
}

export interface ChangeRequestPresentation {
  readonly icon: "github" | "gitlab" | "azure-devops" | "bitbucket" | "gitea" | "change-request";
  readonly providerName: string;
  readonly shortName: string;
  readonly longName: string;
  readonly pluralLongName: string;
  readonly providerLongName: string;
  readonly checkoutCommandExample?: string;
  readonly urlExample: string;
}

export interface ChangeRequestTerminology {
  readonly shortLabel: string;
  readonly singular: string;
}

export const DEFAULT_CHANGE_REQUEST_TERMINOLOGY: ChangeRequestTerminology = {
  shortLabel: "PR",
  singular: "pull request",
};

const GITHUB_CHANGE_REQUEST_PRESENTATION: ChangeRequestPresentation = {
  icon: "github",
  providerName: "GitHub",
  shortName: "PR",
  longName: "pull request",
  pluralLongName: "pull requests",
  providerLongName: "GitHub pull request",
  checkoutCommandExample: "gh pr checkout 123",
  urlExample: "https://github.com/owner/repo/pull/42",
};

const GITLAB_CHANGE_REQUEST_PRESENTATION: ChangeRequestPresentation = {
  icon: "gitlab",
  providerName: "GitLab",
  shortName: "MR",
  longName: "merge request",
  pluralLongName: "merge requests",
  providerLongName: "GitLab merge request",
  checkoutCommandExample: "glab mr checkout 123",
  urlExample: "https://gitlab.com/group/project/-/merge_requests/42",
};

const AZURE_DEVOPS_CHANGE_REQUEST_PRESENTATION: ChangeRequestPresentation = {
  icon: "azure-devops",
  providerName: "Azure DevOps",
  shortName: "PR",
  longName: "pull request",
  pluralLongName: "pull requests",
  providerLongName: "Azure DevOps pull request",
  checkoutCommandExample: "az repos pr checkout --id 123",
  urlExample: "https://dev.azure.com/org/project/_git/repo/pullrequest/42",
};

const BITBUCKET_CHANGE_REQUEST_PRESENTATION: ChangeRequestPresentation = {
  icon: "bitbucket",
  providerName: "Bitbucket",
  shortName: "PR",
  longName: "pull request",
  pluralLongName: "pull requests",
  providerLongName: "Bitbucket pull request",
  urlExample: "https://bitbucket.org/workspace/repo/pull-requests/42",
};

const GITEA_CHANGE_REQUEST_PRESENTATION: ChangeRequestPresentation = {
  icon: "gitea",
  providerName: "Gitea",
  shortName: "PR",
  longName: "pull request",
  pluralLongName: "pull requests",
  providerLongName: "Gitea pull request",
  urlExample: "https://codeberg.org/owner/repo/pulls/42",
};

const GENERIC_CHANGE_REQUEST_PRESENTATION: ChangeRequestPresentation = {
  icon: "change-request",
  providerName: "source control",
  shortName: "change request",
  longName: "change request",
  pluralLongName: "change requests",
  providerLongName: "change request",
  urlExample: "#42",
};

export function resolveChangeRequestPresentation(
  provider: SourceControlProviderInfo | null | undefined,
): ChangeRequestPresentation {
  switch (provider?.kind) {
    case "github":
    case undefined:
      return GITHUB_CHANGE_REQUEST_PRESENTATION;
    case "gitlab":
      return GITLAB_CHANGE_REQUEST_PRESENTATION;
    case "azure-devops":
      return AZURE_DEVOPS_CHANGE_REQUEST_PRESENTATION;
    case "bitbucket":
      return BITBUCKET_CHANGE_REQUEST_PRESENTATION;
    case "gitea": {
      const displayName = provider?.name?.trim();
      return displayName && displayName.length > 0 && displayName !== "gitea"
        ? {
            ...GITEA_CHANGE_REQUEST_PRESENTATION,
            providerName: displayName,
            providerLongName: `${displayName} pull request`,
          }
        : GITEA_CHANGE_REQUEST_PRESENTATION;
    }
    case "unknown":
      return GENERIC_CHANGE_REQUEST_PRESENTATION;
  }
}

export function resolveChangeRequestPresentationForKind(
  kind: SourceControlProviderKind,
): ChangeRequestPresentation {
  return resolveChangeRequestPresentation({ kind, name: "", baseUrl: "" });
}

export function formatChangeRequestAction(
  verb: "View" | "Create",
  presentation: ChangeRequestPresentation,
): string {
  return `${verb} ${presentation.shortName}`;
}

export function formatCreateChangeRequestPhrase(presentation: ChangeRequestPresentation): string {
  return `create ${presentation.shortName}`;
}

export function getChangeRequestTerminology(
  provider: SourceControlProviderInfo | null | undefined,
): ChangeRequestTerminology {
  if (!provider) {
    return DEFAULT_CHANGE_REQUEST_TERMINOLOGY;
  }

  const presentation = resolveChangeRequestPresentation(provider);
  return {
    shortLabel: presentation.shortName,
    singular: presentation.longName,
  };
}

export function getChangeRequestTerminologyForKind(
  kind: SourceControlProviderKind,
): ChangeRequestTerminology {
  const presentation = resolveChangeRequestPresentationForKind(kind);
  return {
    shortLabel: presentation.shortName,
    singular: presentation.longName,
  };
}

/** What a host is called on screen: its product's name, or a self-hosted Gitea's own address. */
export function sourceControlHostLabel(
  kind: SourceControlProviderKind,
  host: string | null | undefined,
): string {
  return kind === "gitea"
    ? giteaHostOpenLabel(host)
    : resolveChangeRequestPresentationForKind(kind).providerName;
}

const SOURCE_CONTROL_TOOL_NAMES: Partial<Record<SourceControlProviderKind, string>> = {
  github: "GitHub CLI",
  gitlab: "GitLab CLI",
  "azure-devops": "Azure CLI",
};

/**
 * Why a host's command line tool can't be used, in plain words: it isn't
 * installed, or nobody is signed in. Null when `detail` says something else.
 */
export function describeSourceControlToolFailure(
  kind: SourceControlProviderKind,
  detail: string,
): string | null {
  const tool = SOURCE_CONTROL_TOOL_NAMES[kind];
  if (tool !== undefined && /not available on PATH/iu.test(detail)) {
    return `${tool} isn't installed. Set it up in Settings, under Source Control, then try again.`;
  }
  if (/\bis not authenticated\b/iu.test(detail)) {
    const { providerName } = resolveChangeRequestPresentationForKind(kind);
    return `You aren't signed in to ${providerName}. Sign in from Settings, under Source Control, then try again.`;
  }
  return null;
}

function parseRemoteHost(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  if (trimmed.length === 0) {
    return null;
  }

  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    const scpMatch = /^[^@\s/:]+@([^:/\s]+)[:/]/u.exec(trimmed);
    if (scpMatch?.[1]) {
      return scpMatch[1].toLowerCase();
    }
  }

  try {
    const parsed = new URL(trimmed);
    const host =
      parsed.protocol === "http:" || parsed.protocol === "https:"
        ? parsed.host.toLowerCase()
        : parsed.hostname.toLowerCase();
    return host.length > 0 ? host : null;
  } catch {
    return null;
  }
}

function parseHostName(host: string): string {
  try {
    return new URL(`https://${host}`).hostname.toLowerCase();
  } catch {
    return host.replace(/:\d+$/u, "").toLowerCase();
  }
}

/** Default canonical web host for a hosted source control provider kind. */
export function defaultSourceControlHost(
  provider: SourceControlProviderKind | string | null | undefined,
): string | null {
  switch (provider) {
    case "github":
      return "github.com";
    case "gitlab":
      return "gitlab.com";
    case "bitbucket":
      return "bitbucket.org";
    case "azure-devops":
      return "dev.azure.com";
    default:
      return null;
  }
}

/**
 * Normalize a host string or URL authority to a canonical lowercase host used
 * for host-scoped identity (for example `github.com`, `github.acme.internal`,
 * `github.acme.internal:8443`, `dev.azure.com`). Transport-only host aliases
 * (`ssh.dev.azure.com`, `vs-ssh.visualstudio.com`, `*.visualstudio.com`,
 * `altssh.bitbucket.org`) fold onto their canonical web host.
 */
export function canonicalSourceControlHost(rawHost: string | null | undefined): string | null {
  const trimmed = rawHost?.trim() ?? "";
  if (trimmed.length === 0) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
      ? new URL(trimmed)
      : new URL(`https://${trimmed}`);
  } catch {
    return null;
  }
  const hostname = parsed.hostname.trim().toLowerCase();
  if (hostname.length === 0) {
    return null;
  }
  if (
    hostname === "ssh.dev.azure.com" ||
    hostname === "vs-ssh.visualstudio.com" ||
    hostname.endsWith(".visualstudio.com")
  ) {
    return "dev.azure.com";
  }
  if (hostname === "altssh.bitbucket.org") {
    return "bitbucket.org";
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    return parsed.host.toLowerCase();
  }
  return hostname;
}

/** Extract the canonical host from a full web or git remote URL. */
export function canonicalHostFromUrl(url: string | null | undefined): string | null {
  const trimmed = url?.trim() ?? "";
  if (trimmed.length === 0) {
    return null;
  }
  const host = parseRemoteHost(trimmed);
  return host ? canonicalSourceControlHost(host) : null;
}

function isHostLikeSegment(segment: string): boolean {
  if (segment.length === 0 || segment.includes("|") || segment.includes(" ")) {
    return false;
  }
  const colonIndex = segment.indexOf(":");
  if (colonIndex !== -1 && !/^\d+$/.test(segment.slice(colonIndex + 1))) {
    return false;
  }
  const hostname = colonIndex === -1 ? segment : segment.slice(0, colonIndex);
  return hostname === "localhost" || hostname.includes(".");
}

/**
 * Resolve the canonical host for a `RepositoryIdentity`:
 * 1. Explicit `identity.host` when recorded.
 * 2. Leading host segment of `identity.canonicalKey` when it looks like a real
 *    host (ignoring synthetic keys such as `github:owner/repo` or `github|...`).
 * 3. Provider default host (`github.com`, `gitlab.com`, `bitbucket.org`, `dev.azure.com`).
 */
export function repositoryHostOf(identity: RepositoryIdentity | null | undefined): string | null {
  if (!identity) {
    return null;
  }
  const explicitHost = canonicalSourceControlHost(identity.host);
  if (explicitHost !== null) {
    return explicitHost;
  }
  const firstSegment = identity.canonicalKey.split("/")[0]?.trim() ?? "";
  if (isHostLikeSegment(firstSegment)) {
    const keyHost = canonicalSourceControlHost(firstSegment);
    if (keyHost !== null) {
      return keyHost;
    }
  }
  return defaultSourceControlHost(identity.provider);
}

/**
 * Extract the qualified `org/project/repo` repository name from an Azure DevOps
 * pull request web URL (`dev.azure.com` or `*.visualstudio.com`). Used to
 * reconcile older bare-name rows with qualified repository identities.
 */
export function parseAzureDevOpsPullRequestUrlRepository(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split("/").filter((segment) => segment.length > 0);
  const gitIndex = segments.findIndex((segment) => segment.toLowerCase() === "_git");
  if (gitIndex < 0 || gitIndex + 1 >= segments.length) {
    return null;
  }
  const repository = segments[gitIndex + 1];
  if (!repository) {
    return null;
  }
  if (hostname === "dev.azure.com") {
    if (gitIndex === 2) {
      return `${segments[0]}/${segments[1]}/${repository}`;
    }
    if (gitIndex === 1) {
      return `${segments[0]}/${repository}/${repository}`;
    }
    return null;
  }
  if (hostname.endsWith(".visualstudio.com") && hostname !== "vs-ssh.visualstudio.com") {
    const organization = hostname.slice(0, -".visualstudio.com".length);
    if (organization.length === 0) {
      return null;
    }
    if (gitIndex === 1) {
      return `${organization}/${segments[0]}/${repository}`;
    }
    if (gitIndex === 0) {
      return `${organization}/${repository}/${repository}`;
    }
    return null;
  }
  return null;
}

function toBaseUrl(host: string): string {
  return `https://${host}`;
}

function isGitHubHost(host: string): boolean {
  return host === "github.com" || host.includes("github");
}

function isGitLabHost(host: string): boolean {
  return host === "gitlab.com" || host.includes("gitlab");
}

function isAzureDevOpsHost(host: string): boolean {
  return (
    host === "dev.azure.com" || host === "ssh.dev.azure.com" || host.endsWith(".visualstudio.com")
  );
}

function isBitbucketHost(host: string): boolean {
  return host === "bitbucket.org" || host === "altssh.bitbucket.org";
}

function isGiteaOrForgejoHost(host: string): boolean {
  return host === "codeberg.org" || host.includes("gitea") || host.includes("forgejo");
}

export function giteaDisplayNameForHost(hostname: string): string {
  const lower = hostname.trim().toLowerCase();
  const bareHost = parseHostName(lower);
  if (bareHost === "codeberg.org") {
    return "Codeberg";
  }
  if (bareHost.includes("forgejo")) {
    return "Forgejo";
  }
  return "Gitea";
}

/**
 * Display name for "Open on …" links pointing at a Gitea/Forgejo/Codeberg host:
 * recognizes Codeberg, Forgejo, and Gitea hostnames, and falls back to the
 * custom host authority itself so a self-hosted Forgejo server at
 * `git.example.com:8443` is not mislabeled as "Gitea".
 */
export function giteaHostOpenLabel(host: string | null | undefined): string {
  const trimmed = host?.trim() ?? "";
  if (trimmed.length === 0) {
    return "Gitea";
  }
  const bareHost = parseHostName(trimmed.toLowerCase());
  if (bareHost === "codeberg.org") {
    return "Codeberg";
  }
  if (bareHost.includes("forgejo")) {
    return "Forgejo";
  }
  if (bareHost.includes("gitea")) {
    return "Gitea";
  }
  return trimmed;
}

export function detectSourceControlProviderFromRemoteUrl(
  remoteUrl: string,
): SourceControlProviderInfo | null {
  const host = parseRemoteHost(remoteUrl);
  if (!host) {
    return null;
  }
  const hostname = parseHostName(host);

  if (isGitHubHost(hostname)) {
    return {
      kind: "github",
      name: hostname === "github.com" ? "GitHub" : "GitHub Self-Hosted",
      baseUrl: toBaseUrl(host),
    };
  }

  if (isGitLabHost(hostname)) {
    return {
      kind: "gitlab",
      name: hostname === "gitlab.com" ? "GitLab" : "GitLab Self-Hosted",
      baseUrl: toBaseUrl(host),
    };
  }

  if (isAzureDevOpsHost(hostname)) {
    return {
      kind: "azure-devops",
      name: "Azure DevOps",
      baseUrl:
        hostname === "ssh.dev.azure.com" || hostname === "vs-ssh.visualstudio.com"
          ? "https://dev.azure.com"
          : toBaseUrl(host),
    };
  }

  if (isBitbucketHost(hostname)) {
    return {
      kind: "bitbucket",
      name: "Bitbucket",
      baseUrl: hostname === "altssh.bitbucket.org" ? "https://bitbucket.org" : toBaseUrl(host),
    };
  }

  if (isGiteaOrForgejoHost(hostname)) {
    return {
      kind: "gitea",
      name: giteaDisplayNameForHost(hostname),
      baseUrl: toBaseUrl(host),
    };
  }

  return {
    kind: "unknown",
    name: host,
    baseUrl: toBaseUrl(host),
  };
}

/** A GitHub pull request's address: host, `owner/name`, number, then anything deeper. */
const GITHUB_PULL_REQUEST_URL_PATTERN =
  /^https:\/\/(?<host>[^/\s?#]+)\/(?<repository>[^/\s]+\/[^/\s]+)\/pull\/(?<number>\d+)(?:[/?#].*)?$/i;

/**
 * The same address inside a run of text, bare or as a markdown link's target.
 * The repository stops at whatever prose or markdown puts around a link.
 */
const GITHUB_PULL_REQUEST_URL_IN_TEXT_PATTERN =
  /https:\/\/([^/\s()[\]<>"'`]+)\/([^/\s()[\]<>"'`]+\/[^/\s()[\]<>"'`]+)\/pull\/(\d+)/gi;

/**
 * A GitLab merge request's address: host, full project path (including nested
 * subgroups), `/-/merge_requests/` or legacy `/merge_requests/`, iid, and
 * optional tab suffix (`/diffs`, `/commits`, `/pipelines`, `/reports`).
 */
const GITLAB_MERGE_REQUEST_URL_PATTERN =
  /^https:\/\/(?<host>[^/\s?#]+)\/(?<repository>[^/\s?#]+(?:\/[^/\s?#]+)+?)\/(?:-\/)?merge_requests\/(?<number>\d+)(?:\/(?:diffs|commits|pipelines|reports))?\/?(?:[?#].*)?$/i;

const GITLAB_MERGE_REQUEST_URL_IN_TEXT_PATTERN =
  /https:\/\/([^/\s()[\]<>"'`]+)\/([^/\s()[\]<>"'`]+(?:\/[^/\s()[\]<>"'`]+)+?)\/(?:-\/)?merge_requests\/(\d+)(?:\/(?:diffs|commits|pipelines|reports))?/gi;

/**
 * A Bitbucket Cloud pull request's address: host, `workspace/repository`,
 * `/pull-requests/<number>`, and optional subpaths (`/diff`, `/commits`,
 * `/activity`, `/overview`, or a legacy slug).
 */
const BITBUCKET_PULL_REQUEST_URL_PATTERN =
  /^https:\/\/(?<host>[^/\s?#]+)\/(?<repository>[^/\s?#]+\/[^/\s?#]+)\/pull-requests\/(?<number>\d+)(?:[/?#].*)?$/i;

const BITBUCKET_PULL_REQUEST_URL_IN_TEXT_PATTERN =
  /https:\/\/([^/\s()[\]<>"'`]+)\/([^/\s()[\]<>"'`]+\/[^/\s()[\]<>"'`]+)\/pull-requests\/(\d+)/gi;

/**
 * An Azure DevOps pull request web URL across all four supported cloud forms:
 * - `https://dev.azure.com/{org}/{project}/_git/{repo}/pullrequest/{id}`
 * - `https://dev.azure.com/{org}/_git/{repo}/pullrequest/{id}`
 * - `https://{org}.visualstudio.com/{project}/_git/{repo}/pullrequest/{id}`
 * - `https://{org}.visualstudio.com/_git/{repo}/pullrequest/{id}`
 */
const AZURE_DEVOPS_PULL_REQUEST_URL_PATTERN =
  /^https:\/\/(?<host>[^/\s?#]+)\/(?<path>(?:[^/\s?#]+\/){0,2}_git\/[^/\s?#]+)\/pullrequest\/(?<number>\d+)(?:[/?#].*)?$/i;

const AZURE_DEVOPS_PULL_REQUEST_URL_IN_TEXT_PATTERN =
  /https:\/\/([^/\s()[\]<>"'`]+)\/((?:[^/\s()[\]<>"'`]+\/){0,2}_git\/[^/\s()[\]<>"'`]+)\/pullrequest\/(\d+)/gi;

/**
 * A Gitea, Forgejo, or Codeberg pull request web URL: `https://<host>/<owner>/<repo>/pulls/<number>`,
 * with optional tab suffix (`/files`, `/commits`) or query/hash.
 */
const GITEA_PULL_REQUEST_URL_PATTERN =
  /^https:\/\/(?<host>[^/\s?#]+)\/(?<repository>[^/\s?#]+\/[^/\s?#]+)\/pulls\/(?<number>\d+)(?:[/?#].*)?$/i;

const GITEA_PULL_REQUEST_URL_IN_TEXT_PATTERN =
  /https:\/\/([^/\s()[\]<>"'`]+)\/([^/\s()[\]<>"'`]+\/[^/\s()[\]<>"'`]+)\/pulls\/(\d+)/gi;

/** A GitHub pull request the app can address by itself: its host, repository, and number. */
export interface PullRequestUrlReference {
  /** Canonical lowercase host, e.g. `github.com` or `github.acme.internal`. */
  readonly host: string;
  /** `owner/name`, in the spelling the link used. */
  readonly repository: string;
  readonly number: number;
}

export interface PullRequestUrlParseOptions {
  /**
   * Additional canonical hostnames (beyond `github.com` and `*github*` hosts)
   * known to be GitHub instances, such as custom-domain GitHub Enterprise
   * Server hosts configured in the workspace.
   */
  readonly allowedHosts?: ReadonlySet<string>;
}

function isAllowedGitHubPullRequestHost(
  host: string,
  options?: PullRequestUrlParseOptions,
): boolean {
  const hostname = parseHostName(host);
  if (isGitHubHost(hostname)) {
    return true;
  }
  if (!options?.allowedHosts || options.allowedHosts.size === 0) {
    return false;
  }
  return options.allowedHosts.has(host) || options.allowedHosts.has(hostname);
}

function isAllowedGitLabMergeRequestHost(
  host: string,
  options?: PullRequestUrlParseOptions,
): boolean {
  const hostname = parseHostName(host);
  if (isGitLabHost(hostname)) {
    return true;
  }
  if (!options?.allowedHosts || options.allowedHosts.size === 0) {
    return false;
  }
  return options.allowedHosts.has(host) || options.allowedHosts.has(hostname);
}

function isAllowedBitbucketPullRequestHost(
  host: string,
  options?: PullRequestUrlParseOptions,
): boolean {
  const hostname = parseHostName(host);
  if (isBitbucketHost(hostname)) {
    return true;
  }
  if (!options?.allowedHosts || options.allowedHosts.size === 0) {
    return false;
  }
  return options.allowedHosts.has(host) || options.allowedHosts.has(hostname);
}

function isAllowedAzureDevOpsPullRequestHost(
  rawHost: string,
  options?: PullRequestUrlParseOptions,
): boolean {
  const hostname = parseHostName(rawHost.trim().toLowerCase());
  if (hostname === "ssh.dev.azure.com" || hostname === "vs-ssh.visualstudio.com") {
    return false;
  }
  if (hostname === "dev.azure.com") {
    return true;
  }
  if (hostname.endsWith(".visualstudio.com")) {
    const org = hostname.slice(0, -".visualstudio.com".length);
    return org.length > 0 && !org.includes(".");
  }
  if (!options?.allowedHosts || options.allowedHosts.size === 0) {
    return false;
  }
  const canonical = canonicalSourceControlHost(rawHost);
  return (
    options.allowedHosts.has(hostname) ||
    (canonical !== null && options.allowedHosts.has(canonical))
  );
}

function isAllowedGiteaPullRequestHost(
  host: string,
  options?: PullRequestUrlParseOptions,
): boolean {
  const allowedHosts = options?.allowedHosts;
  const hostname = parseHostName(host);
  if (allowedHosts && allowedHosts.size > 0) {
    if (allowedHosts.has(host)) {
      return true;
    }
    // If an explicit allowlist already constrains this hostname on another port
    // (for example `gitea.corp:8443`), never fall through to discovery
    // heuristics for a different port like `gitea.corp:9443`.
    for (const allowed of allowedHosts) {
      if (parseHostName(allowed) === hostname) {
        return false;
      }
    }
  }
  if (hostname === "codeberg.org") {
    return host === "codeberg.org";
  }
  return isGiteaOrForgejoHost(hostname);
}

function isValidTwoSegmentRepositoryPath(repository: string): boolean {
  const segments = repository.split("/");
  if (segments.length !== 2) {
    return false;
  }
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function toGiteaPullRequestUrlReference(
  rawHost: string | undefined,
  repository: string | undefined,
  rawNumber: string | undefined,
  options?: PullRequestUrlParseOptions,
): PullRequestUrlReference | null {
  const host = rawHost ? normalizeSourceControlAuthHost(rawHost) : null;
  const number = Number(rawNumber ?? Number.NaN);
  if (
    host === null ||
    !isAllowedGiteaPullRequestHost(host, options) ||
    repository === undefined ||
    !isValidTwoSegmentRepositoryPath(repository) ||
    !Number.isSafeInteger(number) ||
    number <= 0
  ) {
    return null;
  }
  return { host, repository, number };
}

function parseAzureDevOpsUrlRepositoryFromHostAndPath(
  rawHost: string,
  rawPath: string,
): string | null {
  const hostname = parseHostName(rawHost.trim().toLowerCase());
  const segments = rawPath.split("/").filter((segment) => segment.length > 0);
  if (segments.some((segment) => segment === "." || segment === "..")) {
    return null;
  }
  const gitIndex = segments.findIndex((segment) => segment.toLowerCase() === "_git");
  if (gitIndex < 0 || gitIndex + 1 >= segments.length) {
    return null;
  }
  const repository = segments[gitIndex + 1];
  if (!repository) {
    return null;
  }
  if (hostname === "dev.azure.com") {
    if (gitIndex === 2 && segments[0] && segments[1]) {
      return `${segments[0]}/${segments[1]}/${repository}`;
    }
    if (gitIndex === 1 && segments[0]) {
      return `${segments[0]}/${repository}/${repository}`;
    }
    return null;
  }
  if (hostname.endsWith(".visualstudio.com") && hostname !== "vs-ssh.visualstudio.com") {
    const organization = hostname.slice(0, -".visualstudio.com".length);
    if (organization.length === 0 || organization.includes(".")) {
      return null;
    }
    if (gitIndex === 1 && segments[0]) {
      return `${organization}/${segments[0]}/${repository}`;
    }
    if (gitIndex === 0) {
      return `${organization}/${repository}/${repository}`;
    }
    return null;
  }
  if (gitIndex === 2 && segments[0] && segments[1]) {
    return `${segments[0]}/${segments[1]}/${repository}`;
  }
  if (gitIndex === 1 && segments[0]) {
    return `${segments[0]}/${repository}/${repository}`;
  }
  return null;
}

function toAzureDevOpsPullRequestUrlReference(
  rawHost: string | undefined,
  rawPath: string | undefined,
  rawNumber: string | undefined,
  options?: PullRequestUrlParseOptions,
): PullRequestUrlReference | null {
  if (!rawHost || !rawPath) {
    return null;
  }
  if (!isAllowedAzureDevOpsPullRequestHost(rawHost, options)) {
    return null;
  }
  const host = canonicalSourceControlHost(rawHost);
  const repository = parseAzureDevOpsUrlRepositoryFromHostAndPath(rawHost, rawPath);
  const number = Number(rawNumber ?? Number.NaN);
  if (host === null || repository === null || !Number.isInteger(number) || number <= 0) {
    return null;
  }
  return { host, repository, number };
}

function isValidBitbucketRepositoryPath(repository: string): boolean {
  const segments = repository.split("/");
  if (segments.length !== 2) {
    return false;
  }
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function toBitbucketPullRequestUrlReference(
  rawHost: string | undefined,
  repository: string | undefined,
  rawNumber: string | undefined,
  options?: PullRequestUrlParseOptions,
): PullRequestUrlReference | null {
  const host = canonicalSourceControlHost(rawHost);
  const number = Number(rawNumber ?? Number.NaN);
  if (
    host === null ||
    !isAllowedBitbucketPullRequestHost(host, options) ||
    repository === undefined ||
    !isValidBitbucketRepositoryPath(repository) ||
    !Number.isSafeInteger(number) ||
    number <= 0
  ) {
    return null;
  }
  return { host, repository, number };
}

function isValidGitLabRepositoryPath(repository: string): boolean {
  const segments = repository.split("/");
  if (segments.length < 2) {
    return false;
  }
  return segments.every(
    (segment) => segment.length > 0 && segment !== "-" && segment !== "." && segment !== "..",
  );
}

function toGitLabMergeRequestUrlReference(
  rawHost: string | undefined,
  repository: string | undefined,
  rawNumber: string | undefined,
  options?: PullRequestUrlParseOptions,
): PullRequestUrlReference | null {
  const host = canonicalSourceControlHost(rawHost);
  const number = Number(rawNumber ?? Number.NaN);
  if (
    host === null ||
    !isAllowedGitLabMergeRequestHost(host, options) ||
    repository === undefined ||
    !isValidGitLabRepositoryPath(repository) ||
    !Number.isSafeInteger(number) ||
    number <= 0
  ) {
    return null;
  }
  return { host, repository, number };
}

function toPullRequestUrlReference(
  rawHost: string | undefined,
  repository: string | undefined,
  rawNumber: string | undefined,
  options?: PullRequestUrlParseOptions,
): PullRequestUrlReference | null {
  const host = canonicalSourceControlHost(rawHost);
  const number = Number(rawNumber ?? Number.NaN);
  if (
    host === null ||
    !isAllowedGitHubPullRequestHost(host, options) ||
    repository === undefined ||
    !Number.isSafeInteger(number) ||
    number <= 0
  ) {
    return null;
  }
  return { host, repository, number };
}

/**
 * The pull request a web address points at, or null when it points at
 * something else. Matches `github.com`, `*github*` enterprise hosts, and any
 * custom GitHub host listed in `options.allowedHosts`.
 *
 * A deeper link into the same pull request (its files, one comment) still
 * names it, so it resolves the same way.
 */
export function parsePullRequestUrl(
  href: string,
  options?: PullRequestUrlParseOptions,
): PullRequestUrlReference | null {
  const match = GITHUB_PULL_REQUEST_URL_PATTERN.exec(href.trim());
  return toPullRequestUrlReference(
    match?.groups?.["host"],
    match?.groups?.["repository"],
    match?.groups?.["number"],
    options,
  );
}

/**
 * The GitLab merge request a web address points at, or null when it points at
 * something else. Supports nested subgroups, both `/-/merge_requests/<iid>`
 * and legacy `/merge_requests/<iid>`, `gitlab.com`, `*gitlab*` hosts, and any
 * custom host listed in `options.allowedHosts`.
 */
export function parseGitLabMergeRequestUrl(
  href: string,
  options?: PullRequestUrlParseOptions,
): PullRequestUrlReference | null {
  const match = GITLAB_MERGE_REQUEST_URL_PATTERN.exec(href.trim());
  return toGitLabMergeRequestUrlReference(
    match?.groups?.["host"],
    match?.groups?.["repository"],
    match?.groups?.["number"],
    options,
  );
}

/**
 * The Bitbucket Cloud pull request a web address points at, or null when it
 * points at something else. Matches `bitbucket.org`, `altssh.bitbucket.org`,
 * and any host explicitly listed in `options.allowedHosts`.
 */
export function parseBitbucketPullRequestUrl(
  href: string,
  options?: PullRequestUrlParseOptions,
): PullRequestUrlReference | null {
  const match = BITBUCKET_PULL_REQUEST_URL_PATTERN.exec(href.trim());
  return toBitbucketPullRequestUrlReference(
    match?.groups?.["host"],
    match?.groups?.["repository"],
    match?.groups?.["number"],
    options,
  );
}

/**
 * The Azure DevOps pull request a web address points at, or null when it points
 * at something else. Supports both `dev.azure.com` and `*.visualstudio.com`
 * (including the short `/_git/{repo}` project-equals-repo form) and folds the
 * canonical host onto `dev.azure.com`.
 */
export function parseAzureDevOpsPullRequestUrl(
  href: string,
  options?: PullRequestUrlParseOptions,
): PullRequestUrlReference | null {
  const match = AZURE_DEVOPS_PULL_REQUEST_URL_PATTERN.exec(href.trim());
  return toAzureDevOpsPullRequestUrlReference(
    match?.groups?.["host"],
    match?.groups?.["path"],
    match?.groups?.["number"],
    options,
  );
}

/**
 * The Gitea, Forgejo, or Codeberg pull request a web address points at, or null
 * when it points at something else. Matches `codeberg.org`, `*gitea*`,
 * `*forgejo*`, and any custom host listed in `options.allowedHosts`.
 */
export function parseGiteaPullRequestUrl(
  href: string,
  options?: PullRequestUrlParseOptions,
): PullRequestUrlReference | null {
  const match = GITEA_PULL_REQUEST_URL_PATTERN.exec(href.trim());
  return toGiteaPullRequestUrlReference(
    match?.groups?.["host"],
    match?.groups?.["repository"],
    match?.groups?.["number"],
    options,
  );
}

/**
 * Normalize an Azure DevOps repository key or web URL (across `dev.azure.com`,
 * `*.visualstudio.com`, and short `/_git/{repo}` forms) into a canonical
 * lowercase `dev.azure.com/{org}/{project}/{repo}` string for matching
 * observations and linked PRs across URL aliases.
 */
export function canonicalAzureDevOpsRepositoryScope(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  const repository = parseAzureDevOpsUrlRepositoryFromHostAndPath(parsed.hostname, parsed.pathname);
  if (repository === null) {
    return null;
  }
  const host = canonicalSourceControlHost(parsed.hostname);
  return host === "dev.azure.com" ? `dev.azure.com/${repository.toLowerCase()}` : null;
}

export type ChangeRequestUrlProvider = "github" | "gitlab" | "bitbucket" | "azure-devops" | "gitea";

export interface ChangeRequestUrlReference extends PullRequestUrlReference {
  readonly provider: ChangeRequestUrlProvider;
}

/**
 * Parse a GitHub, GitLab, Bitbucket Cloud, Azure DevOps, or Gitea/Forgejo
 * change request web URL. Pass `provider` to constrain matching to one host
 * family.
 */
export function parseChangeRequestUrl(
  href: string,
  options?: PullRequestUrlParseOptions & {
    readonly provider?: ChangeRequestUrlProvider;
  },
): ChangeRequestUrlReference | null {
  if (options?.provider === "github") {
    const ref = parsePullRequestUrl(href, options);
    return ref === null ? null : { ...ref, provider: "github" };
  }
  if (options?.provider === "gitlab") {
    const ref = parseGitLabMergeRequestUrl(href, options);
    return ref === null ? null : { ...ref, provider: "gitlab" };
  }
  if (options?.provider === "bitbucket") {
    const ref = parseBitbucketPullRequestUrl(href, options);
    return ref === null ? null : { ...ref, provider: "bitbucket" };
  }
  if (options?.provider === "azure-devops") {
    const ref = parseAzureDevOpsPullRequestUrl(href, options);
    return ref === null ? null : { ...ref, provider: "azure-devops" };
  }
  if (options?.provider === "gitea") {
    const ref = parseGiteaPullRequestUrl(href, options);
    return ref === null ? null : { ...ref, provider: "gitea" };
  }
  const github = parsePullRequestUrl(href, options);
  if (github !== null) {
    return { ...github, provider: "github" };
  }
  const gitlab = parseGitLabMergeRequestUrl(href, options);
  if (gitlab !== null) {
    return { ...gitlab, provider: "gitlab" };
  }
  const bitbucket = parseBitbucketPullRequestUrl(href, options);
  if (bitbucket !== null) {
    return { ...bitbucket, provider: "bitbucket" };
  }
  const azureDevOps = parseAzureDevOpsPullRequestUrl(href, options);
  if (azureDevOps !== null) {
    return { ...azureDevOps, provider: "azure-devops" };
  }
  const gitea = parseGiteaPullRequestUrl(href, options);
  return gitea === null ? null : { ...gitea, provider: "gitea" };
}

/**
 * How one pull request is told apart from every other: its canonical host, its
 * repository (whose casing hosts ignore) and its number, since two hosts can
 * each have an `owner/name#42`. Null when neither `host` nor `url` yields a
 * host.
 */
export function pullRequestIdentityKey(pullRequest: {
  readonly url: string;
  readonly repository: string;
  readonly number: number;
  readonly host?: string | null | undefined;
}): string | null {
  const host =
    canonicalSourceControlHost(pullRequest.host) ?? canonicalHostFromUrl(pullRequest.url);
  if (host === null) return null;
  let repository = pullRequest.repository.trim();
  if (repository.length === 0) return null;
  if (host === "dev.azure.com" && !repository.includes("/")) {
    const qualified = parseAzureDevOpsPullRequestUrlRepository(pullRequest.url);
    if (qualified !== null) {
      repository = qualified;
    }
  }
  return `${host}/${repository.toLowerCase()}#${pullRequest.number}`;
}

/**
 * Resolve the viewer's repository write-access standing, falling back to the
 * legacy `canWrite` boolean when talking to an older server that omitted
 * `writeAccess`.
 */
export function resolvePullRequestWriteAccess(
  viewer: Pick<PullRequestViewerPermissions, "canWrite" | "writeAccess">,
): PullRequestWriteAccess {
  return viewer.writeAccess ?? (viewer.canWrite ? "allowed" : "denied");
}

/** True only when the host explicitly confirmed repository write access. */
export function hasConfirmedPullRequestWriteAccess(
  viewer: Pick<PullRequestViewerPermissions, "canWrite" | "writeAccess">,
): boolean {
  return resolvePullRequestWriteAccess(viewer) === "allowed";
}

/**
 * Whether interactive write controls (merge, auto-merge, update branch,
 * reviewer requests) should be offered. Keeps `unknown` usable so the host
 * enforces permissions when clicked instead of hiding controls from every user.
 */
export function canAttemptPullRequestWrite(
  viewer: Pick<PullRequestViewerPermissions, "canWrite" | "writeAccess">,
): boolean {
  return resolvePullRequestWriteAccess(viewer) !== "denied";
}

/**
 * Whether interactive pull request management controls (close, reopen, draft,
 * edit title/description) should be offered.
 */
export function canAttemptPullRequestManage(
  viewer: Pick<PullRequestViewerPermissions, "canWrite" | "writeAccess" | "canManage">,
): boolean {
  return viewer.canManage || resolvePullRequestWriteAccess(viewer) === "unknown";
}

/**
 * Every GitHub pull request a piece of text links to, each once per host and
 * repository, in the order it is first mentioned. Casing is the host's to
 * ignore, so the same pull request spelled two ways is still one.
 */
export function findPullRequestUrls(
  text: string,
  options?: PullRequestUrlParseOptions,
): ReadonlyArray<PullRequestUrlReference> {
  const found = new Map<string, PullRequestUrlReference>();
  for (const match of text.matchAll(GITHUB_PULL_REQUEST_URL_IN_TEXT_PATTERN)) {
    const reference = toPullRequestUrlReference(match[1], match[2], match[3], options);
    const key = reference
      ? `${reference.host}/${reference.repository.toLowerCase()}#${reference.number}`
      : null;
    if (reference && key !== null && !found.has(key)) {
      found.set(key, reference);
    }
  }
  return [...found.values()];
}

/**
 * Every GitLab merge request a piece of text links to, each once per host and
 * project path, in first-mention order.
 */
export function findGitLabMergeRequestUrls(
  text: string,
  options?: PullRequestUrlParseOptions,
): ReadonlyArray<PullRequestUrlReference> {
  const found = new Map<string, PullRequestUrlReference>();
  for (const match of text.matchAll(GITLAB_MERGE_REQUEST_URL_IN_TEXT_PATTERN)) {
    const reference = toGitLabMergeRequestUrlReference(match[1], match[2], match[3], options);
    const key = reference
      ? `${reference.host}/${reference.repository.toLowerCase()}#${reference.number}`
      : null;
    if (reference && key !== null && !found.has(key)) {
      found.set(key, reference);
    }
  }
  return [...found.values()];
}

/**
 * Every Bitbucket Cloud pull request a piece of text links to, each once per
 * host and repository, in first-mention order.
 */
export function findBitbucketPullRequestUrls(
  text: string,
  options?: PullRequestUrlParseOptions,
): ReadonlyArray<PullRequestUrlReference> {
  const found = new Map<string, PullRequestUrlReference>();
  for (const match of text.matchAll(BITBUCKET_PULL_REQUEST_URL_IN_TEXT_PATTERN)) {
    const reference = toBitbucketPullRequestUrlReference(match[1], match[2], match[3], options);
    const key = reference
      ? `${reference.host}/${reference.repository.toLowerCase()}#${reference.number}`
      : null;
    if (reference && key !== null && !found.has(key)) {
      found.set(key, reference);
    }
  }
  return [...found.values()];
}

/**
 * Every Azure DevOps pull request a piece of text links to, deduplicated per
 * canonical host, repository, and number in first-mention order.
 */
export function findAzureDevOpsPullRequestUrls(
  text: string,
  options?: PullRequestUrlParseOptions,
): ReadonlyArray<PullRequestUrlReference> {
  const found = new Map<string, PullRequestUrlReference>();
  for (const match of text.matchAll(AZURE_DEVOPS_PULL_REQUEST_URL_IN_TEXT_PATTERN)) {
    const reference = toAzureDevOpsPullRequestUrlReference(match[1], match[2], match[3], options);
    const key = reference
      ? `${reference.host}/${reference.repository.toLowerCase()}#${reference.number}`
      : null;
    if (reference && key !== null && !found.has(key)) {
      found.set(key, reference);
    }
  }
  return [...found.values()];
}

/**
 * Every Gitea, Forgejo, or Codeberg pull request a piece of text links to,
 * deduplicated per authority, repository, and number in first-mention order.
 */
export function findGiteaPullRequestUrls(
  text: string,
  options?: PullRequestUrlParseOptions,
): ReadonlyArray<PullRequestUrlReference> {
  const found = new Map<string, PullRequestUrlReference>();
  for (const match of text.matchAll(GITEA_PULL_REQUEST_URL_IN_TEXT_PATTERN)) {
    const reference = toGiteaPullRequestUrlReference(match[1], match[2], match[3], options);
    const key = reference
      ? `${reference.host}/${reference.repository.toLowerCase()}#${reference.number}`
      : null;
    if (reference && key !== null && !found.has(key)) {
      found.set(key, reference);
    }
  }
  return [...found.values()];
}

/**
 * Find GitHub, GitLab, Bitbucket Cloud, Azure DevOps, and/or Gitea/Forgejo
 * change request URLs in text, deduplicated per provider, host, repository,
 * and number.
 */
export function findChangeRequestUrls(
  text: string,
  options?: PullRequestUrlParseOptions & {
    readonly provider?: ChangeRequestUrlProvider;
  },
): ReadonlyArray<ChangeRequestUrlReference> {
  if (options?.provider === "github") {
    return findPullRequestUrls(text, options).map((ref) => ({ ...ref, provider: "github" }));
  }
  if (options?.provider === "gitlab") {
    return findGitLabMergeRequestUrls(text, options).map((ref) => ({ ...ref, provider: "gitlab" }));
  }
  if (options?.provider === "bitbucket") {
    return findBitbucketPullRequestUrls(text, options).map((ref) => ({
      ...ref,
      provider: "bitbucket",
    }));
  }
  if (options?.provider === "azure-devops") {
    return findAzureDevOpsPullRequestUrls(text, options).map((ref) => ({
      ...ref,
      provider: "azure-devops",
    }));
  }
  if (options?.provider === "gitea") {
    return findGiteaPullRequestUrls(text, options).map((ref) => ({
      ...ref,
      provider: "gitea",
    }));
  }
  return [
    ...findPullRequestUrls(text, options).map((ref) => ({
      ...ref,
      provider: "github" as const,
    })),
    ...findGitLabMergeRequestUrls(text, options).map((ref) => ({
      ...ref,
      provider: "gitlab" as const,
    })),
    ...findBitbucketPullRequestUrls(text, options).map((ref) => ({
      ...ref,
      provider: "bitbucket" as const,
    })),
    ...findAzureDevOpsPullRequestUrls(text, options).map((ref) => ({
      ...ref,
      provider: "azure-devops" as const,
    })),
    ...findGiteaPullRequestUrls(text, options).map((ref) => ({
      ...ref,
      provider: "gitea" as const,
    })),
  ];
}

/**
 * Resolve the concrete clone/remote protocol (`ssh` or `https`) from an
 * explicit override, the computer's configured preference, and the host CLI's
 * reported preference.
 */
export function resolveRemoteCloneProtocol(input: {
  readonly explicitProtocol?: SourceControlCloneProtocol | null;
  readonly configuredProtocol?: SourceControlCloneProtocol | null;
  readonly providerPreferredProtocol?: SourceControlCloneProtocol | null;
  readonly fallbackProtocol?: "ssh" | "https";
}): "ssh" | "https" {
  if (input.explicitProtocol === "ssh" || input.explicitProtocol === "https") {
    return input.explicitProtocol;
  }
  if (input.configuredProtocol === "ssh" || input.configuredProtocol === "https") {
    return input.configuredProtocol;
  }
  if (input.providerPreferredProtocol === "https" || input.providerPreferredProtocol === "ssh") {
    return input.providerPreferredProtocol;
  }
  return input.fallbackProtocol ?? "ssh";
}

const KNOWN_AI_CO_AUTHOR_EMAILS: ReadonlySet<string> = new Set([
  "noreply@anthropic.com",
  "claude@anthropic.com",
  "codex@openai.com",
  "noreply@openai.com",
  "cursoragent@cursor.com",
  "copilot@github.com",
  "amp@ampcode.com",
  "aider@aider.chat",
  "noreply@factory.ai",
  "noreply@opencode.ai",
  "windsurf@codeium.com",
  "noreply@augmentcode.com",
  "noreply@junie.jetbrains.com",
]);

const KNOWN_AI_GITHUB_NOREPLY_PATTERN =
  /^(?:\d+\+)?(?:copilot|copilot-swe-agent\[bot\]|openai-codex\[bot\]|gemini-code-assist\[bot\]|google-labs-jules\[bot\]|devin-ai-integration\[bot\]|factory-droid\[bot\]|claude\[bot\]|cursor\[bot\])@users\.noreply\.github\.com$/i;

const CO_AUTHOR_TRAILER_PREFIX = "co-authored-by:";

function parseCoAuthorTrailerLine(line: string): {
  readonly name: string;
  readonly email: string;
} | null {
  const trimmed = line.trim();
  if (
    trimmed.length <= CO_AUTHOR_TRAILER_PREFIX.length ||
    trimmed.slice(0, CO_AUTHOR_TRAILER_PREFIX.length).toLowerCase() !== CO_AUTHOR_TRAILER_PREFIX ||
    !trimmed.endsWith(">")
  ) {
    return null;
  }
  const openIndex = trimmed.indexOf("<", CO_AUTHOR_TRAILER_PREFIX.length);
  if (openIndex === -1) {
    return null;
  }
  const email = trimmed.slice(openIndex + 1, -1);
  if (email.length === 0 || /[>\s]/.test(email)) {
    return null;
  }
  return {
    name: trimmed.slice(CO_AUTHOR_TRAILER_PREFIX.length, openIndex).trim(),
    email,
  };
}

function isRecognizedAiCoAuthor(name: string, email: string): boolean {
  const normalizedEmail = email.trim().toLowerCase();
  if (KNOWN_AI_CO_AUTHOR_EMAILS.has(normalizedEmail)) {
    return true;
  }
  if (KNOWN_AI_GITHUB_NOREPLY_PATTERN.test(normalizedEmail)) {
    return true;
  }
  const normalizedName = name.trim();
  if (
    normalizedEmail === "noreply@google.com" &&
    /^(?:gemini|antigravity|jules)\b/i.test(normalizedName)
  ) {
    return true;
  }
  if (normalizedEmail === "noreply@amazon.com" && /^(?:amazon\s+q|kiro)\b/i.test(normalizedName)) {
    return true;
  }
  return false;
}

const MARKDOWN_FENCE_PATTERN = /^\s*(`{3,}|~{3,})/;

/**
 * Strip recognized AI `Co-Authored-By:` trailer lines from a commit or merge
 * message while leaving human co-authors, fenced code examples, and all other
 * prose intact.
 */
export function stripAiCoAuthorTrailers(text: string): {
  readonly text: string;
  readonly stripped: boolean;
} {
  const lineEnding = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let stripped = false;
  let activeFence: { readonly marker: string; readonly length: number } | null = null;

  for (const line of lines) {
    const fenceMatch = MARKDOWN_FENCE_PATTERN.exec(line);
    if (fenceMatch !== null) {
      const token = fenceMatch[1]!;
      const marker = token[0]!;
      if (activeFence === null) {
        activeFence = { marker, length: token.length };
      } else if (
        activeFence.marker === marker &&
        token.length >= activeFence.length &&
        line.trim().slice(token.length).trim().length === 0
      ) {
        activeFence = null;
      }
      kept.push(line);
      continue;
    }

    if (activeFence === null) {
      const parsed = parseCoAuthorTrailerLine(line);
      if (parsed !== null && isRecognizedAiCoAuthor(parsed.name, parsed.email)) {
        stripped = true;
        continue;
      }
    }
    kept.push(line);
  }

  if (!stripped) {
    return { text, stripped: false };
  }

  // Collapse runs of blank lines exposed by removed trailers without touching
  // intentional formatting elsewhere, and trim trailing blank lines.
  const collapsed: string[] = [];
  for (const line of kept) {
    const isBlank = line.trim().length === 0;
    const prevBlank = collapsed.length > 0 && collapsed.at(-1)?.trim().length === 0;
    if (isBlank && prevBlank) {
      continue;
    }
    collapsed.push(line);
  }
  while (collapsed.length > 0 && collapsed.at(-1)?.trim().length === 0) {
    collapsed.pop();
  }
  while (collapsed.length > 0 && collapsed[0]?.trim().length === 0) {
    collapsed.shift();
  }

  return {
    text: collapsed.join(lineEnding),
    stripped: true,
  };
}

/**
 * Split any trailing `Co-Authored-By:` trailer lines out of a commit body so a
 * multi-commit squash message can lift surviving human co-author trailers into
 * a single trailer block at the end (where `git interpret-trailers` and GitHub
 * recognize them).
 */
export function extractTrailingCoAuthorTrailers(text: string): {
  readonly body: string;
  readonly trailers: ReadonlyArray<string>;
} {
  const lineEnding = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  let end = lines.length;
  while (end > 0 && lines[end - 1]?.trim().length === 0) {
    end -= 1;
  }
  const trailingLines: string[] = [];
  let trailerStart = end;
  while (trailerStart > 0) {
    const candidate = lines[trailerStart - 1] ?? "";
    if (parseCoAuthorTrailerLine(candidate) !== null) {
      trailingLines.unshift(candidate.trim());
      trailerStart -= 1;
      continue;
    }
    break;
  }
  if (trailingLines.length === 0) {
    return { body: text, trailers: [] };
  }
  // Trim blank lines between the body and the extracted trailing co-author block.
  while (trailerStart > 0 && lines[trailerStart - 1]?.trim().length === 0) {
    trailerStart -= 1;
  }
  return {
    body: lines.slice(0, trailerStart).join(lineEnding),
    trailers: trailingLines,
  };
}

const AUTH_HOST_DISALLOWED_CHARS = /[\s%!&|^$"'`;<>()\\@?#]/u;

function hasAsciiControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}
const IPV4_HOSTNAME_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u;
const IPV6_HOSTNAME_PATTERN = /^\[[0-9a-f:.]+\]$/iu;
const DNS_HOSTNAME_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/iu;
const SAFE_ACCOUNT_LOGIN_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9._-]{0,126}[a-zA-Z0-9])?$/u;

function isValidAuthHostname(hostname: string): boolean {
  if (hostname.length === 0 || hostname.length > 253 || hostname.startsWith("-")) {
    return false;
  }
  if (hostname === "localhost") {
    return true;
  }
  const ipv4 = IPV4_HOSTNAME_PATTERN.exec(hostname);
  if (ipv4) {
    return ipv4.slice(1).every((octet) => Number(octet) <= 255);
  }
  if (IPV6_HOSTNAME_PATTERN.test(hostname)) {
    return true;
  }
  return DNS_HOSTNAME_PATTERN.test(hostname);
}

/**
 * Strictly normalize a user-supplied source control hostname for CLI/API auth.
 * Accepts a bare hostname (optional `:port`) or `https://<host>[:port][/]`, and
 * rejects schemes other than `https:`, paths, credentials, query/fragment,
 * leading dashes, whitespace, control characters, and shell metacharacters.
 */
export function normalizeSourceControlAuthHost(rawHost: string | null | undefined): string | null {
  const trimmed = rawHost?.trim() ?? "";
  if (trimmed.length === 0 || trimmed.length > 265) {
    return null;
  }
  if (
    trimmed.startsWith("-") ||
    hasAsciiControlChar(trimmed) ||
    AUTH_HOST_DISALLOWED_CHARS.test(trimmed)
  ) {
    return null;
  }

  let candidate = trimmed;
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(candidate)) {
    if (!/^https:\/\//iu.test(candidate)) {
      return null;
    }
  } else {
    if (candidate.includes("/")) {
      return null;
    }
    candidate = `https://${candidate}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0 ||
    (parsed.pathname !== "" && parsed.pathname !== "/")
  ) {
    return null;
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!isValidAuthHostname(hostname)) {
    return null;
  }

  const host = parsed.host.toLowerCase();
  if (host.startsWith("-") || AUTH_HOST_DISALLOWED_CHARS.test(host)) {
    return null;
  }
  return host;
}

/** Strict login grammar safe across POSIX exec and Windows batch shims. */
export function isValidSourceControlAccountLogin(login: string): boolean {
  return SAFE_ACCOUNT_LOGIN_PATTERN.test(login);
}

/**
 * Matches GitHub CLI's host classification (`gh help environment`):
 * `GH_TOKEN`/`GITHUB_TOKEN` apply to `github.com`, `*.ghe.com`, and
 * `github.localhost`; all other hosts use `GH_ENTERPRISE_TOKEN` /
 * `GITHUB_ENTERPRISE_TOKEN`.
 */
export function isGitHubCloudHost(host: string): boolean {
  const hostname = parseHostName(host);
  return (
    hostname === "github.com" || hostname === "github.localhost" || hostname.endsWith(".ghe.com")
  );
}

/** Build the exact expected GitHub device sign-in URL for a validated host. */
export function buildGitHubDeviceVerificationUrl(host: string): string | null {
  const normalized = normalizeSourceControlAuthHost(host);
  return normalized === null ? null : `https://${normalized}/login/device`;
}

const AZURE_DEVOPS_ORGANIZATION_NAME_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/u;
const RESERVED_AZURE_DEVOPS_SUBDOMAINS = new Set(["vs-ssh", "vssps", "app"]);
const SAFE_AZURE_ACCOUNT_USERNAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+@#-]{0,253}$/u;

/**
 * Normalizes an Azure DevOps organization identifier from a bare organization
 * name (`contoso`), a `dev.azure.com` URL (`https://dev.azure.com/contoso`),
 * or a legacy Visual Studio URL (`https://contoso.visualstudio.com`).
 * Rejects non-HTTPS schemes, untrusted hosts, ports, credentials, extra path
 * segments, queries, fragments, and shell-unsafe characters.
 */
export function normalizeAzureDevOpsOrganization(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0 || trimmed.length > 265) {
    return null;
  }
  if (trimmed.startsWith("-") || hasAsciiControlChar(trimmed) || /\s/u.test(trimmed)) {
    return null;
  }

  if (
    trimmed.includes("://") ||
    trimmed.includes("/") ||
    /visualstudio\.com$/iu.test(trimmed) ||
    /^dev\.azure\.com$/iu.test(trimmed)
  ) {
    let candidate = trimmed;
    if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(candidate)) {
      if (!/^https:\/\//iu.test(candidate)) {
        return null;
      }
    } else {
      candidate = `https://${candidate}`;
    }

    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      return null;
    }

    if (
      parsed.protocol !== "https:" ||
      parsed.port.length > 0 ||
      parsed.username.length > 0 ||
      parsed.password.length > 0 ||
      parsed.search.length > 0 ||
      parsed.hash.length > 0
    ) {
      return null;
    }

    const hostname = parsed.hostname.toLowerCase();
    if (hostname === "dev.azure.com") {
      const segments = parsed.pathname.replace(/^\/+|\/+$/gu, "").split("/");
      if (segments.length !== 1) {
        return null;
      }
      const org = segments[0] ?? "";
      return AZURE_DEVOPS_ORGANIZATION_NAME_PATTERN.test(org) ? org : null;
    }

    if (hostname.endsWith(".visualstudio.com")) {
      if (parsed.pathname !== "" && parsed.pathname !== "/") {
        return null;
      }
      const subdomain = hostname.slice(0, -".visualstudio.com".length);
      if (
        subdomain.includes(".") ||
        RESERVED_AZURE_DEVOPS_SUBDOMAINS.has(subdomain) ||
        !AZURE_DEVOPS_ORGANIZATION_NAME_PATTERN.test(subdomain)
      ) {
        return null;
      }
      return subdomain;
    }

    return null;
  }

  return AZURE_DEVOPS_ORGANIZATION_NAME_PATTERN.test(trimmed) ? trimmed : null;
}

/** Build the canonical `https://dev.azure.com/<org>` URL for a validated org. */
export function buildAzureDevOpsOrganizationUrl(raw: string | null | undefined): string | null {
  const organization = normalizeAzureDevOpsOrganization(raw);
  return organization === null ? null : `https://dev.azure.com/${organization}`;
}

/**
 * Strictly allowlists official Microsoft Entra device-login URLs returned by
 * `az login --use-device-code` across commercial and Azure China clouds.
 */
export function normalizeAzureDevOpsDeviceVerificationUrl(
  rawUrl: string | null | undefined,
): string | null {
  const trimmed = rawUrl?.trim() ?? "";
  if (trimmed.length === 0 || hasAsciiControlChar(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.port.length > 0 ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (hostname !== "microsoft.com" && hostname !== "www.microsoft.com") {
    return null;
  }
  const pathname = parsed.pathname.replace(/\/+$/u, "").toLowerCase();
  if (pathname === "/devicelogin") {
    return "https://microsoft.com/devicelogin";
  }
  if (pathname === "/deviceloginchina") {
    return "https://microsoft.com/deviceloginchina";
  }
  return null;
}

/** Strict Entra username/UPN grammar safe across POSIX exec and Windows batch shims. */
export function isValidAzureDevOpsAccountUsername(username: string): boolean {
  return SAFE_AZURE_ACCOUNT_USERNAME_PATTERN.test(username);
}
