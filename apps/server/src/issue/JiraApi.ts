import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import {
  IssueServiceError,
  TrimmedNonEmptyString,
  type JiraAuthSiteStatus,
  type JiraAuthStatusResult,
  type JiraCredentialsClearInput,
  type JiraCredentialsSaveInput,
} from "@threadlines/contracts";

import { ServerSecretStore } from "../auth/Services/ServerSecretStore.ts";

export const JIRA_CREDENTIALS_SECRET_KEY = "issues-jira-credentials";
const ATLASSIAN_API_GATEWAY_ORIGIN = "https://api.atlassian.com";
const CONTROL_CHAR_PATTERN = /[\r\n\0]/u;
const JIRA_CLOUD_HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const NO_REDIRECT_FETCH_INIT: globalThis.RequestInit = { redirect: "manual" };
const REQUEST_TIMEOUT = "20 seconds";
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const JiraApiEnvConfig = Config.all({
  site: Config.String("THREADLINES_JIRA_SITE").pipe(Config.option),
  host: Config.String("THREADLINES_JIRA_HOST").pipe(Config.option),
  email: Config.String("THREADLINES_JIRA_EMAIL").pipe(Config.option),
  apiToken: Config.String("THREADLINES_JIRA_API_TOKEN").pipe(Config.option),
});

export class JiraApiError extends Schema.TaggedError<JiraApiError>()("JiraApiError", {
  operation: Schema.String,
  detail: Schema.String,
  status: Schema.optional(Schema.Number),
  reason: Schema.optional(
    Schema.Literals(["unauthenticated", "rate-limited", "not-found", "unsupported", "failed"]),
  ),
}) {
  override get message(): string {
    return `Jira API failed in ${this.operation}: ${this.detail}`;
  }
}

const PersistedJiraSiteSchema = Schema.Struct({
  host: TrimmedNonEmptyString,
  email: TrimmedNonEmptyString,
  apiToken: TrimmedNonEmptyString,
  apiMode: Schema.Literals(["classic", "scoped"]),
  cloudId: Schema.optionalKey(TrimmedNonEmptyString),
});
type PersistedJiraSite = typeof PersistedJiraSiteSchema.Type;

const PersistedJiraCredentialsSchema = Schema.Struct({
  version: Schema.Literal(1),
  sites: Schema.Array(PersistedJiraSiteSchema),
});

const decodePersistedJiraCredentials = Schema.decodeUnknownOption(
  Schema.fromJsonString(PersistedJiraCredentialsSchema),
);

export interface JiraConfiguredSite {
  readonly host: string;
  readonly email: string;
  readonly apiToken: string;
  readonly apiMode: "classic" | "scoped";
  readonly cloudId?: string;
  readonly source: "saved" | "env";
}

export interface JiraViewerProfile {
  readonly accountId: string;
  readonly displayName: string;
  readonly emailAddress: string | null;
}

export interface JiraApiResponse {
  readonly status: number;
  readonly body: string;
}

export interface JiraApiShape {
  readonly listConfiguredSites: Effect.Effect<ReadonlyArray<JiraConfiguredSite>>;
  readonly getStatus: Effect.Effect<JiraAuthStatusResult>;
  readonly probeSite: (host: string) => Effect.Effect<JiraViewerProfile, JiraApiError>;
  readonly saveCredentials: (
    input: JiraCredentialsSaveInput,
  ) => Effect.Effect<JiraAuthStatusResult, IssueServiceError>;
  readonly clearCredentials: (
    input: JiraCredentialsClearInput,
  ) => Effect.Effect<JiraAuthStatusResult, IssueServiceError>;
  readonly request: (input: {
    readonly operation: string;
    readonly host: string;
    readonly method: "GET" | "POST" | "PUT" | "DELETE";
    readonly path: string;
    readonly body?: unknown;
  }) => Effect.Effect<JiraApiResponse, JiraApiError>;
}

export class JiraApi extends Context.Service<JiraApi, JiraApiShape>()(
  "threadlines/issue/JiraApi",
) {}

/**
 * Validates and normalizes a Jira Cloud hostname strictly to `*.atlassian.net`.
 * Rejects third-party domains, lookalike hosts, HTTP URLs, paths, ports, and userinfo
 * so Atlassian API tokens can never be sent to an untrusted host.
 */
