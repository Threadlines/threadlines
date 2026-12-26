import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  SourceControlProviderError,
  TrimmedNonEmptyString,
  type BitbucketCredentialsSaveInput,
  type SourceControlProviderAccount,
  type SourceControlProviderAuth,
  type SourceControlRepositoryCloneUrls,
  type SourceControlRepositoryVisibility,
} from "@threadlines/contracts";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { parseGitRemoteEndpoint, sanitizeBranchFragment } from "@threadlines/shared/git";
import { canonicalHostFromUrl } from "@threadlines/shared/sourceControl";

import { ServerSecretStore } from "../auth/Services/ServerSecretStore.ts";
import * as BitbucketPullRequests from "./bitbucketPullRequests.ts";
import { collectTail } from "./responseTail.ts";
import * as SourceControlProvider from "./SourceControlProvider.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

const DEFAULT_API_BASE_URL = "https://api.bitbucket.org/2.0";
export const BITBUCKET_CREDENTIALS_SECRET_KEY = "source-control-bitbucket-credentials";
const CONTROL_CHAR_PATTERN = /[\r\n\0]/u;
const NO_REDIRECT_FETCH_INIT: globalThis.RequestInit = { redirect: "manual" };
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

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

const BitbucketApiEnvConfig = Config.all({
  baseUrl: aliasedConfigOption(
    Config.String("THREADLINES_BITBUCKET_API_BASE_URL"),
    Config.String("BADCODE_BITBUCKET_API_BASE_URL"),
    Config.String("T3CODE_BITBUCKET_API_BASE_URL"),
  ).pipe(Config.map((value) => Option.getOrElse(value, () => DEFAULT_API_BASE_URL))),
  accessToken: aliasedConfigOption(
    Config.String("THREADLINES_BITBUCKET_ACCESS_TOKEN"),
    Config.String("BADCODE_BITBUCKET_ACCESS_TOKEN"),
    Config.String("T3CODE_BITBUCKET_ACCESS_TOKEN"),
  ),
  email: aliasedConfigOption(
    Config.String("THREADLINES_BITBUCKET_EMAIL"),
    Config.String("BADCODE_BITBUCKET_EMAIL"),
    Config.String("T3CODE_BITBUCKET_EMAIL"),
  ),
  apiToken: aliasedConfigOption(
    Config.String("THREADLINES_BITBUCKET_API_TOKEN"),
    Config.String("BADCODE_BITBUCKET_API_TOKEN"),
    Config.String("T3CODE_BITBUCKET_API_TOKEN"),
  ),
});

