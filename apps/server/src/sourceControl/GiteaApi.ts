import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import {
  SourceControlProviderError,
  TrimmedNonEmptyString,
  type SourceControlHostAuthResult,
  type SourceControlProviderAccount,
  type SourceControlProviderAuth,
  type SourceControlProviderInfo,
  type SourceControlRepositoryCloneUrls,
  type SourceControlRepositoryVisibility,
} from "@threadlines/contracts";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { parseGitRemoteEndpoint, sanitizeBranchFragment } from "@threadlines/shared/git";
import { normalizeSourceControlAuthHost } from "@threadlines/shared/sourceControl";

import { ServerSecretStore } from "../auth/Services/ServerSecretStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as GiteaPullRequests from "./giteaPullRequests.ts";
import { collectTail } from "./responseTail.ts";
import * as SourceControlProvider from "./SourceControlProvider.ts";

export const GITEA_CREDENTIALS_SECRET_KEY = "source-control-gitea-credentials";
const CONTROL_CHAR_PATTERN = /[\r\n\0]/u;
const NO_REDIRECT_FETCH_INIT: globalThis.RequestInit = { redirect: "manual" };
const MAX_PULL_REQUEST_PAGES = 25;
const PULL_REQUEST_PAGE_SIZE = 50;
const MAX_REPOSITORY_PAGES = 10;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
// Process-wide semaphore serializing secret-store read-modify-write mutations
// across per-socket GiteaApi instances so concurrent Settings actions never
// overwrite each other's saved hosts.
const giteaSecretStoreSemaphore = Semaphore.makeUnsafe(1);

const aliasedConfigOption = <A>(
  threadlinesConfig: Config.Config<A>,
  badcodeConfig: Config.Config<A>,
  legacyT3CodeConfig: Config.Config<A>,
) =>
  Config.all({
    threadlines: threadlinesConfig.pipe(Config.option),
    badcode: badcodeConfig.pipe(Config.option),
    legacyT3Code: legacyT3CodeConfig.pipe(Config.option),
  }).pipe(
    Config.map(({ threadlines, badcode, legacyT3Code }) =>
      Option.isSome(threadlines) ? threadlines : Option.isSome(badcode) ? badcode : legacyT3Code,
    ),
  );

const GiteaApiEnvConfig = Config.all({
  host: aliasedConfigOption(
    Config.String("THREADLINES_GITEA_HOST"),
    Config.String("BADCODE_GITEA_HOST"),
    Config.String("T3CODE_GITEA_HOST"),
  ),
  token: aliasedConfigOption(
    Config.String("THREADLINES_GITEA_TOKEN"),
    Config.String("BADCODE_GITEA_TOKEN"),
    Config.String("T3CODE_GITEA_TOKEN"),
  ),
});

export class GiteaApiError extends Schema.TaggedError<GiteaApiError>()("GiteaApiError", {
  operation: Schema.String,
  detail: Schema.String,
  status: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Gitea API failed in ${this.operation}: ${this.detail}`;
  }
}
const isGiteaApiError = Schema.is(GiteaApiError);

const GiteaFlavorSchema = Schema.Literals(["gitea", "forgejo"]);
export type GiteaFlavor = typeof GiteaFlavorSchema.Type;

const PersistedGiteaHostSchema = Schema.Struct({
  host: TrimmedNonEmptyString,
  token: TrimmedNonEmptyString,
  login: Schema.optional(TrimmedNonEmptyString),
  flavor: Schema.optional(GiteaFlavorSchema),
});
type PersistedGiteaHost = typeof PersistedGiteaHostSchema.Type;

const PersistedGiteaCredentialsSchema = Schema.Struct({
  version: Schema.Literal(1),
  hosts: Schema.Array(PersistedGiteaHostSchema),
});

const decodePersistedGiteaCredentials = Schema.decodeUnknownOption(
  Schema.fromJsonString(PersistedGiteaCredentialsSchema),
);

export interface GiteaConfiguredHost {
  /** Exact normalized HTTPS authority (`hostname` or `hostname:port`, default `:443` stripped). */
  readonly host: string;
  readonly token: string;
  readonly login?: string;
  readonly flavor?: GiteaFlavor;
  readonly source: "saved" | "env";
}

export interface GiteaRepositoryLocator {
  /** Exact normalized HTTPS authority for the instance. */
  readonly host: string;
  readonly owner: string;
  readonly repo: string;
}

const RawGiteaUserSchema = Schema.Struct({
  login: Schema.optional(Schema.NullOr(Schema.String)),
  username: Schema.optional(Schema.NullOr(Schema.String)),
  full_name: Schema.optional(Schema.NullOr(Schema.String)),
});

const RawGiteaVersionSchema = Schema.Struct({
  version: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeRawGiteaVersionJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(RawGiteaVersionSchema),
);

const RawGiteaRepositorySchema = Schema.Struct({
  full_name: TrimmedNonEmptyString,
  html_url: TrimmedNonEmptyString,
  clone_url: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  ssh_url: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  default_branch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  updated_at: Schema.optional(Schema.NullOr(Schema.String)),
});

const RawGiteaRepositoryListSchema = Schema.Array(RawGiteaRepositorySchema);

export interface GiteaApiResponse {
  readonly status: number;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
  /** Only with `lastBytes`: the start was left out. */
  readonly truncated?: boolean;
}

export interface GiteaApiShape {
  readonly listConfiguredHosts: Effect.Effect<ReadonlyArray<GiteaConfiguredHost>>;
  readonly probeAuth: Effect.Effect<SourceControlProviderAuth>;
  readonly signInWithToken: (input: {
    readonly host?: string;
    readonly token: string;
  }) => Effect.Effect<SourceControlHostAuthResult, SourceControlProviderError>;
  readonly signOut: (input: {
    readonly host: string;
  }) => Effect.Effect<SourceControlHostAuthResult, SourceControlProviderError>;
  readonly refineUnknownRemote: (input: {
    readonly remoteUrl: string;
  }) => Effect.Effect<SourceControlProviderInfo | null>;
  readonly request: (input: {
    readonly host: string;
    readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    readonly path: string;
    readonly body?: string;
    readonly accept?: string;
    /** Read only the end of the answer. A job's log can be tens of megabytes. */
    readonly lastBytes?: number;
  }) => Effect.Effect<GiteaApiResponse, GiteaApiError>;
  readonly listPullRequests: (input: {
    readonly cwd: string;
    readonly context?: SourceControlProvider.SourceControlProviderContext;
    readonly headSelector: string;
    readonly source?: SourceControlProvider.SourceControlRefSelector;
    readonly state: "open" | "closed" | "merged" | "all";
    readonly limit?: number;
  }) => Effect.Effect<
    ReadonlyArray<GiteaPullRequests.NormalizedGiteaPullRequestRecord>,
    GiteaApiError
  >;
  readonly listRecentMergedPullRequests: (input: {
    readonly cwd: string;
    readonly context?: SourceControlProvider.SourceControlProviderContext;
    readonly limit: number;
  }) => Effect.Effect<ReadonlyArray<SourceControlProvider.ChangeRequestSample>, GiteaApiError>;
  readonly getPullRequest: (input: {
    readonly cwd: string;
    readonly context?: SourceControlProvider.SourceControlProviderContext;
    readonly reference: string;
  }) => Effect.Effect<GiteaPullRequests.NormalizedGiteaPullRequestRecord, GiteaApiError>;
  readonly createPullRequest: (input: {
    readonly cwd: string;
    readonly context?: SourceControlProvider.SourceControlProviderContext;
    readonly baseBranch: string;
    readonly headSelector: string;
    readonly source?: SourceControlProvider.SourceControlRefSelector;
    readonly target?: SourceControlProvider.SourceControlRefSelector;
    readonly title: string;
    readonly bodyFile: string;
    readonly draft?: boolean;
  }) => Effect.Effect<void, GiteaApiError>;
  readonly getRepositoryCloneUrls: (input: {
    readonly cwd: string;
    readonly host?: string;
    readonly context?: SourceControlProvider.SourceControlProviderContext;
    readonly repository: string;
  }) => Effect.Effect<SourceControlRepositoryCloneUrls, GiteaApiError>;
  readonly listRepositories: (input: {
    readonly cwd: string;
    readonly host?: string;
    readonly limit?: number;
  }) => Effect.Effect<ReadonlyArray<SourceControlRepositoryCloneUrls>, GiteaApiError>;
  readonly createRepository: (input: {
    readonly cwd: string;
    readonly host?: string;
    readonly repository: string;
    readonly visibility: SourceControlRepositoryVisibility;
    readonly description?: string;
    readonly team?: string;
  }) => Effect.Effect<SourceControlRepositoryCloneUrls, GiteaApiError>;
  readonly getDefaultBranch: (input: {
    readonly cwd: string;
    readonly context?: SourceControlProvider.SourceControlProviderContext;
  }) => Effect.Effect<string | null, GiteaApiError>;
  readonly checkoutPullRequest: (input: {
    readonly cwd: string;
    readonly context?: SourceControlProvider.SourceControlProviderContext;
    readonly reference: string;
    readonly force?: boolean;
  }) => Effect.Effect<void, GiteaApiError>;
}

export class GiteaApi extends Context.Service<GiteaApi, GiteaApiShape>()(
  "threadlines/source-control/GiteaApi",
) {}

/**
 * Normalize a Gitea/Forgejo host string into an exact lowercase HTTPS authority
 * (`hostname` or `hostname:port` with default `:443` stripped). Never collapses
 * distinct domains onto another provider's host.
 */
export function normalizeGiteaAuthority(rawHost: string | null | undefined): string | null {
  if (!rawHost) {
    return null;
  }
  return normalizeSourceControlAuthHost(rawHost);
}

function authorityHostname(authority: string): string {
  try {
    return new URL(`https://${authority}`).hostname.toLowerCase();
  } catch {
    return authority.replace(/:\d+$/u, "").toLowerCase();
  }
}