export function normalizeJiraCloudSite(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || CONTROL_CHAR_PATTERN.test(trimmed)) return null;

  let candidate = trimmed;
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(candidate)) {
    if (!candidate.toLowerCase().startsWith("https://")) return null;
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
      parsed.port.length > 0 ||
      parsed.search.length > 0 ||
      parsed.hash.length > 0 ||
      (parsed.pathname !== "/" && parsed.pathname !== "")
    ) {
      return null;
    }
    candidate = parsed.hostname;
  } else {
    candidate = candidate.replace(/\/+$/u, "");
    if (
      candidate.includes("/") ||
      candidate.includes("?") ||
      candidate.includes("#") ||
      candidate.includes("@") ||
      candidate.includes(":") ||
      /\s/u.test(candidate)
    ) {
      return null;
    }
  }

  const host = candidate.toLowerCase();
  if (!JIRA_CLOUD_HOST_PATTERN.test(host)) return null;
  return host;
}

function basicAuthHeader(email: string, apiToken: string): string {
  return `Basic ${Buffer.from(`${email}:${apiToken}`, "utf8").toString("base64")}`;
}

function mapHttpStatusToReason(status: number): JiraApiError["reason"] {
  if (status === 401 || status === 403) return "unauthenticated";
  if (status === 404) return "not-found";
  if (status === 429) return "rate-limited";
  return "failed";
}

function extractJiraErrorDetail(status: number, body: string): string {
  const trimmed = body.trim();
  if (trimmed.length > 0) {
    try {
      const parsed = JSON.parse(trimmed) as {
        readonly errorMessages?: ReadonlyArray<string>;
        readonly errors?: Readonly<Record<string, string>>;
        readonly message?: string;
      };
      const messages = [
        ...(Array.isArray(parsed.errorMessages) ? parsed.errorMessages : []),
        ...(parsed.errors ? Object.values(parsed.errors) : []),
        ...(typeof parsed.message === "string" ? [parsed.message] : []),
      ]
        .map((m) => m.trim())
        .filter((m) => m.length > 0);
      if (messages.length > 0) {
        return messages[0]!;
      }
    } catch {
      // fall back to trimmed snippet
    }
    return `Jira returned HTTP ${status}: ${trimmed.slice(0, 240)}`;
  }
  return `Jira returned HTTP ${status}.`;
}

function parseViewerProfile(raw: string): JiraViewerProfile | null {
  try {
    const parsed = JSON.parse(raw) as {
      readonly accountId?: unknown;
      readonly displayName?: unknown;
      readonly emailAddress?: unknown;
    };
    const accountId =
      typeof parsed.accountId === "string" && parsed.accountId.trim().length > 0
        ? parsed.accountId.trim()
        : null;
    if (!accountId) return null;
    const displayName =
      typeof parsed.displayName === "string" && parsed.displayName.trim().length > 0
        ? parsed.displayName.trim()
        : accountId;
    const emailAddress =
      typeof parsed.emailAddress === "string" && parsed.emailAddress.trim().length > 0
        ? parsed.emailAddress.trim()
        : null;
    return { accountId, displayName, emailAddress };
  } catch {
    return null;
  }
}

function buildTrustedRestBase(site: {
  readonly host: string;
  readonly apiMode: "classic" | "scoped";
  readonly cloudId?: string;
}): Effect.Effect<{ readonly baseUrl: string; readonly expectedOrigin: string }, JiraApiError> {
  const host = normalizeJiraCloudSite(site.host);
  if (!host) {
    return Effect.fail(
      new JiraApiError({
        operation: "resolveUrl",
        reason: "unauthenticated",
        detail: "Refused to send Jira credentials to an untrusted host.",
      }),
    );
  }

  if (site.apiMode === "scoped") {
    const cloudId = site.cloudId?.trim() ?? "";
    if (!UUID_PATTERN.test(cloudId)) {
      return Effect.fail(
        new JiraApiError({
          operation: "resolveUrl",
          reason: "unauthenticated",
          detail: "Jira scoped token is missing a valid Atlassian Cloud ID.",
        }),
      );
    }
    return Effect.succeed({
      baseUrl: `${ATLASSIAN_API_GATEWAY_ORIGIN}/ex/jira/${cloudId}`,
      expectedOrigin: ATLASSIAN_API_GATEWAY_ORIGIN,
    });
  }

  return Effect.succeed({
    baseUrl: `https://${host}`,
    expectedOrigin: `https://${host}`,
  });
}