export class BitbucketApiError extends Schema.TaggedError<BitbucketApiError>()(
  "BitbucketApiError",
  {
    operation: Schema.String,
    detail: Schema.String,
    status: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Bitbucket API failed in ${this.operation}: ${this.detail}`;
  }
}
const isBitbucketApiErrorValue = Schema.is(BitbucketApiError);

const RawBitbucketRepositorySchema = Schema.Struct({
  full_name: TrimmedNonEmptyString,
  links: Schema.Struct({
    html: Schema.optional(
      Schema.Struct({
        href: TrimmedNonEmptyString,
      }),
    ),
    clone: Schema.optional(
      Schema.Array(
        Schema.Struct({
          name: TrimmedNonEmptyString,
          href: TrimmedNonEmptyString,
        }),
      ),
    ),
  }),
  mainbranch: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        name: TrimmedNonEmptyString,
      }),
    ),
  ),
});

const RawBitbucketWorkspaceListSchema = Schema.Struct({
  values: Schema.Array(
    Schema.Struct({
      slug: TrimmedNonEmptyString,
    }),
  ),
  next: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
});

const RawBitbucketRepositoryListItemSchema = Schema.Struct({
  full_name: TrimmedNonEmptyString,
  updated_on: Schema.optional(Schema.NullOr(Schema.String)),
  links: Schema.Struct({
    html: Schema.optional(
      Schema.Struct({
        href: TrimmedNonEmptyString,
      }),
    ),
    clone: Schema.optional(
      Schema.Array(
        Schema.Struct({
          name: TrimmedNonEmptyString,
          href: TrimmedNonEmptyString,
        }),
      ),
    ),
  }),
});

const RawBitbucketRepositoryListSchema = Schema.Struct({
  values: Schema.Array(RawBitbucketRepositoryListItemSchema),
  next: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
});

const RawBitbucketRecentPullRequestListSchema = Schema.Struct({
  values: Schema.Array(
    Schema.Struct({
      title: Schema.String,
      description: Schema.optional(Schema.NullOr(Schema.String)),
      author: Schema.optional(
        Schema.NullOr(
          Schema.Struct({
            type: Schema.optional(Schema.String),
          }),
        ),
      ),
    }),
  ),
});

const DEFAULT_BITBUCKET_LIST_REPOSITORIES_LIMIT = 100;
const MAX_BITBUCKET_LIST_REPOSITORIES_LIMIT = 100;
const MAX_WORKSPACE_PAGES = 5;
const MAX_REPO_PAGES_PER_WORKSPACE = 2;
const MAX_GET_REDIRECTS = 3;

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

const RawBitbucketBranchingModelSchema = Schema.Struct({
  development: Schema.optional(
    Schema.Struct({
      branch: Schema.optional(
        Schema.NullOr(
          Schema.Struct({
            name: Schema.optional(TrimmedNonEmptyString),
          }),
        ),
      ),
      is_valid: Schema.optional(Schema.Boolean),
      name: Schema.optional(Schema.NullOr(Schema.String)),
      use_mainbranch: Schema.optional(Schema.Boolean),
    }),
  ),
});

const BitbucketUserSchema = Schema.Struct({
  username: Schema.optional(TrimmedNonEmptyString),
  display_name: Schema.optional(TrimmedNonEmptyString),
  account_id: Schema.optional(TrimmedNonEmptyString),
});

const BitbucketWorkspacesProbeSchema = Schema.Struct({
  values: Schema.Array(Schema.Unknown),
});

const BitbucketRepositoryProbeSchema = Schema.Struct({
  full_name: TrimmedNonEmptyString,
  is_private: Schema.optional(Schema.Boolean),
});

const PersistedBitbucketCredentialsSchema = Schema.Union([
  Schema.Struct({
    version: Schema.Literal(1),
    authType: Schema.Literal("api-token"),
    email: TrimmedNonEmptyString,
    apiToken: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    authType: Schema.Literal("access-token"),
    accessToken: TrimmedNonEmptyString,
    repository: Schema.optional(TrimmedNonEmptyString),
  }),
]);
const decodePersistedBitbucketCredentials = Schema.decodeUnknownOption(
  Schema.fromJsonString(PersistedBitbucketCredentialsSchema),
);

type BitbucketActiveCredentials =
  | {
      readonly source: "env" | "saved";
      readonly authType: "api-token";
      readonly email: string;
      readonly apiToken: string;
    }
  | {
      readonly source: "env" | "saved";
      readonly authType: "access-token";
      readonly accessToken: string;
      readonly repository?: string;
    };

export interface BitbucketRepositoryLocator {
  readonly workspace: string;
  readonly repoSlug: string;
}

/** One raw Bitbucket response: the body as text, status, and optional Location header. */
export interface BitbucketApiResponse {
  readonly status: number;
  readonly body: string;
  readonly location?: string | null;
}

/** The end of a text, or all of it when `truncated` is false. */
export interface BitbucketText {
  readonly text: string;
  readonly truncated: boolean;
}

export interface BitbucketApiShape {
  /**
   * One authenticated call, answered as text rather than decoded. `path` is
   * either a path below the configured API base, or a whole URL Bitbucket
   * handed back as the next page of a listing. A JSON body travels as text so
   * it stays whatever the caller encoded.
   */
  readonly request: (input: {
    readonly method: "GET" | "POST" | "PUT" | "DELETE";
    readonly path: string;
    readonly body?: string;
  }) => Effect.Effect<BitbucketApiResponse, BitbucketApiError>;
  /**
   * Reads a log or a file, and keeps no more than its last `maxBytes`. Bitbucket
   * hands a finished log over to storage on another host, so a redirect may leave
   * the API here. The credentials stay behind when it does.
   */
  readonly readText: (input: {
    readonly path: string;
    readonly maxBytes: number;
  }) => Effect.Effect<BitbucketText, BitbucketApiError>;
  readonly probeAuth: Effect.Effect<SourceControlProviderAuth, never>;
  readonly saveCredentials: (
    input: BitbucketCredentialsSaveInput,
  ) => Effect.Effect<SourceControlProviderAuth, SourceControlProviderError>;
  readonly clearCredentials: Effect.Effect<SourceControlProviderAuth, SourceControlProviderError>;
  readonly listPullRequests: (input: {
    readonly cwd: string;
    readonly context?: SourceControlProvider.SourceControlProviderContext;
    readonly headSelector: string;
    readonly source?: SourceControlProvider.SourceControlRefSelector;
    readonly state: "open" | "closed" | "merged" | "all";
    readonly limit?: number;
  }) => Effect.Effect<
    ReadonlyArray<BitbucketPullRequests.NormalizedBitbucketPullRequestRecord>,
    BitbucketApiError
  >;
  readonly getPullRequest: (input: {
    readonly cwd: string;
    readonly context?: SourceControlProvider.SourceControlProviderContext;
    readonly reference: string;
  }) => Effect.Effect<
    BitbucketPullRequests.NormalizedBitbucketPullRequestRecord,
    BitbucketApiError
  >;
  readonly getRepositoryCloneUrls: (input: {
    readonly cwd: string;
    readonly context?: SourceControlProvider.SourceControlProviderContext;
    readonly repository: string;
  }) => Effect.Effect<SourceControlRepositoryCloneUrls, BitbucketApiError>;
  readonly listRepositories: (input: {
    readonly cwd: string;
    readonly host?: string;
    readonly limit?: number;
  }) => Effect.Effect<ReadonlyArray<SourceControlRepositoryCloneUrls>, BitbucketApiError>;
  readonly listRecentMergedPullRequests: (input: {
    readonly cwd: string;
    readonly context?: SourceControlProvider.SourceControlProviderContext;
    readonly limit: number;
  }) => Effect.Effect<ReadonlyArray<SourceControlProvider.ChangeRequestSample>, BitbucketApiError>;
  readonly createRepository: (input: {
    readonly cwd: string;
    readonly repository: string;
    readonly visibility: SourceControlRepositoryVisibility;
    readonly description?: string;
  }) => Effect.Effect<SourceControlRepositoryCloneUrls, BitbucketApiError>;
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
  }) => Effect.Effect<void, BitbucketApiError>;
  readonly getDefaultBranch: (input: {
    readonly cwd: string;
    readonly context?: SourceControlProvider.SourceControlProviderContext;
  }) => Effect.Effect<string | null, BitbucketApiError>;
  readonly checkoutPullRequest: (input: {
    readonly cwd: string;
    readonly context?: SourceControlProvider.SourceControlProviderContext;
    readonly reference: string;
    readonly force?: boolean;
  }) => Effect.Effect<void, BitbucketApiError>;
}

export class BitbucketApi extends Context.Service<BitbucketApi, BitbucketApiShape>()(
  "threadlines/source-control/BitbucketApi",
) {}

function nonEmpty(value: string | undefined): Option.Option<string> {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? Option.none() : Option.some(trimmed);
}

function normalizeChangeRequestId(reference: string): string {
  const trimmed = reference.trim().replace(/^#/, "");
  const urlMatch = /(?:pull-requests|pullrequests|pull-request|pull|pr)\/(\d+)(?:\D.*)?$/i.exec(
    trimmed,
  );
  return urlMatch?.[1] ?? trimmed;
}

function sourceWorkspace(input: {
  readonly headSelector: string;
  readonly source?: SourceControlProvider.SourceControlRefSelector;
}): string | undefined {
  if (input.source?.owner) return input.source.owner;
  return SourceControlProvider.parseSourceControlOwnerRef(input.headSelector)?.owner;
}

function toBitbucketStates(state: "open" | "closed" | "merged" | "all"): ReadonlyArray<string> {
  switch (state) {
    case "open":
      return ["OPEN"];
    case "closed":
      return ["DECLINED", "SUPERSEDED"];
    case "merged":
      return ["MERGED"];
    case "all":
      return ["OPEN", "MERGED", "DECLINED", "SUPERSEDED"];
  }
}

function bitbucketQueryString(filters: ReadonlyArray<string>): string {
  return filters.join(" AND ");
}

function bitbucketStateFilter(states: ReadonlyArray<string>): string {
  return states.length === 1
    ? `state = "${states[0]}"`
    : `(${states.map((state) => `state = "${state}"`).join(" OR ")})`;
}

function parseBitbucketRepositorySlug(value: string): BitbucketRepositoryLocator | null {
  const normalized = value.trim().replace(/\.git$/u, "");
  const parts = normalized.split("/").filter((part) => part.length > 0);
  if (parts.length < 2) return null;
  const workspace = parts.at(-2);
  const repoSlug = parts.at(-1);
  return workspace && repoSlug ? { workspace, repoSlug } : null;
}

function requireRepositoryLocator(
  operation: string,
  repository: string,
): Effect.Effect<BitbucketRepositoryLocator, BitbucketApiError> {
  const locator = parseBitbucketRepositorySlug(repository);
  return locator
    ? Effect.succeed(locator)
    : Effect.fail(
        new BitbucketApiError({
          operation,
          detail: "Bitbucket repositories must be specified as workspace/repository.",
        }),
      );
}

function isBitbucketHostForApiBase(remoteHost: string, apiBaseUrl: string): boolean {
  const normalizedRemoteHost = remoteHost.trim().toLowerCase();
  if (normalizedRemoteHost === "bitbucket.org" || normalizedRemoteHost === "altssh.bitbucket.org") {
    return true;
  }

  // Only route non-bitbucket.org remotes when a custom Bitbucket Cloud 2.0 API
  // base URL is explicitly configured for that host, so self-hosted Bitbucket
  // Server/Data Center remotes are never silently sent to api.bitbucket.org.
  if (apiBaseUrl.replace(/\/+$/u, "") === DEFAULT_API_BASE_URL) {
    return false;
  }

  try {
    const configuredHost = new URL(apiBaseUrl).hostname.trim().toLowerCase();
    if (configuredHost.length === 0) return false;
    if (normalizedRemoteHost === configuredHost) return true;
    return (
      configuredHost.startsWith("api.") &&
      normalizedRemoteHost === configuredHost.slice("api.".length)
    );
  } catch {
    return false;
  }
}

function parseBitbucketRemoteUrl(
  remoteUrl: string,
  apiBaseUrl: string,
): BitbucketRepositoryLocator | null {
  const endpoint = parseGitRemoteEndpoint(remoteUrl);
  if (!endpoint || !isBitbucketHostForApiBase(endpoint.host, apiBaseUrl)) {
    return null;
  }
  return parseBitbucketRepositorySlug(endpoint.path);
}

function normalizeRepositoryCloneUrls(
  raw: typeof RawBitbucketRepositorySchema.Type,
): SourceControlRepositoryCloneUrls {
  const httpClone =
    raw.links.clone?.find((entry) => entry.name.toLowerCase() === "https")?.href ??
    raw.links.html?.href;
  const sshClone = raw.links.clone?.find((entry) => entry.name.toLowerCase() === "ssh")?.href;

  return {
    nameWithOwner: raw.full_name,
    url: httpClone ?? raw.links.html?.href ?? raw.full_name,
    sshUrl: sshClone ?? httpClone ?? raw.full_name,
  };
}

function normalizeCreatedRepositoryCloneUrls(
  raw: typeof RawBitbucketRepositorySchema.Type,
): SourceControlRepositoryCloneUrls {
  return {
    ...normalizeRepositoryCloneUrls(raw),
    ...(raw.mainbranch?.name ? { defaultBranch: raw.mainbranch.name } : {}),
  };
}

function defaultChangeRequestTargetBranch(input: {
  readonly repository: typeof RawBitbucketRepositorySchema.Type;
  readonly branchingModel: typeof RawBitbucketBranchingModelSchema.Type | null;
}): string | null {
  const repositoryMainBranch = input.repository.mainbranch?.name ?? null;
  const development = input.branchingModel?.development;
  if (!development || development.use_mainbranch === true || development.is_valid === false) {
    return repositoryMainBranch;
  }

  const developmentBranch = development.branch?.name?.trim() ?? development.name?.trim() ?? "";
  if (developmentBranch.length === 0 || developmentBranch === "null") {
    return repositoryMainBranch;
  }

  return developmentBranch;
}

function shouldPreferSshRemote(originRemoteUrl: string | null): boolean {
  const trimmed = originRemoteUrl?.trim() ?? "";
  return trimmed.startsWith("git@") || trimmed.startsWith("ssh://");
}

function selectCloneUrl(input: {
  readonly cloneUrls: SourceControlRepositoryCloneUrls;
  readonly originRemoteUrl: string | null;
}): string {
  return shouldPreferSshRemote(input.originRemoteUrl)
    ? input.cloneUrls.sshUrl
    : input.cloneUrls.url;
}

function checkoutBranchName(input: {
  readonly pullRequestId: number;
  readonly headBranch: string;
  readonly isCrossRepository: boolean;
}): string {
  if (!input.isCrossRepository) {
    return input.headBranch;
  }

  return `threadlines/pr-${input.pullRequestId}/${sanitizeBranchFragment(input.headBranch)}`;
}

function repositoryNameWithOwner(
  repository: Schema.Schema.Type<
    typeof BitbucketPullRequests.BitbucketPullRequestSchema
  >["source"]["repository"],
): string | null {
  const fullName = repository?.full_name?.trim() ?? "";
  return fullName.length > 0 ? fullName : null;
}

function repositoryOwnerName(repositoryName: string): string {
  return repositoryName.split("/")[0]?.trim() || "bitbucket";
}

function resolveEnvCredentials(
  config: Config.Success<typeof BitbucketApiEnvConfig>,
): BitbucketActiveCredentials | null {
  if (Option.isSome(config.accessToken)) {
    const accessToken = config.accessToken.value.trim();
    if (accessToken.length > 0) {
      return {
        source: "env",
        authType: "access-token",
        accessToken,
      };
    }
  }
  if (Option.isSome(config.email) && Option.isSome(config.apiToken)) {
    const email = config.email.value.trim();
    const apiToken = config.apiToken.value.trim();
    if (email.length > 0 && apiToken.length > 0) {
      return {
        source: "env",
        authType: "api-token",
        email,
        apiToken,
      };
    }
  }
  return null;
}

function unauthenticatedBitbucketAuth(): SourceControlProviderAuth {
  return {
    status: "unauthenticated",
    account: Option.none(),
    host: Option.some("bitbucket.org"),
    detail: Option.some(
      "Configure Bitbucket Cloud credentials in Settings, or set THREADLINES_BITBUCKET_EMAIL and THREADLINES_BITBUCKET_API_TOKEN.",
    ),
    accounts: [],
  };
}

function bitbucketProviderError(operation: string, detail: string): SourceControlProviderError {
  return new SourceControlProviderError({
    provider: "bitbucket",
    operation,
    detail,
  });
}

function applyBitbucketCredentials(
  request: HttpClientRequest.HttpClientRequest,
  credentials: BitbucketActiveCredentials | null,
): HttpClientRequest.HttpClientRequest {
  if (credentials === null) {
    return request;
  }
  if (credentials.authType === "access-token") {
    return request.pipe(HttpClientRequest.bearerToken(credentials.accessToken));
  }
  return request.pipe(HttpClientRequest.basicAuth(credentials.email, credentials.apiToken));
}

function resolveAuthorizedRequestUrl(
  operation: string,
  baseUrl: string,
  path: string,
): Effect.Effect<string, BitbucketApiError> {
  const trimmed = path.trim();
  if (trimmed.length === 0 || trimmed.startsWith("//")) {
    return Effect.fail(
      new BitbucketApiError({
        operation,
        detail: "Bitbucket request URL is invalid.",
      }),
    );
  }

  let expectedBase: URL;
  try {
    expectedBase = new URL(baseUrl);
  } catch {
    return Effect.fail(
      new BitbucketApiError({
        operation,
        detail: "Configured Bitbucket API base URL is invalid.",
      }),
    );
  }

  if (!/^[a-z][a-z0-9+.-]*:/iu.test(trimmed)) {
    const normalizedPath = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
    return Effect.succeed(`${baseUrl.replace(/\/+$/u, "")}${normalizedPath}`);
  }

  let target: URL;
  try {
    target = new URL(trimmed);
  } catch {
    return Effect.fail(
      new BitbucketApiError({
        operation,
        detail: "Bitbucket request URL is invalid.",
      }),
    );
  }

  if (
    (target.protocol !== "https:" && target.protocol !== "http:") ||
    target.origin !== expectedBase.origin
  ) {
    return Effect.fail(
      new BitbucketApiError({
        operation,
        detail: "Refused to send Bitbucket credentials to a different host.",
      }),
    );
  }

  return Effect.succeed(target.toString());
}

function toBitbucketAuthResult(input: {
  readonly status: SourceControlProviderAuth["status"];
  readonly account: Option.Option<string>;
  readonly detail: Option.Option<string>;
  readonly credentials: BitbucketActiveCredentials;
}): SourceControlProviderAuth {
  const accountEntry: SourceControlProviderAccount = {
    host: "bitbucket.org",
    account: input.account,
    status: input.status,
    source: input.credentials.source,
    authType: input.credentials.authType,
    detail: input.detail,
  };
  return {
    status: input.status,
    account: input.account,
    host: Option.some("bitbucket.org"),
    detail: input.detail,
    accounts: [accountEntry],
  };
}

function requestError(operation: string, cause: unknown): BitbucketApiError {
  return new BitbucketApiError({
    operation,
    detail: cause instanceof Error ? cause.message : String(cause),
    cause,
  });
}

function isBitbucketApiError(cause: unknown): cause is BitbucketApiError {
  return isBitbucketApiErrorValue(cause);
}

function responseError(
  operation: string,
  response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<never, BitbucketApiError> {
  return response.text.pipe(
    Effect.catch(() => Effect.succeed("")),
    Effect.flatMap((body) =>
      Effect.fail(
        new BitbucketApiError({
          operation,
          status: response.status,
          detail:
            body.trim().length > 0
              ? `Bitbucket returned HTTP ${response.status}: ${body.trim()}`
              : `Bitbucket returned HTTP ${response.status}.`,
        }),
      ),
    ),
  );
}

export const make = Effect.fn("makeBitbucketApi")(function* () {
  const config = yield* BitbucketApiEnvConfig;
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const vcsRegistry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const secretStore = yield* Effect.serviceOption(ServerSecretStore);

  const apiUrl = (path: string) => `${config.baseUrl.replace(/\/+$/u, "")}${path}`;
  const envCredentials = resolveEnvCredentials(config);

  const readSavedCredentials = (): Effect.Effect<BitbucketActiveCredentials | null> => {
    if (Option.isNone(secretStore)) {
      return Effect.succeed(null);
    }
    return secretStore.value.get(BITBUCKET_CREDENTIALS_SECRET_KEY).pipe(
      Effect.map((bytes): BitbucketActiveCredentials | null => {
        if (bytes === null) return null;
        const decoded = decodePersistedBitbucketCredentials(textDecoder.decode(bytes));
        if (Option.isNone(decoded)) return null;
        if (decoded.value.authType === "api-token") {
          return {
            source: "saved",
            authType: "api-token",
            email: decoded.value.email,
            apiToken: decoded.value.apiToken,
          };
        }
        return {
          source: "saved",
          authType: "access-token",
          accessToken: decoded.value.accessToken,
          ...(decoded.value.repository !== undefined
            ? { repository: decoded.value.repository }
            : {}),
        };
      }),
      Effect.catch(() => Effect.succeed(null)),
    );
  };

  const resolveActiveCredentials = (): Effect.Effect<BitbucketActiveCredentials | null> =>
    envCredentials !== null ? Effect.succeed(envCredentials) : readSavedCredentials();

  const decodeResponse = <S extends Schema.Top>(
    operation: string,
    schema: S,
    response: HttpClientResponse.HttpClientResponse,
  ): Effect.Effect<S["Type"], BitbucketApiError, S["DecodingServices"]> =>
    HttpClientResponse.matchStatus({
      "2xx": (success) =>
        HttpClientResponse.schemaBodyJson(schema)(success).pipe(
          Effect.mapError(
            (cause) =>
              new BitbucketApiError({
                operation,
                detail: "Bitbucket returned invalid JSON for the requested resource.",
                cause,
              }),
          ),
        ),
      orElse: (failed) => responseError(operation, failed),
    })(response);

  const executeJson = <S extends Schema.Top>(
    operation: string,
    request: HttpClientRequest.HttpClientRequest,
    schema: S,
  ): Effect.Effect<S["Type"], BitbucketApiError, S["DecodingServices"]> =>
    resolveActiveCredentials().pipe(
      Effect.flatMap((credentials) =>
        httpClient
          .execute(
            applyBitbucketCredentials(request.pipe(HttpClientRequest.acceptJson), credentials),
          )
          .pipe(Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT_FETCH_INIT)),
      ),
      Effect.mapError((cause) => requestError(operation, cause)),
      Effect.flatMap((response) => decodeResponse(operation, schema, response)),
    );

  const verifyCredentials = (
    credentials: BitbucketActiveCredentials,
  ): Effect.Effect<SourceControlProviderAuth, never> => {
    const fallbackAccount =
      credentials.authType === "api-token" ? Option.some(credentials.email) : Option.none<string>();

    const runProbe = (path: string) =>
      httpClient
        .execute(
          applyBitbucketCredentials(
            HttpClientRequest.get(apiUrl(path)).pipe(HttpClientRequest.acceptJson),
            credentials,
          ),
        )
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT_FETCH_INIT),
          Effect.timeout("15 seconds"),
        );

    return Effect.gen(function* () {
      const userResponse = yield* runProbe("/user").pipe(Effect.result);
      if (userResponse._tag === "Failure") {
        return toBitbucketAuthResult({
          status: "unknown",
          account: fallbackAccount,
          detail: Option.some("Could not reach Bitbucket to verify credentials."),
          credentials,
        });
      }

      const response = userResponse.success;
      if (response.status >= 200 && response.status < 300) {
        const parsedUser = yield* HttpClientResponse.schemaBodyJson(BitbucketUserSchema)(
          response,
        ).pipe(Effect.option);
        const userAccount = Option.isSome(parsedUser)
          ? nonEmpty(
              parsedUser.value.username ??
                parsedUser.value.display_name ??
                parsedUser.value.account_id,
            )
          : Option.none<string>();
        if (Option.isNone(userAccount)) {
          return toBitbucketAuthResult({
            status: "unknown",
            account: fallbackAccount,
            detail: Option.some("Bitbucket did not return a valid account response."),
            credentials,
          });
        }
        return toBitbucketAuthResult({
          status: "authenticated",
          account: userAccount,
          detail: Option.none(),
          credentials,
        });
      }

      if (response.status >= 300 && response.status < 400) {
        return toBitbucketAuthResult({
          status: "unknown",
          account: fallbackAccount,
          detail: Option.some(
            "Bitbucket redirected the verification request. Check your Bitbucket API configuration.",
          ),
          credentials,
        });
      }

      if (credentials.authType === "api-token") {
        if (response.status === 401 || response.status === 403) {
          return toBitbucketAuthResult({
            status: "unauthenticated",
            account: fallbackAccount,
            detail: Option.some(
              "Bitbucket rejected these credentials. Check your Atlassian email and API token.",
            ),
            credentials,
          });
        }
        return toBitbucketAuthResult({
          status: "unknown",
          account: fallbackAccount,
          detail: Option.some(
            `Bitbucket returned HTTP ${response.status} while verifying credentials.`,
          ),
          credentials,
        });
      }

      // Scoped Bitbucket Cloud access tokens (workspace/project/repository)
      // lack user context, so `/user` returns 403 while invalid tokens return 401.
      if (response.status === 401) {
        return toBitbucketAuthResult({
          status: "unauthenticated",
          account: Option.none(),
          detail: Option.some(
            "Bitbucket rejected this access token. Check that it is valid and has not expired.",
          ),
          credentials,
        });
      }
      if (response.status !== 403) {
        return toBitbucketAuthResult({
          status: "unknown",
          account: Option.none(),
          detail: Option.some(
            `Bitbucket returned HTTP ${response.status} while verifying this access token.`,
          ),
          credentials,
        });
      }

      const workspacesResponse = yield* runProbe("/workspaces?pagelen=1").pipe(Effect.result);
      if (workspacesResponse._tag === "Failure") {
        return toBitbucketAuthResult({
          status: "unknown",
          account: Option.none(),
          detail: Option.some("Could not reach Bitbucket to verify this access token."),
          credentials,
        });
      }
      if (workspacesResponse.success.status >= 200 && workspacesResponse.success.status < 300) {
        const parsedWorkspaces = yield* HttpClientResponse.schemaBodyJson(
          BitbucketWorkspacesProbeSchema,
        )(workspacesResponse.success).pipe(Effect.option);
        if (Option.isNone(parsedWorkspaces)) {
          return toBitbucketAuthResult({
            status: "unknown",
            account: Option.none(),
            detail: Option.some("Bitbucket did not return a valid workspace response."),
            credentials,
          });
        }
        return toBitbucketAuthResult({
          status: "authenticated",
          account: Option.none(),
          detail: Option.some("Authenticated with Bitbucket access token."),
          credentials,
        });
      }
      if (workspacesResponse.success.status >= 300 && workspacesResponse.success.status < 400) {
        return toBitbucketAuthResult({
          status: "unknown",
          account: Option.none(),
          detail: Option.some(
            "Bitbucket redirected the verification request. Check your Bitbucket API configuration.",
          ),
          credentials,
        });
      }
      if (workspacesResponse.success.status === 401) {
        return toBitbucketAuthResult({
          status: "unauthenticated",
          account: Option.none(),
          detail: Option.some(
            "Bitbucket rejected this access token. Check that it is valid and has not expired.",
          ),
          credentials,
        });
      }

      if (workspacesResponse.success.status === 403 && credentials.repository !== undefined) {
        const locator = parseBitbucketRepositorySlug(credentials.repository);
        if (locator !== null) {
          const repoResponse = yield* runProbe(
            `/repositories/${encodeURIComponent(locator.workspace)}/${encodeURIComponent(locator.repoSlug)}`,
          ).pipe(Effect.result);
          if (repoResponse._tag === "Failure") {
            return toBitbucketAuthResult({
              status: "unknown",
              account: Option.none(),
              detail: Option.some("Could not reach Bitbucket to verify this access token."),
              credentials,
            });
          }
          if (repoResponse.success.status >= 200 && repoResponse.success.status < 300) {
            const parsedRepo = yield* HttpClientResponse.schemaBodyJson(
              BitbucketRepositoryProbeSchema,
            )(repoResponse.success).pipe(Effect.option);
            if (Option.isNone(parsedRepo)) {
              return toBitbucketAuthResult({
                status: "unknown",
                account: Option.none(),
                detail: Option.some("Bitbucket did not return a valid repository response."),
                credentials,
              });
            }
            if (parsedRepo.value.is_private !== true) {
              return toBitbucketAuthResult({
                status: "unknown",
                account: Option.none(),
                detail: Option.some(
                  "Enter a private Bitbucket repository (workspace/repo) to verify a repository access token.",
                ),
                credentials,
              });
            }
            return toBitbucketAuthResult({
              status: "authenticated",
              account: Option.none(),
              detail: Option.some(
                `Authenticated with Bitbucket access token for ${locator.workspace}/${locator.repoSlug}.`,
              ),
              credentials,
            });
          }
          if (repoResponse.success.status >= 300 && repoResponse.success.status < 400) {
            return toBitbucketAuthResult({
              status: "unknown",
              account: Option.none(),
              detail: Option.some(
                "Bitbucket redirected the verification request. Check your Bitbucket API configuration.",
              ),
              credentials,
            });
          }
          if (
            repoResponse.success.status === 401 ||
            repoResponse.success.status === 403 ||
            repoResponse.success.status === 404
          ) {
            return toBitbucketAuthResult({
              status: "unauthenticated",
              account: Option.none(),
              detail: Option.some(
                `Bitbucket rejected this access token for ${locator.workspace}/${locator.repoSlug}. Check the repository name and token scopes.`,
              ),
              credentials,
            });
          }
          return toBitbucketAuthResult({
            status: "unknown",
            account: Option.none(),
            detail: Option.some(
              `Bitbucket returned HTTP ${repoResponse.success.status} while verifying this access token.`,
            ),
            credentials,
          });
        }
      }

      return toBitbucketAuthResult({
        status: "unknown",
        account: Option.none(),
        detail: Option.some(
          "Could not verify this access token automatically. Use a workspace access token with workspace read access, or enter a private repository (workspace/repo) to verify a repository access token.",
        ),
        credentials,
      });
    });
  };

  const resolveRepository = Effect.fn("BitbucketApi.resolveRepository")(function* (input: {
    readonly cwd: string;
    readonly context?: SourceControlProvider.SourceControlProviderContext;
    readonly repository?: string;
  }) {
    const fromRepository =
      input.repository !== undefined ? parseBitbucketRepositorySlug(input.repository) : null;
    if (fromRepository) return fromRepository;

    if (input.context !== undefined) {
      const fromContext =
        input.context.provider.kind === "bitbucket"
          ? parseBitbucketRemoteUrl(input.context.remoteUrl, config.baseUrl)
          : null;
      if (fromContext) return fromContext;
      // Never fall back to another remote when the caller selected a specific
      // remote context: a rejected self-hosted origin must not silently route
      // reads or PR creation to a bitbucket.org upstream.
      return yield* new BitbucketApiError({
        operation: "resolveRepository",
        detail: `Remote "${input.context.remoteName}" (${input.context.remoteUrl}) does not match the configured Bitbucket host.`,
      });
    }

    const handle = yield* vcsRegistry.resolve({ cwd: input.cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new BitbucketApiError({
            operation: "resolveRepository",
            detail: `Failed to resolve VCS repository for ${input.cwd}.`,
            cause,
          }),
      ),
    );
    const remotes = yield* handle.driver.listRemotes(input.cwd).pipe(
      Effect.mapError(
        (cause) =>
          new BitbucketApiError({
            operation: "resolveRepository",
            detail: `Failed to list remotes for ${input.cwd}.`,
            cause,
          }),
      ),
    );

    for (const remote of remotes.remotes) {
      const parsed = parseBitbucketRemoteUrl(remote.url, config.baseUrl);
      if (parsed) return parsed;
    }

    return yield* new BitbucketApiError({
      operation: "resolveRepository",
      detail: `No Bitbucket repository remote was detected for ${input.cwd}.`,
    });
  });

  const getRepositoryFromLocator = (repository: BitbucketRepositoryLocator) =>
    executeJson(
      "getRepository",
      HttpClientRequest.get(
        apiUrl(
          `/repositories/${encodeURIComponent(repository.workspace)}/${encodeURIComponent(repository.repoSlug)}`,
        ),
      ),
      RawBitbucketRepositorySchema,
    );

  const getRepository = (input: {
    readonly cwd: string;
    readonly context?: SourceControlProvider.SourceControlProviderContext;
    readonly repository?: string;
  }) => resolveRepository(input).pipe(Effect.flatMap(getRepositoryFromLocator));

  const getBranchingModelFromLocator = (repository: BitbucketRepositoryLocator) =>
    executeJson(
      "getBranchingModel",
      HttpClientRequest.get(
        apiUrl(
          `/repositories/${encodeURIComponent(repository.workspace)}/${encodeURIComponent(repository.repoSlug)}/branching-model`,
        ),
      ),
      RawBitbucketBranchingModelSchema,
    );

  const getRawPullRequestFromRepository = (
    repository: BitbucketRepositoryLocator,
    reference: string,
  ) =>
    executeJson(
      "getPullRequest",
      HttpClientRequest.get(
        apiUrl(
          `/repositories/${encodeURIComponent(repository.workspace)}/${encodeURIComponent(repository.repoSlug)}/pullrequests/${encodeURIComponent(normalizeChangeRequestId(reference))}`,
        ),
      ),
      BitbucketPullRequests.BitbucketPullRequestSchema,
    );

  const getRawPullRequest = (input: {
    readonly cwd: string;
    readonly context?: SourceControlProvider.SourceControlProviderContext;
    readonly reference: string;
  }) =>
    resolveRepository(input).pipe(
      Effect.flatMap((repository) => getRawPullRequestFromRepository(repository, input.reference)),
    );

  const readConfigValueNullable = (cwd: string, key: string) =>
    git.readConfigValue(cwd, key).pipe(Effect.catch(() => Effect.succeed(null)));

  const resolveCheckoutRemote = Effect.fn("BitbucketApi.resolveCheckoutRemote")(function* (input: {
    readonly cwd: string;
    readonly context?: SourceControlProvider.SourceControlProviderContext;
    readonly destinationRepository: BitbucketRepositoryLocator;
    readonly sourceRepositoryName: string;
    readonly isCrossRepository: boolean;
  }) {
    if (
      input.context?.provider.kind === "bitbucket" &&
      !input.isCrossRepository &&
      parseBitbucketRemoteUrl(input.context.remoteUrl, config.baseUrl) !== null
    ) {
      return input.context.remoteName;
    }

    if (!input.isCrossRepository) {
      const remoteName = yield* git
        .resolvePrimaryRemoteName(input.cwd)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (remoteName) return remoteName;
    }

    const cloneUrls = yield* getRepository({
      cwd: input.cwd,
      repository: input.sourceRepositoryName,
      ...(input.context ? { context: input.context } : {}),
    }).pipe(Effect.map(normalizeRepositoryCloneUrls));
    const originRemoteUrl = yield* readConfigValueNullable(input.cwd, "remote.origin.url");
    return yield* git.ensureRemote({
      cwd: input.cwd,
      preferredName: input.isCrossRepository
        ? repositoryOwnerName(input.sourceRepositoryName)
        : input.destinationRepository.workspace,
      url: selectCloneUrl({ cloneUrls, originRemoteUrl }),
    });
  });

  return BitbucketApi.of({
    request: (input) =>
      Effect.gen(function* () {
        const credentials = yield* resolveActiveCredentials();
        let currentUrl = yield* resolveAuthorizedRequestUrl("request", config.baseUrl, input.path);
        for (let hop = 0; hop <= MAX_GET_REDIRECTS; hop += 1) {
          const response = yield* httpClient
            .execute(
              applyBitbucketCredentials(
                HttpClientRequest.make(input.method)(currentUrl).pipe(
                  HttpClientRequest.acceptJson,
                  (request) =>
                    input.body === undefined
                      ? request
                      : HttpClientRequest.bodyText(request, input.body, "application/json"),
                ),
                credentials,
              ),
            )
            .pipe(
              Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT_FETCH_INIT),
              Effect.mapError((cause) => requestError("request", cause)),
            );
          const rawLocation = response.headers["location"]?.trim();
          if (
            input.method === "GET" &&
            isRedirectStatus(response.status) &&
            rawLocation &&
            hop < MAX_GET_REDIRECTS
          ) {
            let resolvedTarget: string;
            try {
              resolvedTarget = new URL(rawLocation, currentUrl).toString();
            } catch {
              return yield* new BitbucketApiError({
                operation: "request",
                status: response.status,
                detail: "Bitbucket returned an invalid redirect location.",
              });
            }
            // Re-validate every redirect hop against the configured API origin so
            // credentials are never forwarded to an untrusted host.
            currentUrl = yield* resolveAuthorizedRequestUrl(
              "request",
              config.baseUrl,
              resolvedTarget,
            );
            continue;
          }
          if (response.status >= 200 && response.status < 300) {
            const body = yield* response.text.pipe(
              Effect.mapError(
                (cause) =>
                  new BitbucketApiError({
                    operation: "request",
                    status: response.status,
                    detail: "Bitbucket returned a response body that could not be read.",
                    cause,
                  }),
              ),
            );
            return {
              status: response.status,
              body,
              ...(rawLocation ? { location: rawLocation } : {}),
            };
          }
          return yield* responseError("request", response);
        }
        return yield* new BitbucketApiError({
          operation: "request",
          detail: "Bitbucket returned too many redirects.",
        });
      }),
    readText: (input) =>
      Effect.gen(function* () {
        const credentials = yield* resolveActiveCredentials();
        const { origin } = new URL(config.baseUrl);
        let currentUrl: string = yield* resolveAuthorizedRequestUrl(
          "readText",
          config.baseUrl,
          input.path,
        );
        let onApi = true;
        for (let hop = 0; hop <= MAX_GET_REDIRECTS; hop += 1) {
          const response: HttpClientResponse.HttpClientResponse = yield* httpClient
            .execute(
              applyBitbucketCredentials(
                HttpClientRequest.get(currentUrl).pipe(
                  HttpClientRequest.setHeader("range", `bytes=-${input.maxBytes}`),
                ),
                onApi ? credentials : null,
              ),
            )
            .pipe(
              Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT_FETCH_INIT),
              Effect.mapError((cause) => requestError("readText", cause)),
            );
          const location = response.headers["location"]?.trim();
          if (isRedirectStatus(response.status) && location) {
            const target = URL.canParse(location, currentUrl)
              ? new URL(location, currentUrl)
              : null;
            const staysOnApi: boolean = onApi && target?.origin === origin;
            if (target === null || (target.protocol !== "https:" && !staysOnApi)) {
              return yield* new BitbucketApiError({
                operation: "readText",
                detail: "Bitbucket returned an invalid redirect location.",
              });
            }
            onApi = staysOnApi;
            currentUrl = target.toString();
            continue;
          }
          // An empty log has no last bytes to ask for.
          if (response.status === 416) return { text: "", truncated: false };
          if (response.status < 200 || response.status >= 300) {
            return yield* onApi
              ? responseError("readText", response)
              : new BitbucketApiError({
                  operation: "readText",
                  // A signed address that ran out says nothing about the account.
                  ...(response.status === 404 ? { status: 404 } : {}),
                  detail: `Bitbucket's storage returned HTTP ${response.status}.`,
                });
          }
          // Not every server takes a range, so the size is kept down here too.
          const { text, dropped } = yield* collectTail(response.stream, input.maxBytes).pipe(
            Effect.catchIf(
              (error) => error.reason._tag === "EmptyBodyError",
              () => Effect.succeed({ text: "", dropped: false }),
            ),
            Effect.mapError((cause) => requestError("readText", cause)),
          );
          const start = /^bytes (\d+)-/u.exec(response.headers["content-range"] ?? "")?.[1];
          return { text, truncated: dropped || (start !== undefined && Number(start) > 0) };
        }
        return yield* new BitbucketApiError({
          operation: "readText",
          detail: "Bitbucket returned too many redirects.",
        });
      }),
    probeAuth: Effect.suspend(() =>
      resolveActiveCredentials().pipe(
        Effect.flatMap((credentials) =>
          credentials === null
            ? Effect.succeed(unauthenticatedBitbucketAuth())
            : verifyCredentials(credentials),
        ),
      ),
    ),
    saveCredentials: (input) =>
      Effect.gen(function* () {
        if (envCredentials !== null) {
          return yield* bitbucketProviderError(
            "saveCredentials",
            "Bitbucket credentials are set through server environment variables (THREADLINES_BITBUCKET_*). Update or remove those variables and restart Threadlines before configuring Bitbucket here.",
          );
        }
        if (Option.isNone(secretStore)) {
          return yield* bitbucketProviderError(
            "saveCredentials",
            "Secret storage is not available on this server.",
          );
        }

        let candidate: BitbucketActiveCredentials;
        let serializedPayload: typeof PersistedBitbucketCredentialsSchema.Type;
        if (input.authType === "api-token") {
          const email = input.email.trim();
          const apiToken = input.apiToken.trim();
          if (
            email.length === 0 ||
            apiToken.length === 0 ||
            CONTROL_CHAR_PATTERN.test(email) ||
            CONTROL_CHAR_PATTERN.test(apiToken) ||
            email.includes(":")
          ) {
            return yield* bitbucketProviderError(
              "saveCredentials",
              "Enter a valid Atlassian email address and API token.",
            );
          }
          candidate = { source: "saved", authType: "api-token", email, apiToken };
          serializedPayload = { version: 1, authType: "api-token", email, apiToken };
        } else {
          const accessToken = input.accessToken.trim();
          if (accessToken.length === 0 || CONTROL_CHAR_PATTERN.test(accessToken)) {
            return yield* bitbucketProviderError(
              "saveCredentials",
              "Enter a valid Bitbucket access token without line breaks.",
            );
          }
          const rawRepository = input.repository?.trim();
          let normalizedRepository: string | undefined;
          if (rawRepository !== undefined && rawRepository.length > 0) {
            const locator = parseBitbucketRepositorySlug(rawRepository);
            if (locator === null || CONTROL_CHAR_PATTERN.test(rawRepository)) {
              return yield* bitbucketProviderError(
                "saveCredentials",
                "Enter the Bitbucket repository as workspace/repository.",
              );
            }
            normalizedRepository = `${locator.workspace}/${locator.repoSlug}`;
          }
          candidate = {
            source: "saved",
            authType: "access-token",
            accessToken,
            ...(normalizedRepository !== undefined ? { repository: normalizedRepository } : {}),
          };
          serializedPayload = {
            version: 1,
            authType: "access-token",
            accessToken,
            ...(normalizedRepository !== undefined ? { repository: normalizedRepository } : {}),
          };
        }

        const verified = yield* verifyCredentials(candidate);
        if (verified.status !== "authenticated") {
          return yield* bitbucketProviderError(
            "saveCredentials",
            Option.getOrElse(
              verified.detail,
              () =>
                "Could not verify Bitbucket credentials. Existing credentials were not changed.",
            ),
          );
        }

        yield* secretStore.value
          .set(
            BITBUCKET_CREDENTIALS_SECRET_KEY,
            textEncoder.encode(JSON.stringify(serializedPayload)),
          )
          .pipe(
            Effect.mapError(() =>
              bitbucketProviderError(
                "saveCredentials",
                "Could not save Bitbucket credentials to server secret storage.",
              ),
            ),
          );
        return verified;
      }),
    clearCredentials: Effect.gen(function* () {
      if (envCredentials !== null) {
        return yield* bitbucketProviderError(
          "clearCredentials",
          "Bitbucket credentials are set through server environment variables (THREADLINES_BITBUCKET_*) and cannot be removed from Settings.",
        );
      }
      if (Option.isNone(secretStore)) {
        return yield* bitbucketProviderError(
          "clearCredentials",
          "Secret storage is not available on this server.",
        );
      }
      yield* secretStore.value
        .remove(BITBUCKET_CREDENTIALS_SECRET_KEY)
        .pipe(
          Effect.mapError(() =>
            bitbucketProviderError(
              "clearCredentials",
              "Could not remove saved Bitbucket credentials from server secret storage.",
            ),
          ),
        );
      return unauthenticatedBitbucketAuth();
    }),
    listPullRequests: (input) =>
      resolveRepository(input).pipe(
        Effect.flatMap((repository) => {
          const states = toBitbucketStates(input.state);
          const escapedBranch = SourceControlProvider.sourceBranch(input)
            .replaceAll("\\", "\\\\")
            .replaceAll('"', '\\"');
          const explicitSourceRepo =
            input.source?.owner !== undefined && input.source?.repository !== undefined
              ? `${input.source.owner}/${input.source.repository}`
              : null;
          const filters = [
            `source.branch.name = "${escapedBranch}"`,
            ...(explicitSourceRepo !== null
              ? [
                  `source.repository.full_name = "${explicitSourceRepo.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`,
                ]
              : []),
            bitbucketStateFilter(states),
          ];
          const query: Record<string, string | ReadonlyArray<string>> = {
            // Keep at least 10 results when no source repo filter was supplied so
            // a single fork PR on the same branch name cannot shadow a same-repo PR.
            pagelen: String(
              Math.max(explicitSourceRepo === null ? 10 : 1, Math.min(input.limit ?? 20, 50)),
            ),
            sort: "-updated_on",
            q: bitbucketQueryString(filters),
            state: states,
          };

          return executeJson(
            "listPullRequests",
            HttpClientRequest.get(
              apiUrl(
                `/repositories/${encodeURIComponent(repository.workspace)}/${encodeURIComponent(repository.repoSlug)}/pullrequests`,
              ),
              { urlParams: query },
            ),
            BitbucketPullRequests.BitbucketPullRequestListSchema,
          );
        }),
        Effect.map((list) =>
          list.values.map(BitbucketPullRequests.normalizeBitbucketPullRequestRecord),
        ),
      ),
    getPullRequest: (input) =>
      getRawPullRequest(input).pipe(
        Effect.map(BitbucketPullRequests.normalizeBitbucketPullRequestRecord),
      ),
    getRepositoryCloneUrls: (input) =>
      getRepository(input).pipe(Effect.map(normalizeRepositoryCloneUrls)),
    listRepositories: (input) =>
      Effect.gen(function* () {
        const limit = Math.max(
          1,
          Math.min(
            MAX_BITBUCKET_LIST_REPOSITORIES_LIMIT,
            input.limit ?? DEFAULT_BITBUCKET_LIST_REPOSITORIES_LIMIT,
          ),
        );
        const requestedHost = input.host?.trim().toLowerCase();
        const configuredHost = canonicalHostFromUrl(config.baseUrl);
        if (
          requestedHost &&
          requestedHost !== "bitbucket.org" &&
          (configuredHost === null || requestedHost !== configuredHost)
        ) {
          return yield* new BitbucketApiError({
            operation: "listRepositories",
            detail: `Bitbucket Cloud repository listing does not support host "${requestedHost}".`,
          });
        }

        const workspacesResult = yield* Effect.gen(function* () {
          const slugs: string[] = [];
          let nextUrl: string | null = apiUrl("/workspaces?pagelen=50");
          for (let page = 0; page < MAX_WORKSPACE_PAGES && nextUrl !== null; page += 1) {
            const authorizedUrl: string = yield* resolveAuthorizedRequestUrl(
              "listRepositories",
              config.baseUrl,
              nextUrl,
            );
            const response: Schema.Schema.Type<typeof RawBitbucketWorkspaceListSchema> =
              yield* executeJson(
                "listRepositories",
                HttpClientRequest.get(authorizedUrl),
                RawBitbucketWorkspaceListSchema,
              );
            for (const workspace of response.values) {
              slugs.push(workspace.slug);
            }
            nextUrl = response.next ?? null;
          }
          return slugs;
        }).pipe(Effect.result);

        if (workspacesResult._tag === "Failure") {
          const err = workspacesResult.failure;
          // Repository-scoped Bitbucket access tokens return HTTP 403 on
          // /workspaces; when the token carries its saved repository slug,
          // surface that single repository cleanly.
          if (err.status === 403) {
            const credentials = yield* resolveActiveCredentials();
            const scopedRepo =
              credentials?.authType === "access-token" ? credentials.repository : undefined;
            const locator = scopedRepo ? parseBitbucketRepositorySlug(scopedRepo) : null;
            if (locator !== null) {
              const single = yield* getRepositoryFromLocator(locator);
              return [normalizeRepositoryCloneUrls(single)];
            }
          }
          return yield* err;
        }

        const slugs = workspacesResult.success;
        if (slugs.length === 0) {
          return [];
        }

        const perWorkspaceLimit = Math.min(100, limit);
        const perWorkspaceResults = yield* Effect.forEach(
          slugs,
          (slug) =>
            Effect.result(
              Effect.gen(function* () {
                const items: Array<{
                  readonly info: SourceControlRepositoryCloneUrls;
                  readonly updatedAtMs: number;
                }> = [];
                let nextUrl: string | null = apiUrl(
                  `/repositories/${encodeURIComponent(slug)}?sort=-updated_on&pagelen=${perWorkspaceLimit}`,
                );
                for (
                  let page = 0;
                  page < MAX_REPO_PAGES_PER_WORKSPACE && nextUrl !== null && items.length < limit;
                  page += 1
                ) {
                  const authorizedUrl: string = yield* resolveAuthorizedRequestUrl(
                    "listRepositories",
                    config.baseUrl,
                    nextUrl,
                  );
                  const response: Schema.Schema.Type<typeof RawBitbucketRepositoryListSchema> =
                    yield* executeJson(
                      "listRepositories",
                      HttpClientRequest.get(authorizedUrl),
                      RawBitbucketRepositoryListSchema,
                    );
                  for (const raw of response.values) {
                    const updatedAtMs = raw.updated_on ? Date.parse(raw.updated_on) : 0;
                    items.push({
                      info: normalizeRepositoryCloneUrls({
                        full_name: raw.full_name,
                        links: raw.links,
                      }),
                      updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : 0,
                    });
                    if (items.length >= limit) {
                      break;
                    }
                  }
                  nextUrl = response.next ?? null;
                }
                return items;
              }),
            ),
          { concurrency: 4 },
        );

        let firstError: BitbucketApiError | null = null;
        let succeededWorkspaceCount = 0;
        const perWorkspaceEntries: Array<
          ReadonlyArray<{
            readonly info: SourceControlRepositoryCloneUrls;
            readonly updatedAtMs: number;
          }>
        > = [];
        for (const result of perWorkspaceResults) {
          if (Result.isSuccess(result)) {
            succeededWorkspaceCount += 1;
            perWorkspaceEntries.push(result.success);
          } else if (firstError === null) {
            firstError = result.failure;
          }
        }
        if (succeededWorkspaceCount === 0 && firstError !== null) {
          return yield* Effect.fail(firstError);
        }

        const flattened = perWorkspaceEntries
          .flat()
          .toSorted((left, right) => right.updatedAtMs - left.updatedAtMs);
        const seen = new Set<string>();
        const repositories: SourceControlRepositoryCloneUrls[] = [];
        for (const entry of flattened) {
          const key = entry.info.nameWithOwner.toLowerCase();
          if (seen.has(key)) {
            continue;
          }
          seen.add(key);
          repositories.push(entry.info);
          if (repositories.length >= limit) {
            break;
          }
        }
        return repositories;
      }),
    listRecentMergedPullRequests: (input) =>
      Effect.gen(function* () {
        if (input.limit <= 0) {
          return [];
        }
        const repository = yield* resolveRepository(input);
        const pageLen = Math.min(Math.max(input.limit * 4, input.limit), 40);
        const payload = yield* executeJson(
          "listRecentMergedPullRequests",
          HttpClientRequest.get(
            apiUrl(
              `/repositories/${encodeURIComponent(repository.workspace)}/${encodeURIComponent(repository.repoSlug)}/pullrequests?state=MERGED&sort=-updated_on&pagelen=${pageLen}`,
            ),
          ),
          RawBitbucketRecentPullRequestListSchema,
        );
        const samples: SourceControlProvider.ChangeRequestSample[] = [];
        for (const item of payload.values) {
          const authorType = item.author?.type?.trim().toLowerCase();
          if (authorType && authorType !== "user") {
            continue;
          }
          const title = item.title.trim();
          if (title.length === 0) {
            continue;
          }
          samples.push({
            title,
            body: item.description?.trim() ?? "",
          });
          if (samples.length >= input.limit) {
            break;
          }
        }
        return samples;
      }),
    createRepository: (input) =>
      (input.visibility === "internal"
        ? Effect.fail(
            new BitbucketApiError({
              operation: "createRepository",
              detail: "Bitbucket repositories do not support internal visibility.",
            }),
          )
        : requireRepositoryLocator("createRepository", input.repository)
      ).pipe(
        Effect.flatMap((repository) =>
          executeJson(
            "createRepository",
            HttpClientRequest.post(
              apiUrl(
                `/repositories/${encodeURIComponent(repository.workspace)}/${encodeURIComponent(repository.repoSlug)}`,
              ),
            ).pipe(
              HttpClientRequest.bodyJsonUnsafe({
                scm: "git",
                is_private: input.visibility === "private",
                ...(input.description ? { description: input.description } : {}),
              }),
            ),
            RawBitbucketRepositorySchema,
          ),
        ),
        Effect.map(normalizeCreatedRepositoryCloneUrls),
      ),
    createPullRequest: (input) =>
      Effect.gen(function* () {
        const repository = yield* resolveRepository(input);
        const description = yield* fileSystem.readFileString(input.bodyFile).pipe(
          Effect.mapError(
            (cause) =>
              new BitbucketApiError({
                operation: "createPullRequest",
                detail: `Failed to read pull request body file ${input.bodyFile}.`,
                cause,
              }),
          ),
        );
        const sourceOwner = sourceWorkspace(input);
        const body = {
          title: input.title,
          description,
          source: {
            branch: {
              name: SourceControlProvider.sourceBranch(input),
            },
            ...(sourceOwner
              ? {
                  repository: {
                    full_name: `${sourceOwner}/${input.source?.repository ?? repository.repoSlug}`,
                  },
                }
              : {}),
          },
          destination: {
            branch: {
              name: input.target?.refName ?? input.baseBranch,
            },
          },
          ...(input.draft ? { draft: true } : {}),
        };

        yield* executeJson(
          "createPullRequest",
          HttpClientRequest.post(
            apiUrl(
              `/repositories/${encodeURIComponent(repository.workspace)}/${encodeURIComponent(repository.repoSlug)}/pullrequests`,
            ),
          ).pipe(HttpClientRequest.bodyJsonUnsafe(body)),
          BitbucketPullRequests.BitbucketPullRequestSchema,
        );
      }),
    getDefaultBranch: (input) =>
      resolveRepository(input).pipe(
        Effect.flatMap((locator) =>
          Effect.all(
            {
              repository: getRepositoryFromLocator(locator),
              branchingModel: getBranchingModelFromLocator(locator).pipe(
                Effect.catch(() =>
                  Effect.succeed<typeof RawBitbucketBranchingModelSchema.Type | null>(null),
                ),
              ),
            },
            { concurrency: "unbounded" },
          ),
        ),
        Effect.map(defaultChangeRequestTargetBranch),
      ),
    // Bitbucket Cloud pull requests are Git-backed and Bitbucket does not provide
    // an official checkout CLI. This provider-local path uses GitVcsDriver as a
    // narrow escape hatch to materialize Bitbucket PR refs. Do not generalize this
    // as the source-control provider model: if we support non-Git-compatible
    // hosting providers or native JJ/Sapling checkout flows, move this into a
    // VCS-specific change-request checkout capability.
    checkoutPullRequest: (input) =>
      Effect.gen(function* () {
        const destinationRepository = yield* resolveRepository(input);
        const pullRequest = yield* getRawPullRequestFromRepository(
          destinationRepository,
          input.reference,
        );
        const destinationRepositoryName =
          repositoryNameWithOwner(pullRequest.destination.repository) ??
          `${destinationRepository.workspace}/${destinationRepository.repoSlug}`;
        const sourceRepositoryName =
          repositoryNameWithOwner(pullRequest.source.repository) ?? destinationRepositoryName;
        const isCrossRepository = sourceRepositoryName !== destinationRepositoryName;
        const remoteName = yield* resolveCheckoutRemote({
          cwd: input.cwd,
          destinationRepository,
          sourceRepositoryName,
          isCrossRepository,
          ...(input.context ? { context: input.context } : {}),
        });
        const remoteBranch = pullRequest.source.branch.name;
        const localBranch = checkoutBranchName({
          pullRequestId: pullRequest.id,
          headBranch: remoteBranch,
          isCrossRepository,
        });
        const localBranchNames = yield* git.listLocalBranchNames(input.cwd);
        const localBranchExists = localBranchNames.includes(localBranch);

        if (input.force === true || !localBranchExists) {
          yield* git.fetchRemoteBranch({
            cwd: input.cwd,
            remoteName,
            remoteBranch,
            localBranch,
          });
        } else {
          yield* git.fetchRemoteTrackingBranch({
            cwd: input.cwd,
            remoteName,
            remoteBranch,
          });
        }

        yield* git.setBranchUpstream({
          cwd: input.cwd,
          branch: localBranch,
          remoteName,
          remoteBranch,
        });
        yield* Effect.scoped(git.switchRef({ cwd: input.cwd, refName: localBranch }));
      }).pipe(
        Effect.mapError((cause) =>
          isBitbucketApiError(cause)
            ? cause
            : new BitbucketApiError({
                operation: "checkoutPullRequest",
                detail: cause instanceof Error ? cause.message : String(cause),
                cause,
              }),
        ),
      ),
  });
});

export const layer = Layer.effect(BitbucketApi, make());