export function giteaDisplayNameForHost(authority: string, flavor?: GiteaFlavor): string {
  const hostname = authorityHostname(authority);
  if (hostname === "codeberg.org") {
    return "Codeberg";
  }
  if (flavor === "forgejo" || hostname.includes("forgejo")) {
    return "Forgejo";
  }
  return "Gitea";
}

function detectFlavorFromVersion(
  versionString: string | null | undefined,
): GiteaFlavor | undefined {
  const lower = versionString?.trim().toLowerCase() ?? "";
  if (lower.includes("forgejo")) {
    return "forgejo";
  }
  if (lower.length > 0) {
    return "gitea";
  }
  return undefined;
}

function isValidPathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.startsWith("-") &&
    !CONTROL_CHAR_PATTERN.test(segment)
  );
}

export function parseGiteaRepositorySlug(
  raw: string,
): { readonly owner: string; readonly repo: string } | null {
  const trimmed = raw
    .trim()
    .replace(/^\/+/u, "")
    .replace(/\/+$/u, "")
    .replace(/\.git$/iu, "");
  const segments = trimmed.split("/").filter((segment) => segment.length > 0);
  if (segments.length !== 2) {
    return null;
  }
  const [owner, repo] = segments;
  if (!owner || !repo || !isValidPathSegment(owner) || !isValidPathSegment(repo)) {
    return null;
  }
  return { owner, repo };
}

/**
 * Match a Git remote URL (HTTPS or SSH, including custom SSH ports such as
 * `ssh://git@forge.example:2222/team/app.git`) against configured Gitea HTTPS
 * authorities.
 *
 * - Exact authority match (`host` or `host:port`) always wins.
 * - For SSH remotes (which carry an SSH port rather than the HTTPS port), a
 *   hostname-only match succeeds ONLY when exactly one configured authority
 *   shares that hostname; multiple HTTPS ports on the same hostname are treated
 *   as ambiguous rather than guessing.
 */
function extractHttpRemoteAuthority(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  if (!/^https?:\/\//iu.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    return normalizeGiteaAuthority(parsed.host);
  } catch {
    return null;
  }
}

type ConfiguredGiteaHostMatch =
  | { readonly kind: "matched"; readonly host: GiteaConfiguredHost }
  | {
      readonly kind: "ambiguous";
      readonly hostname: string;
      readonly candidates: ReadonlyArray<string>;
    }
  | { readonly kind: "unmatched" };

function matchConfiguredGiteaHostDetailed(
  remoteUrl: string,
  configuredHosts: ReadonlyArray<GiteaConfiguredHost>,
): ConfiguredGiteaHostMatch {
  const endpoint = parseGitRemoteEndpoint(remoteUrl);
  if (endpoint === null) {
    return { kind: "unmatched" };
  }
  const normalizedHttpAuthority = extractHttpRemoteAuthority(remoteUrl);

  if (normalizedHttpAuthority !== null) {
    const exact = configuredHosts.find((entry) => entry.host === normalizedHttpAuthority);
    return exact ? { kind: "matched", host: exact } : { kind: "unmatched" };
  }

  // SSH remote: endpoint.host is hostname only (parseGitRemoteEndpoint strips SSH port).
  const sshHostname = authorityHostname(endpoint.host.trim().toLowerCase());
  const hostnameMatches = configuredHosts.filter(
    (entry) => authorityHostname(entry.host) === sshHostname,
  );
  if (hostnameMatches.length === 1) {
    return { kind: "matched", host: hostnameMatches[0]! };
  }
  if (hostnameMatches.length > 1) {
    return {
      kind: "ambiguous",
      hostname: sshHostname,
      candidates: hostnameMatches.map((entry) => entry.host),
    };
  }
  return { kind: "unmatched" };
}

export function matchConfiguredGiteaHost(
  remoteUrl: string,
  configuredHosts: ReadonlyArray<GiteaConfiguredHost>,
): GiteaConfiguredHost | null {
  const result = matchConfiguredGiteaHostDetailed(remoteUrl, configuredHosts);
  return result.kind === "matched" ? result.host : null;
}

function parseRemoteOwnerAndRepo(remoteUrl: string): {
  readonly host: string;
  readonly isHttp: boolean;
  readonly owner: string;
  readonly repo: string;
} | null {
  const endpoint = parseGitRemoteEndpoint(remoteUrl);
  if (endpoint === null) {
    return null;
  }
  const slug = parseGiteaRepositorySlug(endpoint.path);
  if (slug === null) {
    return null;
  }
  const httpAuthority = extractHttpRemoteAuthority(remoteUrl);
  return {
    host: httpAuthority ?? endpoint.host.trim().toLowerCase(),
    isHttp: httpAuthority !== null,
    owner: slug.owner,
    repo: slug.repo,
  };
}

function parsePullRequestReference(reference: string): {
  readonly index: string;
  readonly locator: GiteaRepositoryLocator | null;
} | null {
  const trimmed = reference.trim();
  const numeric = /^#?(\d+)$/u.exec(trimmed);
  if (numeric?.[1]) {
    return { index: numeric[1], locator: null };
  }
  if (/^https:\/\//iu.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const host = normalizeGiteaAuthority(parsed.host);
      const match = /^\/([^/]+)\/([^/]+)\/pulls\/(\d+)(?:\/.*)?$/iu.exec(parsed.pathname);
      if (host !== null && match?.[1] && match[2] && match[3]) {
        const owner = decodeURIComponent(match[1]);
        const repo = decodeURIComponent(match[2]);
        if (isValidPathSegment(owner) && isValidPathSegment(repo)) {
          return { index: match[3], locator: { host, owner, repo } };
        }
      }
    } catch {
      return null;
    }
  }
  const urlMatch = /\/pulls\/(\d+)(?:[/?#].*)?$/iu.exec(trimmed);
  if (urlMatch?.[1]) {
    return { index: urlMatch[1], locator: null };
  }
  return null;
}

function parseNextLinkHeader(linkHeader: string | undefined): string | null {
  if (!linkHeader) {
    return null;
  }
  for (const part of linkHeader.split(",")) {
    const match = /^\s*<([^>]+)>\s*;\s*rel\s*=\s*"?next"?/iu.exec(part);
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  return null;
}

function apiBaseUrlForAuthority(authority: string): string {
  return `https://${authority}/api/v1`;
}

function resolveSameOriginApiUrl(
  operation: string,
  authority: string,
  pathOrUrl: string,
): Effect.Effect<string, GiteaApiError> {
  const baseUrl = apiBaseUrlForAuthority(authority);
  const expectedOrigin = `https://${authority}`;
  const trimmed = pathOrUrl.trim();
  if (trimmed.length === 0 || CONTROL_CHAR_PATTERN.test(trimmed)) {
    return Effect.fail(
      new GiteaApiError({
        operation,
        detail: "Gitea API request path is invalid.",
      }),
    );
  }
  let resolved: URL;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)) {
      resolved = new URL(trimmed);
    } else if (/^\/api\/v1(?:\/|\?|$)/iu.test(trimmed)) {
      resolved = new URL(trimmed, expectedOrigin);
    } else {
      resolved = new URL(`${baseUrl}${trimmed.startsWith("/") ? trimmed : `/${trimmed}`}`);
    }
  } catch {
    return Effect.fail(
      new GiteaApiError({
        operation,
        detail: `Invalid Gitea API URL: ${trimmed}`,
      }),
    );
  }
  if (
    resolved.protocol !== "https:" ||
    resolved.origin.toLowerCase() !== expectedOrigin.toLowerCase() ||
    resolved.username.length > 0 ||
    resolved.password.length > 0
  ) {
    return Effect.fail(
      new GiteaApiError({
        operation,
        detail: `Refused to send Gitea credentials to unexpected origin ${resolved.origin}.`,
      }),
    );
  }
  return Effect.succeed(resolved.toString());
}