function buildTrustedRequestUrl(input: {
  readonly operation: string;
  readonly baseUrl: string;
  readonly expectedOrigin: string;
  readonly path: string;
}): Effect.Effect<string, JiraApiError> {
  const trimmed = input.path.trim();
  if (
    trimmed.length === 0 ||
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    CONTROL_CHAR_PATTERN.test(trimmed)
  ) {
    return Effect.fail(
      new JiraApiError({
        operation: input.operation,
        reason: "failed",
        detail: "Jira request path is invalid.",
      }),
    );
  }

  const full = `${input.baseUrl}${trimmed}`;
  let target: URL;
  try {
    target = new URL(full);
  } catch {
    return Effect.fail(
      new JiraApiError({
        operation: input.operation,
        reason: "failed",
        detail: "Jira request URL is invalid.",
      }),
    );
  }

  if (target.origin !== input.expectedOrigin) {
    return Effect.fail(
      new JiraApiError({
        operation: input.operation,
        reason: "unauthenticated",
        detail: "Refused to send Jira credentials to an unexpected host.",
      }),
    );
  }
  return Effect.succeed(target.toString());
}

export const make = Effect.fn("makeJiraApi")(function* () {
  const config = yield* JiraApiEnvConfig;
  const httpClient = yield* HttpClient.HttpClient;
  const secretStore = yield* Effect.serviceOption(ServerSecretStore);

  // Cache resolved mode (classic vs scoped) for env-configured sites so scoped
  // env tokens do not repeat the tenant_info fallback on every request.
  const envResolvedMode = new Map<
    string,
    { readonly apiMode: "classic" | "scoped"; readonly cloudId?: string }
  >();

  const readEnvSite = (): JiraConfiguredSite | null => {
    const rawSite = Option.getOrUndefined(config.site) ?? Option.getOrUndefined(config.host);
    const email = Option.getOrUndefined(config.email)?.trim();
    const apiToken = Option.getOrUndefined(config.apiToken)?.trim();
    if (!rawSite || !email || !apiToken) return null;
    if (CONTROL_CHAR_PATTERN.test(email) || CONTROL_CHAR_PATTERN.test(apiToken)) return null;
    const host = normalizeJiraCloudSite(rawSite);
    if (!host) return null;
    const cached = envResolvedMode.get(host);
    return {
      host,
      email,
      apiToken,
      apiMode: cached?.apiMode ?? "classic",
      ...(cached?.cloudId ? { cloudId: cached.cloudId } : {}),
      source: "env",
    };
  };

  const readSavedSites = (): Effect.Effect<ReadonlyArray<PersistedJiraSite>> => {
    if (Option.isNone(secretStore)) return Effect.succeed([]);
    return secretStore.value.get(JIRA_CREDENTIALS_SECRET_KEY).pipe(
      Effect.map((bytes): ReadonlyArray<PersistedJiraSite> => {
        if (bytes === null) return [];
        const decoded = decodePersistedJiraCredentials(textDecoder.decode(bytes));
        if (Option.isNone(decoded)) return [];
        return decoded.value.sites.filter((entry) => normalizeJiraCloudSite(entry.host) !== null);
      }),
      Effect.catch(() => Effect.succeed([])),
    );
  };

  const writeSavedSites = (sites: ReadonlyArray<PersistedJiraSite>) => {
    if (Option.isNone(secretStore)) {
      return Effect.fail(
        new IssueServiceError({
          operation: "jiraCredentials",
          reason: "failed",
          detail: "Server secret storage is unavailable.",
        }),
      );
    }
    const payload = JSON.stringify({ version: 1, sites });
    return secretStore.value.set(JIRA_CREDENTIALS_SECRET_KEY, textEncoder.encode(payload)).pipe(
      Effect.mapError(
        (cause) =>
          new IssueServiceError({
            operation: "jiraCredentials",
            reason: "failed",
            detail: cause.message,
          }),
      ),
    );
  };

  const listConfiguredSites: JiraApiShape["listConfiguredSites"] = Effect.gen(function* () {
    const saved = yield* readSavedSites();
    const byHost = new Map<string, JiraConfiguredSite>();
    for (const entry of saved) {
      const host = normalizeJiraCloudSite(entry.host);
      if (!host) continue;
      byHost.set(host, {
        host,
        email: entry.email,
        apiToken: entry.apiToken,
        apiMode: entry.apiMode,
        ...(entry.cloudId ? { cloudId: entry.cloudId } : {}),
        source: "saved",
      });
    }
    const envSite = readEnvSite();
    if (envSite && !byHost.has(envSite.host)) {
      byHost.set(envSite.host, envSite);
    }
    return [...byHost.values()].toSorted((a, b) => a.host.localeCompare(b.host));
  });

  const executeRaw = (input: {
    readonly operation: string;
    readonly url: string;
    readonly method: "GET" | "POST" | "PUT" | "DELETE";
    readonly authHeader?: string;
    readonly body?: unknown;
  }): Effect.Effect<JiraApiResponse, JiraApiError> =>
    Effect.gen(function* () {
      let req =
        input.method === "POST"
          ? HttpClientRequest.post(input.url)
          : input.method === "PUT"
            ? HttpClientRequest.put(input.url)
            : input.method === "DELETE"
              ? HttpClientRequest.delete(input.url)
              : HttpClientRequest.get(input.url);
      req = req.pipe(HttpClientRequest.acceptJson);
      if (input.authHeader) {
        req = req.pipe(HttpClientRequest.setHeader("Authorization", input.authHeader));
      }
      if (input.body !== undefined) {
        req = req.pipe(HttpClientRequest.bodyJsonUnsafe(input.body));
      }

      const response = yield* httpClient.execute(req).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT_FETCH_INIT),
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.mapError(
          (cause) =>
            new JiraApiError({
              operation: input.operation,
              reason: "failed",
              detail: cause instanceof Error ? cause.message : String(cause),
            }),
        ),
      );

      if (response.status >= 300 && response.status < 400) {
        return yield* new JiraApiError({
          operation: input.operation,
          status: response.status,
          reason: "unauthenticated",
          detail: "Jira returned a redirect instead of an API response.",
        });
      }

      const body = yield* response.text.pipe(Effect.catch(() => Effect.succeed("")));
      return { status: response.status, body };
    });

  const resolveCloudId = (host: string): Effect.Effect<string | null> =>
    Effect.gen(function* () {
      const normalized = normalizeJiraCloudSite(host);
      if (!normalized) return null;
      const res = yield* executeRaw({
        operation: "resolveCloudId",
        url: `https://${normalized}/_edge/tenant_info`,
        method: "GET",
      }).pipe(Effect.catch(() => Effect.succeed(null)));
      if (!res || res.status < 200 || res.status >= 300) return null;
      try {
        const parsed = JSON.parse(res.body) as { readonly cloudId?: unknown };
        const cloudId = typeof parsed.cloudId === "string" ? parsed.cloudId.trim() : "";
        return UUID_PATTERN.test(cloudId) ? cloudId : null;
      } catch {
        return null;
      }
    });

  const probeWithCredentials = (input: {
    readonly host: string;
    readonly email: string;
    readonly apiToken: string;
    readonly apiMode?: "classic" | "scoped";
    readonly cloudId?: string;
  }): Effect.Effect<
    {
      readonly profile: JiraViewerProfile;
      readonly apiMode: "classic" | "scoped";
      readonly cloudId?: string;
    },
    JiraApiError
  > =>
    Effect.gen(function* () {
      const authHeader = basicAuthHeader(input.email, input.apiToken);

      const attempt = (mode: "classic" | "scoped", cloudId?: string) =>
        Effect.gen(function* () {
          const { baseUrl, expectedOrigin } = yield* buildTrustedRestBase({
            host: input.host,
            apiMode: mode,
            ...(cloudId ? { cloudId } : {}),
          });
          const url = yield* buildTrustedRequestUrl({
            operation: "probeAuth",
            baseUrl,
            expectedOrigin,
            path: "/rest/api/3/myself",
          });
          return yield* executeRaw({
            operation: "probeAuth",
            url,
            method: "GET",
            authHeader,
          });
        });

      const primaryMode = input.apiMode ?? "classic";
      const first = yield* attempt(primaryMode, input.cloudId);
      if (first.status >= 200 && first.status < 300) {
        const profile = parseViewerProfile(first.body);
        if (!profile) {
          return yield* new JiraApiError({
            operation: "probeAuth",
            status: first.status,
            reason: "failed",
            detail: "Jira returned an unexpected response from /rest/api/3/myself.",
          });
        }
        return {
          profile,
          apiMode: primaryMode,
          ...(input.cloudId ? { cloudId: input.cloudId } : {}),
        };
      }

      // Scoped Atlassian API tokens return HTTP 401 against `<site>.atlassian.net`
      // and must route through `https://api.atlassian.com/ex/jira/<cloudId>`.
      if (primaryMode === "classic" && first.status === 401) {
        const cloudId = yield* resolveCloudId(input.host);
        if (cloudId) {
          const scoped = yield* attempt("scoped", cloudId);
          if (scoped.status >= 200 && scoped.status < 300) {
            const profile = parseViewerProfile(scoped.body);
            if (!profile) {
              return yield* new JiraApiError({
                operation: "probeAuth",
                status: scoped.status,
                reason: "failed",
                detail: "Jira returned an unexpected response from /rest/api/3/myself.",
              });
            }
            return {
              profile,
              apiMode: "scoped" as const,
              cloudId,
            };
          }
          return yield* new JiraApiError({
            operation: "probeAuth",
            status: scoped.status,
            reason: mapHttpStatusToReason(scoped.status),
            detail: extractJiraErrorDetail(scoped.status, scoped.body),
          });
        }
      }

      return yield* new JiraApiError({
        operation: "probeAuth",
        status: first.status,
        reason: mapHttpStatusToReason(first.status),
        detail: extractJiraErrorDetail(first.status, first.body),
      });
    });

  const probeSiteRecord = (site: JiraConfiguredSite): Effect.Effect<JiraAuthSiteStatus> =>
    probeWithCredentials(site).pipe(
      Effect.map(({ profile, apiMode, cloudId }): JiraAuthSiteStatus => {
        if (site.source === "env" && apiMode === "scoped" && cloudId) {
          envResolvedMode.set(site.host, { apiMode, cloudId });
        }
        return {
          host: site.host,
          account: profile.displayName,
          accountId: profile.accountId,
          email: profile.emailAddress ?? site.email,
          source: site.source,
          status: "authenticated",
          detail: null,
        };
      }),
      Effect.catch((error): Effect.Effect<JiraAuthSiteStatus> =>
        Effect.succeed({
          host: site.host,
          account: null,
          accountId: null,
          email: site.email,
          source: site.source,
          status: error.reason === "unauthenticated" ? "unauthenticated" : "error",
          detail: error.detail,
        }),
      ),
    );

  const getStatus: JiraApiShape["getStatus"] = Effect.gen(function* () {
    const sites = yield* listConfiguredSites;
    const statuses = yield* Effect.forEach(sites, probeSiteRecord, { concurrency: 3 });
    return { sites: statuses } satisfies JiraAuthStatusResult;
  });

  const probeSite: JiraApiShape["probeSite"] = (rawHost) =>
    Effect.gen(function* () {
      const host = normalizeJiraCloudSite(rawHost);
      if (!host) {
        return yield* new JiraApiError({
          operation: "probeSite",
          reason: "unauthenticated",
          detail: "Enter a valid Jira Cloud site (*.atlassian.net).",
        });
      }
      const sites = yield* listConfiguredSites;
      const site = sites.find((candidate) => candidate.host === host);
      if (!site) {
        return yield* new JiraApiError({
          operation: "probeSite",
          reason: "unauthenticated",
          detail: `Jira Cloud site "${host}" is not configured.`,
        });
      }
      const verified = yield* probeWithCredentials(site);
      if (site.source === "env" && verified.apiMode === "scoped" && verified.cloudId) {
        envResolvedMode.set(site.host, {
          apiMode: verified.apiMode,
          cloudId: verified.cloudId,
        });
      }
      return verified.profile;
    });

  const saveCredentials: JiraApiShape["saveCredentials"] = (input) =>
    Effect.gen(function* () {
      const host = normalizeJiraCloudSite(input.site);
      if (!host) {
        return yield* new IssueServiceError({
          operation: "jiraSaveCredentials",
          reason: "failed",
          detail:
            "Enter a Jira Cloud site domain ending in .atlassian.net (for example acme.atlassian.net).",
        });
      }
      const email = input.email.trim();
      const apiToken = input.apiToken.trim();
      if (
        email.length === 0 ||
        apiToken.length === 0 ||
        CONTROL_CHAR_PATTERN.test(email) ||
        CONTROL_CHAR_PATTERN.test(apiToken)
      ) {
        return yield* new IssueServiceError({
          operation: "jiraSaveCredentials",
          reason: "failed",
          detail: "Enter a valid Atlassian email and API token.",
        });
      }

      const verified = yield* probeWithCredentials({ host, email, apiToken }).pipe(
        Effect.mapError(
          (error) =>
            new IssueServiceError({
              operation: "jiraSaveCredentials",
              reason: error.reason === "unauthenticated" ? "unauthenticated" : "failed",
              detail: error.detail,
            }),
        ),
      );

      const existing = yield* readSavedSites();
      const next: PersistedJiraSite[] = [
        ...existing.filter((entry) => normalizeJiraCloudSite(entry.host) !== host),
        {
          host,
          email,
          apiToken,
          apiMode: verified.apiMode,
          ...(verified.cloudId ? { cloudId: verified.cloudId } : {}),
        },
      ];
      yield* writeSavedSites(next);
      return yield* getStatus;
    });

  const clearCredentials: JiraApiShape["clearCredentials"] = (input) =>
    Effect.gen(function* () {
      const host = normalizeJiraCloudSite(input.host);
      if (!host) {
        return yield* new IssueServiceError({
          operation: "jiraClearCredentials",
          reason: "failed",
          detail: "Enter a valid Jira Cloud site (*.atlassian.net).",
        });
      }
      const existing = yield* readSavedSites();
      const filtered = existing.filter((entry) => normalizeJiraCloudSite(entry.host) !== host);
      if (filtered.length === existing.length) {
        const envSite = readEnvSite();
        if (envSite?.host === host) {
          return yield* new IssueServiceError({
            operation: "jiraClearCredentials",
            reason: "unsupported",
            detail: `Jira Cloud site "${host}" is configured via environment variables and cannot be removed from Settings.`,
          });
        }
      } else {
        yield* writeSavedSites(filtered);
      }
      return yield* getStatus;
    });

  const request: JiraApiShape["request"] = (input) =>
    Effect.gen(function* () {
      const host = normalizeJiraCloudSite(input.host);
      if (!host) {
        return yield* new JiraApiError({
          operation: input.operation,
          reason: "unauthenticated",
          detail: "Refused to send Jira credentials to an untrusted host.",
        });
      }
      const sites = yield* listConfiguredSites;
      const site = sites.find((candidate) => candidate.host === host);
      if (!site) {
        return yield* new JiraApiError({
          operation: input.operation,
          reason: "unauthenticated",
          detail: `Jira Cloud site "${host}" is not configured.`,
        });
      }

      const executeAgainst = (apiMode: "classic" | "scoped", cloudId?: string) =>
        Effect.gen(function* () {
          const { baseUrl, expectedOrigin } = yield* buildTrustedRestBase({
            host: site.host,
            apiMode,
            ...(cloudId ? { cloudId } : {}),
          });
          const url = yield* buildTrustedRequestUrl({
            operation: input.operation,
            baseUrl,
            expectedOrigin,
            path: input.path,
          });
          return yield* executeRaw({
            operation: input.operation,
            url,
            method: input.method,
            authHeader: basicAuthHeader(site.email, site.apiToken),
            ...(input.body !== undefined ? { body: input.body } : {}),
          });
        });

      let response = yield* executeAgainst(site.apiMode, site.cloudId);
      if (site.source === "env" && site.apiMode === "classic" && response.status === 401) {
        const cloudId = yield* resolveCloudId(site.host);
        if (cloudId) {
          const scopedResponse = yield* executeAgainst("scoped", cloudId);
          if (scopedResponse.status >= 200 && scopedResponse.status < 300) {
            envResolvedMode.set(site.host, { apiMode: "scoped", cloudId });
          }
          response = scopedResponse;
        }
      }

      if (response.status < 200 || response.status >= 300) {
        return yield* new JiraApiError({
          operation: input.operation,
          status: response.status,
          reason: mapHttpStatusToReason(response.status),
          detail: extractJiraErrorDetail(response.status, response.body),
        });
      }

      return response;
    });

  return JiraApi.of({
    listConfiguredSites,
    getStatus,
    probeSite,
    saveCredentials,
    clearCredentials,
    request,
  });
});

export const layer = Layer.effect(JiraApi, make()).pipe(Layer.provide(FetchHttpClient.layer));