function providerError(
  operation: string,
  detail: string,
  cause?: unknown,
): SourceControlProviderError {
  return new SourceControlProviderError({
    provider: "gitea",
    operation,
    detail,
    ...(cause !== undefined ? { cause } : {}),
  });
}

function normalizeCloneUrls(
  raw: Schema.Schema.Type<typeof RawGiteaRepositorySchema>,
): SourceControlRepositoryCloneUrls {
  const httpsUrl = raw.clone_url ?? `${raw.html_url}.git`;
  const sshUrl = raw.ssh_url ?? httpsUrl;
  return {
    nameWithOwner: raw.full_name,
    url: httpsUrl,
    sshUrl,
    ...(raw.default_branch ? { defaultBranch: raw.default_branch } : {}),
  };
}

function shouldPreferSshRemote(remoteUrl: string | null): boolean {
  if (!remoteUrl) return false;
  const trimmed = remoteUrl.trim();
  return (
    /^ssh:\/\//iu.test(trimmed) ||
    (!/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) && trimmed.includes(":"))
  );
}

function forkCheckoutBranchName(pullRequestNumber: number, headBranch: string): string {
  const fragment =
    sanitizeBranchFragment(headBranch)
      .replaceAll("/", "-")
      .replace(/-+/gu, "-")
      .replace(/^-|-$/gu, "") || `pr-${pullRequestNumber}`;
  return `pr-${pullRequestNumber}-${fragment}`;
}

function hasWipTitlePrefix(title: string): boolean {
  return /^(?:\[\s*wip\s*\]|wip\s*:|draft\s*:)/iu.test(title.trim());
}

function matchesPullRequestFilter(
  pr: GiteaPullRequests.NormalizedGiteaPullRequestRecord,
  input: {
    readonly headBranch: string;
    readonly expectedSourceOwner: string | null;
    readonly expectedSourceRepo: string | null;
    readonly state: "open" | "closed" | "merged" | "all";
  },
): boolean {
  if (input.state !== "all" && pr.state !== input.state) {
    return false;
  }
  if (pr.headRefName !== input.headBranch) {
    return false;
  }
  if (input.expectedSourceRepo !== null) {
    const actualRepo = pr.headRepositoryNameWithOwner?.toLowerCase() ?? null;
    if (actualRepo === null || actualRepo !== input.expectedSourceRepo.toLowerCase()) {
      return false;
    }
  }
  if (input.expectedSourceOwner !== null) {
    const actualOwner = pr.headRepositoryOwnerLogin?.toLowerCase() ?? null;
    if (actualOwner === null || actualOwner !== input.expectedSourceOwner.toLowerCase()) {
      return false;
    }
  }
  return true;
}

export function readEnvGiteaConfiguredHost(): Effect.Effect<GiteaConfiguredHost | null> {
  return Effect.gen(function* () {
    const env = yield* Effect.gen(function* () {
      return yield* GiteaApiEnvConfig;
    }).pipe(
      Effect.catch(() =>
        Effect.succeed({ host: Option.none<string>(), token: Option.none<string>() }),
      ),
    );
    const rawHost = Option.getOrNull(env.host)?.trim() ?? "";
    const rawToken = Option.getOrNull(env.token)?.trim() ?? "";
    if (rawHost.length === 0 || rawToken.length === 0) {
      return null;
    }
    const authority = normalizeGiteaAuthority(rawHost);
    if (authority === null || CONTROL_CHAR_PATTERN.test(rawToken)) {
      return null;
    }
    return {
      host: authority,
      token: rawToken,
      source: "env",
    } satisfies GiteaConfiguredHost;
  });
}

function decodeStoredGiteaHostsFromBytes(
  rawBytes: Uint8Array,
): Option.Option<ReadonlyArray<GiteaConfiguredHost>> {
  const decoded = decodePersistedGiteaCredentials(textDecoder.decode(rawBytes));
  if (Option.isNone(decoded)) {
    return Option.none();
  }
  const byHost = new Map<string, GiteaConfiguredHost>();
  for (const entry of decoded.value.hosts) {
    const authority = normalizeGiteaAuthority(entry.host);
    const token = entry.token.trim();
    if (authority === null || token.length === 0 || CONTROL_CHAR_PATTERN.test(token)) {
      continue;
    }
    byHost.set(authority, {
      host: authority,
      token,
      ...(entry.login ? { login: entry.login } : {}),
      ...(entry.flavor ? { flavor: entry.flavor } : {}),
      source: "saved",
    });
  }
  return Option.some([...byHost.values()]);
}

function readStoredGiteaConfiguredHostsStrict(
  operation: string,
  secretStore: Context.Service.Shape<typeof ServerSecretStore>,
): Effect.Effect<ReadonlyArray<GiteaConfiguredHost>, SourceControlProviderError> {
  return Effect.gen(function* () {
    const rawBytes = yield* secretStore
      .get(GITEA_CREDENTIALS_SECRET_KEY)
      .pipe(
        Effect.mapError((cause) =>
          providerError(
            operation,
            "Could not read existing Gitea credentials from server secret storage. Existing credentials were not modified.",
            cause,
          ),
        ),
      );
    if (rawBytes === null) {
      return [];
    }
    const decoded = decodeStoredGiteaHostsFromBytes(rawBytes);
    if (Option.isNone(decoded)) {
      return yield* providerError(
        operation,
        "Saved Gitea credentials in server secret storage could not be decoded. Existing credentials were not modified.",
      );
    }
    return decoded.value;
  });
}

export function readStoredGiteaConfiguredHosts(
  secretStore: Option.Option<Context.Service.Shape<typeof ServerSecretStore>>,
): Effect.Effect<ReadonlyArray<GiteaConfiguredHost>> {
  return Effect.gen(function* () {
    if (Option.isNone(secretStore)) {
      return [];
    }
    const rawBytes = yield* secretStore.value
      .get(GITEA_CREDENTIALS_SECRET_KEY)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (rawBytes === null) {
      return [];
    }
    return Option.getOrElse(decodeStoredGiteaHostsFromBytes(rawBytes), () => []);
  });
}

export function readAllConfiguredGiteaHosts(
  secretStore: Option.Option<Context.Service.Shape<typeof ServerSecretStore>>,
): Effect.Effect<ReadonlyArray<GiteaConfiguredHost>> {
  return Effect.gen(function* () {
    const [envHost, savedHosts] = yield* Effect.all([
      readEnvGiteaConfiguredHost(),
      readStoredGiteaConfiguredHosts(secretStore),
    ]);
    const byHost = new Map<string, GiteaConfiguredHost>();
    for (const saved of savedHosts) {
      byHost.set(saved.host, saved);
    }
    // Env configuration takes precedence for its exact host authority.
    if (envHost !== null) {
      byHost.set(envHost.host, envHost);
    }
    return [...byHost.values()].toSorted((left, right) => left.host.localeCompare(right.host));
  });
}

export const make = Effect.fn("makeGiteaApi")(function* () {
  const envConfiguredHost = yield* readEnvGiteaConfiguredHost();
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const vcsRegistry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const secretStore = yield* Effect.serviceOption(ServerSecretStore);

  const listConfiguredHosts: Effect.Effect<ReadonlyArray<GiteaConfiguredHost>> = Effect.gen(
    function* () {
      const savedHosts = yield* readStoredGiteaConfiguredHosts(secretStore);
      const byHost = new Map<string, GiteaConfiguredHost>();
      for (const saved of savedHosts) {
        byHost.set(saved.host, saved);
      }
      if (envConfiguredHost !== null) {
        byHost.set(envConfiguredHost.host, envConfiguredHost);
      }
      return [...byHost.values()].toSorted((left, right) => left.host.localeCompare(right.host));
    },
  );

  const executeRawRequest = (input: {
    readonly operation: string;
    readonly host: string;
    readonly token: string;
    readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    readonly path: string;
    readonly body?: string;
    readonly accept?: string;
    readonly lastBytes?: number;
  }): Effect.Effect<GiteaApiResponse, GiteaApiError> =>
    Effect.gen(function* () {
      const url = yield* resolveSameOriginApiUrl(input.operation, input.host, input.path);
      let req = HttpClientRequest.make(input.method)(url).pipe(
        HttpClientRequest.setHeader("Authorization", `token ${input.token}`),
        HttpClientRequest.setHeader("Accept", input.accept ?? "application/json"),
      );
      if (input.body !== undefined) {
        req = HttpClientRequest.bodyText(req, input.body, "application/json");
      }
      const execute = (request: HttpClientRequest.HttpClientRequest) =>
        httpClient.execute(request).pipe(
          Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT_FETCH_INIT),
          Effect.mapError(
            (cause) =>
              new GiteaApiError({
                operation: input.operation,
                detail:
                  cause instanceof Error && cause.message.trim().length > 0
                    ? `Could not reach https://${input.host}: ${cause.message.trim()}`
                    : `Could not reach https://${input.host}.`,
                cause,
              }),
          ),
        );
      let response = yield* execute(
        input.lastBytes === undefined
          ? req
          : HttpClientRequest.setHeader(req, "Range", `bytes=-${input.lastBytes}`),
      );
      // Both know "the last bytes" of a log but not of every file. The whole is cut down below.
      if (response.status === 416 && input.lastBytes !== undefined) response = yield* execute(req);
      const unreadable = (cause: unknown) =>
        new GiteaApiError({
          operation: input.operation,
          status: response.status,
          detail: `Gitea host ${input.host} returned an unreadable response body.`,
          cause,
        });
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(response.headers)) {
        if (typeof value === "string") {
          headers[key.toLowerCase()] = value;
        }
      }
      if (input.lastBytes !== undefined && response.status >= 200 && response.status < 300) {
        const { text, dropped } = yield* collectTail(response.stream, input.lastBytes).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "EmptyBodyError",
            () => Effect.succeed({ text: "", dropped: false }),
          ),
          Effect.mapError(unreadable),
        );
        const start = /^bytes (\d+)-/u.exec(headers["content-range"] ?? "")?.[1];
        return {
          status: response.status,
          body: text,
          headers,
          truncated: dropped || (start !== undefined && Number(start) > 0),
        };
      }
      const body = yield* response.text.pipe(Effect.mapError(unreadable));
      if (response.status >= 300 && response.status < 400) {
        return yield* new GiteaApiError({
          operation: input.operation,
          status: response.status,
          detail: `Gitea host ${input.host} redirected the API request (HTTP ${response.status}). Check the configured hostname.`,
        });
      }
      if (response.status < 200 || response.status >= 300) {
        let serverMessage = "";
        try {
          const parsed = JSON.parse(body) as { message?: unknown };
          if (typeof parsed.message === "string" && parsed.message.trim().length > 0) {
            serverMessage = `: ${parsed.message.trim()}`;
          }
        } catch {
          // Ignore non-JSON error payloads.
        }
        return yield* new GiteaApiError({
          operation: input.operation,
          status: response.status,
          detail: `Gitea host ${input.host} returned HTTP ${response.status}${serverMessage}.`,
        });
      }
      return { status: response.status, body, headers };
    });

  const requireHostCredentials = (
    operation: string,
    host: string,
  ): Effect.Effect<GiteaConfiguredHost, GiteaApiError> =>
    Effect.gen(function* () {
      const authority = normalizeGiteaAuthority(host);
      if (authority === null) {
        return yield* new GiteaApiError({
          operation,
          detail: `Invalid Gitea/Forgejo host "${host}".`,
        });
      }
      const hosts = yield* listConfiguredHosts;
      const found = hosts.find((entry) => entry.host === authority);
      if (!found) {
        return yield* new GiteaApiError({
          operation,
          detail: `Not signed in to Gitea/Forgejo host "${authority}". Sign in from Settings -> Source Control.`,
        });
      }
      return found;
    });

  const executeAuthorizedJson = <S extends Schema.Top & { readonly DecodingServices: never }>(
    operation: string,
    host: string,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    schema: S,
    body?: unknown,
  ): Effect.Effect<
    {
      readonly data: S["Type"];
      readonly headers: Readonly<Record<string, string>>;
      readonly credentials: GiteaConfiguredHost;
    },
    GiteaApiError
  > =>
    Effect.gen(function* () {
      const creds = yield* requireHostCredentials(operation, host);
      const response = yield* executeRawRequest({
        operation,
        host: creds.host,
        token: creds.token,
        method,
        path,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const decoded = Schema.decodeUnknownResult(Schema.fromJsonString(schema))(response.body);
      if (Result.isFailure(decoded)) {
        return yield* new GiteaApiError({
          operation,
          status: response.status,
          detail: `Gitea host ${creds.host} returned unexpected JSON.`,
          cause: decoded.failure,
        });
      }
      return { data: decoded.success, headers: response.headers, credentials: creds };
    });

  const verifyHostCredentials = (candidate: GiteaConfiguredHost) =>
    Effect.gen(function* () {
      const userResult = yield* Effect.result(
        executeRawRequest({
          operation: "verifyCredentials",
          host: candidate.host,
          token: candidate.token,
          method: "GET",
          path: "/user",
        }),
      );
      if (Result.isFailure(userResult)) {
        const err = userResult.failure;
        const isAuthFailure = err.status === 401 || err.status === 403;
        return {
          account: {
            host: candidate.host,
            account: candidate.login ? Option.some(candidate.login) : Option.none(),
            status: isAuthFailure ? ("unauthenticated" as const) : ("unknown" as const),
            source: candidate.source,
            detail: Option.some(err.detail),
          } satisfies SourceControlProviderAccount,
          login: null as string | null,
          flavor: candidate.flavor,
        };
      }
      const decodedUser = Schema.decodeUnknownResult(Schema.fromJsonString(RawGiteaUserSchema))(
        userResult.success.body,
      );
      if (Result.isFailure(decodedUser)) {
        return {
          account: {
            host: candidate.host,
            account: Option.none(),
            status: "unknown" as const,
            source: candidate.source,
            detail: Option.some(
              `Host ${candidate.host} did not return a valid Gitea user payload.`,
            ),
          } satisfies SourceControlProviderAccount,
          login: null as string | null,
          flavor: candidate.flavor,
        };
      }
      const login =
        decodedUser.success.login?.trim() || decodedUser.success.username?.trim() || null;
      if (login === null) {
        return {
          account: {
            host: candidate.host,
            account: Option.none(),
            status: "unknown" as const,
            source: candidate.source,
            detail: Option.some(`Host ${candidate.host} returned a user without a login name.`),
          } satisfies SourceControlProviderAccount,
          login: null as string | null,
          flavor: candidate.flavor,
        };
      }

      // Probe /api/v1/version opportunistically to tell Forgejo from Gitea for custom domains.
      const flavor = yield* executeRawRequest({
        operation: "probeVersion",
        host: candidate.host,
        token: candidate.token,
        method: "GET",
        path: "/version",
      }).pipe(
        Effect.map((res) => {
          const parsed = decodeRawGiteaVersionJson(res.body);
          return Option.isSome(parsed)
            ? (detectFlavorFromVersion(parsed.value.version) ?? candidate.flavor)
            : candidate.flavor;
        }),
        Effect.catch(() => Effect.succeed(candidate.flavor)),
      );

      const envSuffix = candidate.source === "env" ? " (via THREADLINES_GITEA_TOKEN)" : "";
      return {
        account: {
          host: candidate.host,
          account: Option.some(login),
          status: "authenticated" as const,
          active: true,
          source: candidate.source,
          detail: Option.some(`Signed in as ${login} on ${candidate.host}${envSuffix}.`),
        } satisfies SourceControlProviderAccount,
        login,
        flavor,
      };
    });

  const resolveSingleHostForHostlessCall = (
    operation: string,
    explicitHost: string | undefined,
  ): Effect.Effect<string, GiteaApiError> =>
    Effect.gen(function* () {
      if (explicitHost !== undefined && explicitHost.trim().length > 0) {
        const normalized = normalizeGiteaAuthority(explicitHost);
        if (normalized === null) {
          return yield* new GiteaApiError({
            operation,
            detail: `Invalid Gitea/Forgejo host "${explicitHost}".`,
          });
        }
        return normalized;
      }
      const hosts = yield* listConfiguredHosts;
      if (hosts.length === 1 && hosts[0]) {
        return hosts[0].host;
      }
      if (hosts.length === 0) {
        return yield* new GiteaApiError({
          operation,
          detail:
            "No Gitea or Forgejo host is configured. Sign in from Settings -> Source Control.",
        });
      }
      return yield* new GiteaApiError({
        operation,
        detail: "Multiple Gitea / Forgejo hosts are signed in. Select a host first.",
      });
    });

  const resolveRepositoryFromContextOrRemotes = Effect.fn("GiteaApi.resolveRepository")(
    function* (input: {
      readonly operation: string;
      readonly cwd: string;
      readonly host?: string;
      readonly context?: SourceControlProvider.SourceControlProviderContext;
      readonly repository?: string;
    }): Effect.fn.Return<GiteaRepositoryLocator, GiteaApiError> {
      const configuredHosts = yield* listConfiguredHosts;

      if (input.repository !== undefined) {
        const slug = parseGiteaRepositorySlug(input.repository);
        if (slug === null) {
          return yield* new GiteaApiError({
            operation: input.operation,
            detail: "Enter a Gitea / Forgejo repository as owner/repo.",
          });
        }
        let hostFromContext: string | null = null;
        if (input.context?.provider.kind === "gitea") {
          const match = matchConfiguredGiteaHostDetailed(input.context.remoteUrl, configuredHosts);
          if (match.kind === "ambiguous") {
            return yield* new GiteaApiError({
              operation: input.operation,
              detail: `Multiple Gitea / Forgejo hosts match SSH hostname "${match.hostname}" (${match.candidates.join(", ")}). Use an HTTPS remote URL with an explicit port or keep a single host for this hostname.`,
            });
          }
          hostFromContext =
            match.kind === "matched"
              ? match.host.host
              : normalizeGiteaAuthority(input.context.provider.baseUrl);
        }
        const host =
          input.host !== undefined
            ? yield* resolveSingleHostForHostlessCall(input.operation, input.host)
            : hostFromContext !== null
              ? hostFromContext
              : yield* resolveSingleHostForHostlessCall(input.operation, undefined);
        return { host, owner: slug.owner, repo: slug.repo };
      }

      if (input.context !== undefined) {
        if (input.context.provider.kind !== "gitea") {
          return yield* new GiteaApiError({
            operation: input.operation,
            detail: `Remote "${input.context.remoteName}" is not a Gitea or Forgejo repository.`,
          });
        }
        const parsed = parseRemoteOwnerAndRepo(input.context.remoteUrl);
        if (parsed === null) {
          return yield* new GiteaApiError({
            operation: input.operation,
            detail: `Could not parse owner/repo from Gitea remote "${input.context.remoteName}".`,
          });
        }
        const match = matchConfiguredGiteaHostDetailed(input.context.remoteUrl, configuredHosts);
        if (match.kind === "ambiguous") {
          return yield* new GiteaApiError({
            operation: input.operation,
            detail: `Multiple Gitea / Forgejo hosts match SSH remote "${input.context.remoteName}" (${match.candidates.join(", ")}). Use an HTTPS remote URL with an explicit port or keep a single host for this hostname.`,
          });
        }
        const host =
          (match.kind === "matched" ? match.host.host : null) ??
          (parsed.isHttp
            ? normalizeGiteaAuthority(parsed.host)
            : normalizeGiteaAuthority(input.context.provider.baseUrl));
        if (host === null) {
          return yield* new GiteaApiError({
            operation: input.operation,
            detail: `Could not determine HTTPS authority for Gitea remote "${input.context.remoteName}". Sign in to this host in Settings -> Source Control.`,
          });
        }
        return { host, owner: parsed.owner, repo: parsed.repo };
      }

      const handle = yield* vcsRegistry.resolve({ cwd: input.cwd }).pipe(
        Effect.mapError(
          (cause) =>
            new GiteaApiError({
              operation: input.operation,
              detail: `Failed to resolve VCS repository for ${input.cwd}.`,
              cause,
            }),
        ),
      );
      const remotes = yield* handle.driver.listRemotes(input.cwd).pipe(
        Effect.mapError(
          (cause) =>
            new GiteaApiError({
              operation: input.operation,
              detail: `Failed to list remotes for ${input.cwd}.`,
              cause,
            }),
        ),
      );

      for (const remote of remotes.remotes) {
        const parsed = parseRemoteOwnerAndRepo(remote.url);
        if (parsed === null) continue;
        const match = matchConfiguredGiteaHostDetailed(remote.url, configuredHosts);
        if (match.kind === "ambiguous") {
          return yield* new GiteaApiError({
            operation: input.operation,
            detail: `Multiple Gitea / Forgejo hosts match SSH remote "${remote.name}" (${match.candidates.join(", ")}). Use an HTTPS remote URL with an explicit port or keep a single host for this hostname.`,
          });
        }
        if (match.kind === "matched") {
          return { host: match.host.host, owner: parsed.owner, repo: parsed.repo };
        }
        const hostname = authorityHostname(parsed.host);
        if (
          hostname === "codeberg.org" ||
          hostname.includes("gitea") ||
          hostname.includes("forgejo")
        ) {
          const authority = parsed.isHttp ? normalizeGiteaAuthority(parsed.host) : hostname;
          if (authority !== null) {
            return { host: authority, owner: parsed.owner, repo: parsed.repo };
          }
        }
      }

      return yield* new GiteaApiError({
        operation: input.operation,
        detail: `No Gitea or Forgejo remote was detected for ${input.cwd}.`,
      });
    },
  );

  const remoteMatchesBaseRepository = (
    remoteUrl: string,
    baseRepository: GiteaRepositoryLocator,
    configuredHosts: ReadonlyArray<GiteaConfiguredHost>,
  ): boolean => {
    const parsed = parseRemoteOwnerAndRepo(remoteUrl);
    if (parsed === null) return false;
    if (
      parsed.owner.toLowerCase() !== baseRepository.owner.toLowerCase() ||
      parsed.repo.toLowerCase() !== baseRepository.repo.toLowerCase()
    ) {
      return false;
    }
    if (parsed.isHttp) {
      return normalizeGiteaAuthority(parsed.host) === baseRepository.host;
    }
    const match = matchConfiguredGiteaHostDetailed(remoteUrl, configuredHosts);
    if (match.kind === "matched") {
      return match.host.host === baseRepository.host;
    }
    if (match.kind === "ambiguous") {
      return false;
    }
    return authorityHostname(parsed.host) === baseRepository.host;
  };

  /**
   * Find the local git remote pointing at the PR's base repository (matching BOTH
   * exact HTTPS host authority and owner/repo) so fork or multi-port checkouts
   * never fetch `refs/pull/<n>/head` from the wrong remote or instance.
   */
  const resolveBaseRepositoryRemote = Effect.fn("GiteaApi.resolveBaseRepositoryRemote")(
    function* (input: {
      readonly cwd: string;
      readonly context?: SourceControlProvider.SourceControlProviderContext;
      readonly baseRepository: GiteaRepositoryLocator;
    }) {
      const configuredHosts = yield* listConfiguredHosts;
      if (
        input.context?.provider.kind === "gitea" &&
        remoteMatchesBaseRepository(input.context.remoteUrl, input.baseRepository, configuredHosts)
      ) {
        return input.context.remoteName;
      }

      const handle = yield* vcsRegistry.resolve({ cwd: input.cwd }).pipe(
        Effect.mapError(
          (cause) =>
            new GiteaApiError({
              operation: "checkoutPullRequest",
              detail: `Failed to resolve VCS repository for ${input.cwd}.`,
              cause,
            }),
        ),
      );
      const remotes = yield* handle.driver.listRemotes(input.cwd).pipe(
        Effect.mapError(
          (cause) =>
            new GiteaApiError({
              operation: "checkoutPullRequest",
              detail: `Failed to list remotes for ${input.cwd}.`,
              cause,
            }),
        ),
      );
      for (const remote of remotes.remotes) {
        if (remoteMatchesBaseRepository(remote.url, input.baseRepository, configuredHosts)) {
          return remote.name;
        }
      }

      // No existing remote points at the base repository: fetch its clone URLs and ensure a remote.
      const { data: repoData } = yield* executeAuthorizedJson(
        "checkoutPullRequest",
        input.baseRepository.host,
        "GET",
        `/repos/${encodeURIComponent(input.baseRepository.owner)}/${encodeURIComponent(input.baseRepository.repo)}`,
        RawGiteaRepositorySchema,
      );
      const cloneUrls = normalizeCloneUrls(repoData);
      const originRemoteUrl = yield* git
        .readConfigValue(input.cwd, "remote.origin.url")
        .pipe(Effect.catch(() => Effect.succeed(null)));
      return yield* git
        .ensureRemote({
          cwd: input.cwd,
          preferredName: input.baseRepository.owner,
          url: shouldPreferSshRemote(originRemoteUrl) ? cloneUrls.sshUrl : cloneUrls.url,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new GiteaApiError({
                operation: "checkoutPullRequest",
                detail: cause.message,
                cause,
              }),
          ),
        );
    },
  );

  return GiteaApi.of({
    listConfiguredHosts,

    probeAuth: Effect.gen(function* () {
      const configured = yield* listConfiguredHosts;
      if (configured.length === 0) {
        return {
          status: "unauthenticated",
          account: Option.none(),
          host: Option.none(),
          detail: Option.some(
            "Sign in with a personal access token in Settings -> Source Control, or set THREADLINES_GITEA_HOST and THREADLINES_GITEA_TOKEN.",
          ),
          accounts: [],
        } satisfies SourceControlProviderAuth;
      }

      const verified = yield* Effect.forEach(configured, verifyHostCredentials, {
        concurrency: 4,
      });
      const accounts = verified.map((entry) => entry.account);
      const authenticated = accounts.find((entry) => entry.status === "authenticated");
      const firstAccount = authenticated ?? accounts[0];
      const anyAuthenticated = authenticated !== undefined;
      const anyUnknown = accounts.some((entry) => entry.status === "unknown");

      return {
        status: anyAuthenticated ? "authenticated" : anyUnknown ? "unknown" : "unauthenticated",
        account: firstAccount?.account ?? Option.none(),
        host: firstAccount ? Option.some(firstAccount.host) : Option.none(),
        detail: firstAccount?.detail ?? Option.none(),
        accounts,
      } satisfies SourceControlProviderAuth;
    }),

    signInWithToken: (input) =>
      giteaSecretStoreSemaphore.withPermit(
        Effect.gen(function* () {
          const authority = normalizeGiteaAuthority(input.host);
          if (authority === null) {
            return yield* providerError(
              "signInWithToken",
              "Enter a valid Gitea or Forgejo hostname, such as codeberg.org or git.company.internal (no path or http://).",
            );
          }
          const token = input.token.trim();
          if (token.length === 0 || CONTROL_CHAR_PATTERN.test(token)) {
            return yield* providerError(
              "signInWithToken",
              "Enter a valid personal access token without line breaks.",
            );
          }
          if (envConfiguredHost !== null && envConfiguredHost.host === authority) {
            return yield* providerError(
              "signInWithToken",
              `Credentials for ${authority} are set through server environment variables (THREADLINES_GITEA_HOST / THREADLINES_GITEA_TOKEN). Update or unset those variables and restart Threadlines to manage this host here.`,
            );
          }
          if (Option.isNone(secretStore)) {
            return yield* providerError(
              "signInWithToken",
              "Secret storage is not available on this server.",
            );
          }

          const verified = yield* verifyHostCredentials({
            host: authority,
            token,
            source: "saved",
          });
          if (verified.account.status !== "authenticated" || verified.login === null) {
            return yield* providerError(
              "signInWithToken",
              Option.getOrElse(
                verified.account.detail,
                () =>
                  `Could not verify personal access token for ${authority}. Existing credentials were not changed.`,
              ),
            );
          }

          const existing = yield* readStoredGiteaConfiguredHostsStrict(
            "signInWithToken",
            secretStore.value,
          );
          const nextHosts: Array<PersistedGiteaHost> = existing
            .filter((entry) => entry.host !== authority)
            .map((entry) => ({
              host: entry.host,
              token: entry.token,
              ...(entry.login ? { login: entry.login } : {}),
              ...(entry.flavor ? { flavor: entry.flavor } : {}),
            }));
          nextHosts.push({
            host: authority,
            token,
            login: verified.login,
            ...(verified.flavor ? { flavor: verified.flavor } : {}),
          });
          nextHosts.sort((left, right) => left.host.localeCompare(right.host));

          yield* secretStore.value
            .set(
              GITEA_CREDENTIALS_SECRET_KEY,
              textEncoder.encode(JSON.stringify({ version: 1, hosts: nextHosts })),
            )
            .pipe(
              Effect.mapError((cause) =>
                providerError(
                  "signInWithToken",
                  "Could not save Gitea credentials to server secret storage.",
                  cause,
                ),
              ),
            );

          return {
            provider: "gitea",
            host: authority,
            account: verified.login,
            message: `Signed in to ${authority} as ${verified.login}.`,
          } satisfies SourceControlHostAuthResult;
        }),
      ),

    signOut: (input) =>
      giteaSecretStoreSemaphore.withPermit(
        Effect.gen(function* () {
          const authority = normalizeGiteaAuthority(input.host);
          if (authority === null) {
            return yield* providerError("signOut", `Invalid Gitea/Forgejo host "${input.host}".`);
          }
          if (envConfiguredHost !== null && envConfiguredHost.host === authority) {
            return yield* providerError(
              "signOut",
              `Credentials for ${authority} are set through server environment variables (THREADLINES_GITEA_HOST / THREADLINES_GITEA_TOKEN) and cannot be removed from Settings.`,
            );
          }
          if (Option.isNone(secretStore)) {
            return yield* providerError(
              "signOut",
              "Secret storage is not available on this server.",
            );
          }
          const existing = yield* readStoredGiteaConfiguredHostsStrict(
            "signOut",
            secretStore.value,
          );

          const remaining: Array<PersistedGiteaHost> = existing
            .filter((entry) => entry.host !== authority)
            .map((entry) => ({
              host: entry.host,
              token: entry.token,
              ...(entry.login ? { login: entry.login } : {}),
              ...(entry.flavor ? { flavor: entry.flavor } : {}),
            }));

          if (remaining.length === 0) {
            yield* secretStore.value
              .remove(GITEA_CREDENTIALS_SECRET_KEY)
              .pipe(
                Effect.mapError((cause) =>
                  providerError(
                    "signOut",
                    "Could not remove Gitea credentials from server secret storage.",
                    cause,
                  ),
                ),
              );
          } else {
            yield* secretStore.value
              .set(
                GITEA_CREDENTIALS_SECRET_KEY,
                textEncoder.encode(JSON.stringify({ version: 1, hosts: remaining })),
              )
              .pipe(
                Effect.mapError((cause) =>
                  providerError(
                    "signOut",
                    "Could not update Gitea credentials in server secret storage.",
                    cause,
                  ),
                ),
              );
          }

          return {
            provider: "gitea",
            host: authority,
            account: null,
            message: `Signed out of ${authority}.`,
          } satisfies SourceControlHostAuthResult;
        }),
      ),

    refineUnknownRemote: (input) =>
      Effect.gen(function* () {
        const configured = yield* listConfiguredHosts;
        if (configured.length === 0) {
          return null;
        }
        const matched = matchConfiguredGiteaHost(input.remoteUrl, configured);
        if (matched === null) {
          return null;
        }
        return {
          kind: "gitea",
          name: giteaDisplayNameForHost(matched.host, matched.flavor),
          baseUrl: `https://${matched.host}`,
        } satisfies SourceControlProviderInfo;
      }),

    request: (input) =>
      Effect.gen(function* () {
        const creds = yield* requireHostCredentials("request", input.host);
        return yield* executeRawRequest({
          operation: "request",
          host: creds.host,
          token: creds.token,
          method: input.method,
          path: input.path,
          ...(input.body !== undefined ? { body: input.body } : {}),
          ...(input.accept !== undefined ? { accept: input.accept } : {}),
          ...(input.lastBytes !== undefined ? { lastBytes: input.lastBytes } : {}),
        });
      }),

    listPullRequests: (input) =>
      Effect.gen(function* () {
        const limit = input.limit ?? 20;
        if (limit <= 0) {
          return [];
        }
        const locator = yield* resolveRepositoryFromContextOrRemotes({
          operation: "listPullRequests",
          cwd: input.cwd,
          ...(input.context ? { context: input.context } : {}),
        });
        const headBranch = SourceControlProvider.sourceBranch(input);
        const expectedSourceOwner =
          input.source?.owner?.trim() ||
          (input.headSelector.includes(":")
            ? (input.headSelector.split(":")[0]?.trim() ?? null)
            : null);
        const expectedSourceRepo =
          expectedSourceOwner && input.source?.repository?.trim()
            ? `${expectedSourceOwner}/${input.source.repository.trim()}`
            : null;
        const apiState = input.state === "open" ? "open" : input.state === "all" ? "all" : "closed";

        const matched: Array<GiteaPullRequests.NormalizedGiteaPullRequestRecord> = [];
        const visitedPaths = new Set<string>();
        let nextPath: string | null =
          `/repos/${encodeURIComponent(locator.owner)}/${encodeURIComponent(locator.repo)}/pulls?state=${apiState}&limit=${PULL_REQUEST_PAGE_SIZE}&page=1`;

        for (let page = 0; page < MAX_PULL_REQUEST_PAGES && nextPath !== null; page += 1) {
          if (visitedPaths.has(nextPath)) break;
          visitedPaths.add(nextPath);
          const { data, headers } = yield* executeAuthorizedJson(
            "listPullRequests",
            locator.host,
            "GET",
            nextPath,
            GiteaPullRequests.GiteaPullRequestListSchema,
          );
          if (data.length === 0) {
            break;
          }
          for (const raw of data) {
            const normalized = GiteaPullRequests.normalizeGiteaPullRequestRecord(raw);
            if (
              matchesPullRequestFilter(normalized, {
                headBranch,
                expectedSourceOwner,
                expectedSourceRepo,
                state: input.state,
              })
            ) {
              matched.push(normalized);
              if (matched.length >= limit) {
                return matched;
              }
            }
          }
          nextPath = parseNextLinkHeader(headers["link"]);
        }

        return matched;
      }),

    listRecentMergedPullRequests: (input) =>
      Effect.gen(function* () {
        if (input.limit <= 0) {
          return [];
        }
        const locator = yield* resolveRepositoryFromContextOrRemotes({
          operation: "listRecentMergedPullRequests",
          cwd: input.cwd,
          ...(input.context ? { context: input.context } : {}),
        });

        const samples: Array<SourceControlProvider.ChangeRequestSample> = [];
        const visitedPaths = new Set<string>();
        let nextPath: string | null =
          `/repos/${encodeURIComponent(locator.owner)}/${encodeURIComponent(locator.repo)}/pulls?state=closed&sort=recentupdate&limit=${PULL_REQUEST_PAGE_SIZE}&page=1`;

        for (let page = 0; page < MAX_PULL_REQUEST_PAGES && nextPath !== null; page += 1) {
          if (visitedPaths.has(nextPath)) break;
          visitedPaths.add(nextPath);
          const { data, headers } = yield* executeAuthorizedJson(
            "listRecentMergedPullRequests",
            locator.host,
            "GET",
            nextPath,
            GiteaPullRequests.GiteaPullRequestListSchema,
          );
          if (data.length === 0) {
            break;
          }
          for (const raw of data) {
            if (raw.merged !== true && !(raw.merged_at && raw.merged_at.trim().length > 0)) {
              continue;
            }
            const title = raw.title.trim();
            if (title.length === 0) {
              continue;
            }
            samples.push({
              title,
              body: raw.body?.trim() ?? "",
            });
            if (samples.length >= input.limit) {
              return samples;
            }
          }
          nextPath = parseNextLinkHeader(headers["link"]);
        }

        return samples;
      }),

    getPullRequest: (input) =>
      Effect.gen(function* () {
        const parsedRef = parsePullRequestReference(input.reference);
        if (parsedRef === null) {
          return yield* new GiteaApiError({
            operation: "getPullRequest",
            detail: `Invalid Gitea/Forgejo pull request reference "${input.reference}".`,
          });
        }
        const locator =
          parsedRef.locator ??
          (yield* resolveRepositoryFromContextOrRemotes({
            operation: "getPullRequest",
            cwd: input.cwd,
            ...(input.context ? { context: input.context } : {}),
          }));
        const { data } = yield* executeAuthorizedJson(
          "getPullRequest",
          locator.host,
          "GET",
          `/repos/${encodeURIComponent(locator.owner)}/${encodeURIComponent(locator.repo)}/pulls/${encodeURIComponent(parsedRef.index)}`,
          GiteaPullRequests.GiteaPullRequestSchema,
        );
        return GiteaPullRequests.normalizeGiteaPullRequestRecord(data);
      }),

    createPullRequest: (input) =>
      Effect.gen(function* () {
        const locator = yield* resolveRepositoryFromContextOrRemotes({
          operation: "createPullRequest",
          cwd: input.cwd,
          ...(input.context ? { context: input.context } : {}),
        });
        const bodyText = yield* fileSystem.readFileString(input.bodyFile).pipe(
          Effect.mapError(
            (cause) =>
              new GiteaApiError({
                operation: "createPullRequest",
                detail: `Failed to read pull request body file ${input.bodyFile}.`,
                cause,
              }),
          ),
        );
        const branch = SourceControlProvider.sourceBranch(input);
        const sourceOwner =
          input.source?.owner?.trim() ||
          (input.headSelector.includes(":")
            ? (input.headSelector.split(":")[0]?.trim() ?? null)
            : null);
        const isFork =
          sourceOwner !== null && sourceOwner.toLowerCase() !== locator.owner.toLowerCase();
        const head = isFork ? `${sourceOwner}:${branch}` : branch;
        const base = input.target?.refName ?? input.baseBranch;
        const requestedTitle = input.title.trim();
        const title =
          input.draft === true && !hasWipTitlePrefix(requestedTitle)
            ? `WIP: ${requestedTitle}`
            : requestedTitle;

        const { data: created } = yield* executeAuthorizedJson(
          "createPullRequest",
          locator.host,
          "POST",
          `/repos/${encodeURIComponent(locator.owner)}/${encodeURIComponent(locator.repo)}/pulls`,
          GiteaPullRequests.GiteaPullRequestSchema,
          {
            title,
            body: bodyText,
            head,
            base,
          },
        );

        // Gitea/Forgejo detect drafts from instance-configured title prefixes
        // (defaulting to "WIP:"). If the instance explicitly reported draft=false
        // for a requested draft PR, close it immediately rather than leaving an
        // unintended ready-for-review pull request open.
        if (input.draft === true && created.draft === false) {
          const creds = yield* requireHostCredentials(
            "createPullRequest.closeUnrecognizedDraft",
            locator.host,
          );
          const closeResult = yield* Effect.result(
            executeRawRequest({
              operation: "createPullRequest.closeUnrecognizedDraft",
              host: creds.host,
              token: creds.token,
              method: "PATCH",
              path: `/repos/${encodeURIComponent(locator.owner)}/${encodeURIComponent(locator.repo)}/pulls/${created.number}`,
              body: JSON.stringify({ state: "closed" }),
            }),
          );
          if (Result.isFailure(closeResult)) {
            return yield* new GiteaApiError({
              operation: "createPullRequest",
              detail: `${locator.host} did not recognize "WIP:" as a draft pull request prefix, and closing PR #${created.number} automatically failed (${closeResult.failure.detail}). Close or convert PR #${created.number} on ${locator.host}.`,
              cause: closeResult.failure,
            });
          }
          return yield* new GiteaApiError({
            operation: "createPullRequest",
            detail: `${locator.host} did not recognize "WIP:" as a draft pull request prefix, so PR #${created.number} was closed instead of publishing it ready for review.`,
          });
        }
      }),

    getRepositoryCloneUrls: (input) =>
      Effect.gen(function* () {
        const locator = yield* resolveRepositoryFromContextOrRemotes({
          operation: "getRepositoryCloneUrls",
          cwd: input.cwd,
          ...(input.host !== undefined ? { host: input.host } : {}),
          ...(input.context ? { context: input.context } : {}),
          repository: input.repository,
        });
        const { data } = yield* executeAuthorizedJson(
          "getRepositoryCloneUrls",
          locator.host,
          "GET",
          `/repos/${encodeURIComponent(locator.owner)}/${encodeURIComponent(locator.repo)}`,
          RawGiteaRepositorySchema,
        );
        return normalizeCloneUrls(data);
      }),

    listRepositories: (input) =>
      Effect.gen(function* () {
        const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
        const host = yield* resolveSingleHostForHostlessCall("listRepositories", input.host);
        const seen = new Set<string>();
        const collected: Array<{
          readonly updatedAtMs: number;
          readonly info: SourceControlRepositoryCloneUrls;
        }> = [];
        const visitedPaths = new Set<string>();
        let nextPath: string | null = `/user/repos?limit=50&page=1`;

        for (let page = 0; page < MAX_REPOSITORY_PAGES && nextPath !== null; page += 1) {
          if (visitedPaths.has(nextPath)) break;
          visitedPaths.add(nextPath);
          const { data, headers } = yield* executeAuthorizedJson(
            "listRepositories",
            host,
            "GET",
            nextPath,
            RawGiteaRepositoryListSchema,
          );
          if (data.length === 0) {
            break;
          }
          for (const repo of data) {
            const key = repo.full_name.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            const parsedMs = repo.updated_at ? Date.parse(repo.updated_at) : Number.NaN;
            collected.push({
              updatedAtMs: Number.isNaN(parsedMs) ? 0 : parsedMs,
              info: normalizeCloneUrls(repo),
            });
          }
          nextPath = parseNextLinkHeader(headers["link"]);
        }

        return collected
          .toSorted((left, right) => right.updatedAtMs - left.updatedAtMs)
          .slice(0, limit)
          .map((entry) => entry.info);
      }),

    createRepository: (input) =>
      Effect.gen(function* () {
        if (input.visibility === "internal") {
          return yield* new GiteaApiError({
            operation: "createRepository",
            detail: "Gitea and Forgejo repositories support public or private visibility only.",
          });
        }
        const host = yield* resolveSingleHostForHostlessCall("createRepository", input.host);
        const trimmedRepo = input.repository
          .trim()
          .replace(/^\/+/u, "")
          .replace(/\/+$/u, "")
          .replace(/\.git$/iu, "");
        const segments = trimmedRepo.split("/").filter((segment) => segment.length > 0);
        if (
          segments.length === 0 ||
          segments.length > 2 ||
          segments.some((segment) => !isValidPathSegment(segment))
        ) {
          return yield* new GiteaApiError({
            operation: "createRepository",
            detail: "Enter a Gitea / Forgejo repository as owner/repo or repo.",
          });
        }

        const creds = yield* requireHostCredentials("createRepository", host);
        let owner: string | null = segments.length === 2 ? (segments[0] ?? null) : null;
        const repoName = segments.length === 2 ? segments[1]! : segments[0]!;

        // Resolve the authenticated login when owner is specified so we route
        // personal repos to /user/repos and organization repos to /orgs/{org}/repos.
        let currentLogin = creds.login ?? null;
        if (owner !== null && currentLogin === null) {
          const userRes = yield* executeAuthorizedJson(
            "createRepository.whoami",
            host,
            "GET",
            "/user",
            RawGiteaUserSchema,
          );
          currentLogin = userRes.data.login?.trim() || userRes.data.username?.trim() || null;
        }
        if (
          owner !== null &&
          currentLogin !== null &&
          owner.toLowerCase() === currentLogin.toLowerCase()
        ) {
          owner = null;
        }

        const endpoint =
          owner !== null ? `/orgs/${encodeURIComponent(owner)}/repos` : "/user/repos";
        const { data } = yield* executeAuthorizedJson(
          "createRepository",
          host,
          "POST",
          endpoint,
          RawGiteaRepositorySchema,
          {
            name: repoName,
            private: input.visibility === "private",
            ...(input.description ? { description: input.description } : {}),
          },
        );
        return normalizeCloneUrls(data);
      }),

    getDefaultBranch: (input) =>
      Effect.gen(function* () {
        const locator = yield* resolveRepositoryFromContextOrRemotes({
          operation: "getDefaultBranch",
          cwd: input.cwd,
          ...(input.context ? { context: input.context } : {}),
        });
        const { data } = yield* executeAuthorizedJson(
          "getDefaultBranch",
          locator.host,
          "GET",
          `/repos/${encodeURIComponent(locator.owner)}/${encodeURIComponent(locator.repo)}`,
          RawGiteaRepositorySchema,
        );
        return data.default_branch ?? null;
      }),

    checkoutPullRequest: (input) =>
      Effect.gen(function* () {
        const parsedRef = parsePullRequestReference(input.reference);
        if (parsedRef === null) {
          return yield* new GiteaApiError({
            operation: "checkoutPullRequest",
            detail: `Invalid Gitea/Forgejo pull request reference "${input.reference}".`,
          });
        }
        const baseRepository =
          parsedRef.locator ??
          (yield* resolveRepositoryFromContextOrRemotes({
            operation: "checkoutPullRequest",
            cwd: input.cwd,
            ...(input.context ? { context: input.context } : {}),
          }));
        const { data: rawPr } = yield* executeAuthorizedJson(
          "checkoutPullRequest",
          baseRepository.host,
          "GET",
          `/repos/${encodeURIComponent(baseRepository.owner)}/${encodeURIComponent(baseRepository.repo)}/pulls/${encodeURIComponent(parsedRef.index)}`,
          GiteaPullRequests.GiteaPullRequestSchema,
        );
        const pr = GiteaPullRequests.normalizeGiteaPullRequestRecord(rawPr);
        const baseRemoteName = yield* resolveBaseRepositoryRemote({
          cwd: input.cwd,
          baseRepository,
          ...(input.context ? { context: input.context } : {}),
        });

        const localBranchNames = yield* git.listLocalBranchNames(input.cwd);
        if (pr.isCrossRepository === true) {
          const baseName = forkCheckoutBranchName(pr.number, pr.headRefName);
          const prOwnershipKey = `${baseRepository.host}/${baseRepository.owner.toLowerCase()}/${baseRepository.repo.toLowerCase()}#${pr.number}`;
          let localBranch = baseName;
          let ownedExistingBranch = false;
          for (let suffix = 1; suffix <= 50; suffix += 1) {
            const candidate = suffix === 1 ? baseName : `${baseName}-${suffix}`;
            if (!localBranchNames.includes(candidate)) {
              localBranch = candidate;
              ownedExistingBranch = false;
              break;
            }
            const recordedOwner = yield* git
              .readConfigValue(input.cwd, `branch.${candidate}.threadlinesPrKey`)
              .pipe(Effect.catch(() => Effect.succeed(null)));
            if (recordedOwner === prOwnershipKey) {
              localBranch = candidate;
              ownedExistingBranch = true;
              break;
            }
          }
          if (localBranchNames.includes(localBranch) && !ownedExistingBranch) {
            return yield* new GiteaApiError({
              operation: "checkoutPullRequest",
              detail: `Could not pick an unused local branch name for PR #${pr.number}.`,
            });
          }
          if (input.force === true || !ownedExistingBranch) {
            yield* git.fetchPullRequestBranch({
              cwd: input.cwd,
              prNumber: pr.number,
              branch: localBranch,
              remoteName: baseRemoteName,
            });
            yield* git
              .execute({
                operation: "GiteaApi.checkoutPullRequest.recordPrBranchOwner",
                cwd: input.cwd,
                args: [
                  "config",
                  "--local",
                  `branch.${localBranch}.threadlinesPrKey`,
                  prOwnershipKey,
                ],
              })
              .pipe(Effect.catch(() => Effect.void));
          }
          yield* Effect.scoped(git.switchRef({ cwd: input.cwd, refName: localBranch }));
          return;
        }

        const remoteBranch = pr.headRefName;
        const localBranch = remoteBranch;
        const localBranchExists = localBranchNames.includes(localBranch);
        if (input.force === true || !localBranchExists) {
          yield* git.fetchRemoteBranch({
            cwd: input.cwd,
            remoteName: baseRemoteName,
            remoteBranch,
            localBranch,
          });
        } else {
          yield* git.fetchRemoteTrackingBranch({
            cwd: input.cwd,
            remoteName: baseRemoteName,
            remoteBranch,
          });
        }
        yield* git.setBranchUpstream({
          cwd: input.cwd,
          branch: localBranch,
          remoteName: baseRemoteName,
          remoteBranch,
        });
        yield* Effect.scoped(git.switchRef({ cwd: input.cwd, refName: localBranch }));
      }).pipe(
        Effect.mapError((cause) =>
          isGiteaApiError(cause)
            ? cause
            : new GiteaApiError({
                operation: "checkoutPullRequest",
                detail: cause instanceof Error ? cause.message : String(cause),
                cause,
              }),
        ),
      ),
  });
});

export const layer = Layer.effect(GiteaApi, make());
