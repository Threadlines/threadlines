import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import {
  TrimmedNonEmptyString,
  type SourceControlRepositoryVisibility,
  type VcsError,
} from "@threadlines/contracts";
import { parseGitRemoteEndpoint } from "@threadlines/shared/git";
import { buildAzureDevOpsOrganizationUrl } from "@threadlines/shared/sourceControl";

import { ServerSecretStore } from "../auth/Services/ServerSecretStore.ts";
import { jjBackingGitEnvSync } from "../vcs/jjLayout.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as AzureDevOpsAuth from "./AzureDevOpsAuth.ts";
import * as AzureDevOpsPullRequests from "./azureDevOpsPullRequests.ts";
import * as SourceControlProvider from "./SourceControlProvider.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
/** Microsoft Entra resource ID for Azure DevOps REST APIs (`az rest --resource`). */
export const AZURE_DEVOPS_RESOURCE_ID = "499b84ac-1321-427f-aa17-267ca6975798";
const AZURE_DEVOPS_REST_API_VERSION = "7.1";
const DEFAULT_LIST_REPOSITORIES_LIMIT = 100;
const MAX_LIST_REPOSITORIES_LIMIT = 100;
const AZURE_ORG_REPOSITORIES_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const VISUALSTUDIO_ORG_HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.visualstudio\.com$/iu;

/**
 * Strictly validates that a URL points at a built-in cloud Azure DevOps REST
 * host over HTTPS before passing the user's Entra bearer token via `az rest`.
 */
export function isTrustedAzureDevOpsRestHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  if (lower === "dev.azure.com" || lower === "app.vssps.visualstudio.com") {
    return true;
  }
  if (lower === "vs-ssh.visualstudio.com") {
    return false;
  }
  return VISUALSTUDIO_ORG_HOST_PATTERN.test(lower);
}

export class AzureDevOpsCliError extends Schema.TaggedError<AzureDevOpsCliError>()(
  "AzureDevOpsCliError",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Azure DevOps CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export interface AzureDevOpsRepositoryCloneUrls {
  readonly nameWithOwner: string;
  readonly url: string;
  readonly sshUrl: string;
  readonly defaultBranch?: string;
}

export interface AzureDevOpsInvokeInput {
  readonly operation: string;
  readonly cwd: string;
  readonly organization: string;
  readonly area: string;
  readonly resource: string;
  readonly method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  readonly apiVersion?: string;
  readonly routeParameters?: Readonly<Record<string, string>>;
  readonly queryParameters?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly mediaType?: string;
  readonly acceptMediaType?: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

export interface AzureDevOpsInvokeBinaryInput extends Omit<
  AzureDevOpsInvokeInput,
  "method" | "maxOutputBytes"
> {
  readonly method: "GET" | "POST";
  readonly maxBytes: number;
}

export const AZURE_DEVOPS_BINARY_LIMIT_EXCEEDED_MARKER = "binary response exceeded the";

export interface AzureDevOpsCliShape {
  readonly execute: (input: {
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    /**
     * Words someone wrote, by flag, such as `{ "--title": title }`. Each goes in through a
     * private file: on Windows a command line can't hold line breaks or long text, and
     * `az` takes a value that starts with `@` for a file to read.
     */
    readonly textArgs?: Readonly<Record<string, string>>;
    readonly stdin?: string;
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
  }) => Effect.Effect<VcsProcess.VcsProcessOutput, AzureDevOpsCliError>;

  /**
   * Executes an authenticated `az rest` request against a strictly validated
   * built-in Azure DevOps HTTPS host, staging any JSON payload in a temporary
   * file (`--body @file`) so untrusted content never appears in process argv.
   */
  readonly rest: (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly method: "get" | "post" | "patch" | "put" | "delete";
    readonly url: string;
    readonly body?: unknown;
    readonly contentType?: string;
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
  }) => Effect.Effect<VcsProcess.VcsProcessOutput, AzureDevOpsCliError>;

  /**
   * Resolves the trusted Azure DevOps organization base URL
   * (`https://dev.azure.com/{org}` or `https://{org}.visualstudio.com`) from
   * the checkout's Git remotes (or explicit `*.visualstudio.com` host) without
   * making a network call.
   */
  readonly getCheckoutOrganization: (input: {
    readonly cwd: string;
    readonly host?: string;
  }) => Effect.Effect<string | null, AzureDevOpsCliError>;

  /**
   * Executes an authenticated `az devops invoke` JSON request against a
   * strictly validated built-in Azure DevOps HTTPS organization URL. Uses the
   * Azure DevOps extension credential chain (`AZURE_DEVOPS_EXT_PAT`,
   * `az devops login`, and `az login` Entra tokens) and stages any JSON body
   * inside a private `0700`/`0600` temp file (`--in-file`).
   */
  readonly invoke: (
    input: AzureDevOpsInvokeInput,
  ) => Effect.Effect<VcsProcess.VcsProcessOutput, AzureDevOpsCliError>;

  /**
   * Executes an authenticated `az devops invoke` binary download using
   * `--out-file` inside a private `0700` temp directory and enforces a strict
   * size cap before reading bytes into memory.
   */
  readonly invokeBinary: (
    input: AzureDevOpsInvokeBinaryInput,
  ) => Effect.Effect<Buffer, AzureDevOpsCliError>;

  readonly listPullRequests: (input: {
    readonly cwd: string;
    readonly headSelector: string;
    readonly source?: SourceControlProvider.SourceControlRefSelector;
    readonly state: "open" | "closed" | "merged" | "all";
    readonly limit?: number;
  }) => Effect.Effect<
    ReadonlyArray<AzureDevOpsPullRequests.NormalizedAzureDevOpsPullRequestRecord>,
    AzureDevOpsCliError
  >;

  readonly listRecentCompletedPullRequests: (input: {
    readonly cwd: string;
    readonly context?: SourceControlProvider.SourceControlProviderContext;
    readonly limit: number;
  }) => Effect.Effect<
    ReadonlyArray<SourceControlProvider.ChangeRequestSample>,
    AzureDevOpsCliError
  >;

  readonly getPullRequest: (input: {
    readonly cwd: string;
    readonly reference: string;
  }) => Effect.Effect<
    AzureDevOpsPullRequests.NormalizedAzureDevOpsPullRequestRecord,
    AzureDevOpsCliError
  >;

  readonly getRepositoryCloneUrls: (input: {
    readonly cwd: string;
    readonly host?: string;
    readonly repository: string;
  }) => Effect.Effect<AzureDevOpsRepositoryCloneUrls, AzureDevOpsCliError>;

  readonly listRepositories: (input: {
    readonly cwd: string;
    readonly host?: string;
    readonly limit?: number;
  }) => Effect.Effect<ReadonlyArray<AzureDevOpsRepositoryCloneUrls>, AzureDevOpsCliError>;

  readonly createRepository: (input: {
    readonly cwd: string;
    readonly repository: string;
    readonly visibility: SourceControlRepositoryVisibility;
  }) => Effect.Effect<AzureDevOpsRepositoryCloneUrls, AzureDevOpsCliError>;

  readonly createPullRequest: (input: {
    readonly cwd: string;
    readonly baseBranch: string;
    readonly headSelector: string;
    readonly source?: SourceControlProvider.SourceControlRefSelector;
    readonly target?: SourceControlProvider.SourceControlRefSelector;
    readonly title: string;
    readonly bodyFile: string;
    readonly draft?: boolean;
  }) => Effect.Effect<void, AzureDevOpsCliError>;

  readonly getDefaultBranch: (input: {
    readonly cwd: string;
  }) => Effect.Effect<string | null, AzureDevOpsCliError>;

  readonly checkoutPullRequest: (input: {
    readonly cwd: string;
    readonly reference: string;
    readonly remoteName?: string;
  }) => Effect.Effect<void, AzureDevOpsCliError>;
}

export class AzureDevOpsCli extends Context.Service<AzureDevOpsCli, AzureDevOpsCliShape>()(
  "threadlines/source-control/AzureDevOpsCli",
) {}

function errorText(error: VcsError | unknown): string {
  if (typeof error === "object" && error !== null) {
    const tag = "_tag" in error && typeof error._tag === "string" ? error._tag : "";
    const detail = "detail" in error && typeof error.detail === "string" ? error.detail : "";
    const message = "message" in error && typeof error.message === "string" ? error.message : "";
    return [tag, detail, message].filter(Boolean).join("\n");
  }

  return String(error);
}

function isVcsProcessSpawnError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "VcsProcessSpawnError"
  );
}

function normalizeAzureDevOpsCliError(
  operation: "execute",
  error: VcsError | unknown,
): AzureDevOpsCliError {
  const text = errorText(error);
  const lower = text.toLowerCase();

  if (
    isVcsProcessSpawnError(error) ||
    lower.includes("command not found: az") ||
    lower.includes("enoent")
  ) {
    return new AzureDevOpsCliError({
      operation,
      detail:
        "Azure CLI (`az`) with the Azure DevOps extension is required but not available on PATH.",
      cause: error,
    });
  }

  if (
    lower.includes("extension azure-devops") ||
    (lower.includes("azure-devops") && lower.includes("extension"))
  ) {
    return new AzureDevOpsCliError({
      operation,
      detail:
        "Azure CLI (`az`) requires the `azure-devops` extension. Run `az extension add --name azure-devops` and retry.",
      cause: error,
    });
  }

  if (
    lower.includes("az devops login") ||
    lower.includes("az login") ||
    lower.includes("not logged in") ||
    lower.includes("authentication failed") ||
    lower.includes("unauthorized") ||
    lower.includes("not authorized") ||
    lower.includes("tf400813")
  ) {
    return new AzureDevOpsCliError({
      operation,
      detail:
        "Azure DevOps CLI is not authenticated. Run `az login` or `az devops login` and retry.",
      cause: error,
    });
  }

  if (
    lower.includes("pull request") &&
    (lower.includes("not found") || lower.includes("does not exist"))
  ) {
    return new AzureDevOpsCliError({
      operation,
      detail: "Pull request not found. Check the PR number or URL and try again.",
      cause: error,
    });
  }

  return new AzureDevOpsCliError({
    operation,
    detail: text,
    cause: error,
  });
}

function normalizeChangeRequestId(reference: string): string {
  const trimmed = reference.trim().replace(/^#/, "");
  const urlMatch = /(?:pullrequest|pull-request|pull|_pulls?)\/(\d+)(?:\D.*)?$/i.exec(trimmed);
  return urlMatch?.[1] ?? trimmed;
}

function toAzureStatus(state: "open" | "closed" | "merged" | "all"): string {
  switch (state) {
    case "open":
      return "active";
    case "closed":
      return "abandoned";
    case "merged":
      return "completed";
    case "all":
      return "all";
  }
}

const RawAzureDevOpsRepositorySchema = Schema.Struct({
  name: TrimmedNonEmptyString,
  webUrl: TrimmedNonEmptyString,
  remoteUrl: TrimmedNonEmptyString,
  sshUrl: TrimmedNonEmptyString,
  isDisabled: Schema.optional(Schema.Boolean),
  project: Schema.optional(
    Schema.Struct({
      name: TrimmedNonEmptyString,
    }),
  ),
  defaultBranch: Schema.optional(Schema.NullOr(Schema.String)),
});

const RawAzureDevOpsProfileSchema = Schema.Struct({
  id: TrimmedNonEmptyString,
});

const RawAzureDevOpsAccountsResponseSchema = Schema.Struct({
  value: Schema.Array(
    Schema.Struct({
      accountName: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
});

const RawAzureDevOpsRepositoriesResponseSchema = Schema.Struct({
  value: Schema.Array(RawAzureDevOpsRepositorySchema),
});

const RawAzureDevOpsCompletedPullRequestSampleListSchema = Schema.Array(
  Schema.Struct({
    title: Schema.String,
    description: Schema.optional(Schema.NullOr(Schema.String)),
    createdBy: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          isContainer: Schema.optional(Schema.Boolean),
        }),
      ),
    ),
  }),
);

function normalizeDefaultBranch(value: string | null | undefined): string | null {
  const trimmed = value?.trim().replace(/^refs\/heads\//, "") ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeRepositoryCloneUrls(
  raw: Schema.Schema.Type<typeof RawAzureDevOpsRepositorySchema>,
  organization?: string | null,
): AzureDevOpsRepositoryCloneUrls {
  const projectName = raw.project?.name.trim();
  const nameWithOwner =
    organization && projectName
      ? `${organization}/${projectName}/${raw.name}`
      : projectName
        ? `${projectName}/${raw.name}`
        : raw.name;
  return {
    nameWithOwner,
    url: raw.remoteUrl,
    sshUrl: raw.sshUrl,
  };
}

function normalizeCreatedRepositoryCloneUrls(
  raw: Schema.Schema.Type<typeof RawAzureDevOpsRepositorySchema>,
): AzureDevOpsRepositoryCloneUrls {
  const defaultBranch = normalizeDefaultBranch(raw.defaultBranch);
  return {
    ...normalizeRepositoryCloneUrls(raw),
    ...(defaultBranch ? { defaultBranch } : {}),
  };
}

function parseRepositorySpecifier(repository: string): {
  readonly organization: string | null;
  readonly project: string | null;
  readonly name: string;
} {
  const parts = repository
    .split("/")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part.toLowerCase() !== "_git");
  if (parts.length >= 3) {
    return {
      organization: parts[0] ?? null,
      project: parts[1] ?? null,
      name: parts.slice(2).join("/"),
    };
  }
  return {
    organization: null,
    project: parts.length > 1 ? (parts.at(-2) ?? null) : null,
    name: parts.at(-1) ?? repository.trim(),
  };
}

function safeDecodeRemoteSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function parseAzureDevOpsRemoteTarget(remoteUrl: string): {
  readonly organizationUrl: string;
  readonly project: string;
  readonly repository: string;
} | null {
  const endpoint = parseGitRemoteEndpoint(remoteUrl);
  if (endpoint === null) {
    return null;
  }
  const host = endpoint.host.trim().toLowerCase();
  const segments = endpoint.path
    .replace(/^\/+|\/+$/gu, "")
    .replace(/\.git$/iu, "")
    .split("/")
    .map((part) => safeDecodeRemoteSegment(part).trim())
    .filter((part) => part.length > 0);

  if (host === "ssh.dev.azure.com" || host === "vs-ssh.visualstudio.com") {
    const startIndex = segments[0]?.toLowerCase() === "v3" ? 1 : 0;
    const org = segments[startIndex];
    const project = segments[startIndex + 1];
    const repo = segments[startIndex + 2];
    if (!org || !project || !repo) return null;
    return {
      organizationUrl: `https://dev.azure.com/${encodeURIComponent(org)}`,
      project,
      repository: repo,
    };
  }

  if (host === "dev.azure.com") {
    const gitIndex = segments.findIndex((segment) => segment.toLowerCase() === "_git");
    if (gitIndex === 2 && segments[0] && segments[1] && segments[3]) {
      return {
        organizationUrl: `https://dev.azure.com/${encodeURIComponent(segments[0])}`,
        project: segments[1],
        repository: segments[3],
      };
    }
    if (gitIndex === 1 && segments[0] && segments[2]) {
      return {
        organizationUrl: `https://dev.azure.com/${encodeURIComponent(segments[0])}`,
        project: segments[2],
        repository: segments[2],
      };
    }
    return null;
  }

  if (VISUALSTUDIO_ORG_HOST_PATTERN.test(host)) {
    const org = host.slice(0, -".visualstudio.com".length);
    const gitIndex = segments.findIndex((segment) => segment.toLowerCase() === "_git");
    if (gitIndex === 1 && segments[0] && segments[2]) {
      return {
        organizationUrl: `https://dev.azure.com/${encodeURIComponent(org)}`,
        project: segments[0],
        repository: segments[2],
      };
    }
    if (gitIndex === 0 && segments[1]) {
      return {
        organizationUrl: `https://dev.azure.com/${encodeURIComponent(org)}`,
        project: segments[1],
        repository: segments[1],
      };
    }
  }

  return null;
}

function decodeAzureDevOpsJson<S extends Schema.Top>(
  raw: string,
  schema: S,
  operation:
    | "getRepositoryCloneUrls"
    | "listRepositories"
    | "listRecentCompletedPullRequests"
    | "getDefaultBranch"
    | "createRepository",
  invalidDetail: string,
): Effect.Effect<S["Type"], AzureDevOpsCliError, S["DecodingServices"]> {
  return Schema.decodeEffect(Schema.fromJsonString(schema))(raw).pipe(
    Effect.mapError(
      (error) =>
        new AzureDevOpsCliError({
          operation,
          detail: `${invalidDetail}: ${SchemaIssue.makeFormatterDefault()(error.issue)}`,
          cause: error,
        }),
    ),
  );
}

const AZURE_DEVOPS_PARAM_KEY_PATTERN = /^[A-Za-z$][A-Za-z0-9_$.-]*$/;
const AZURE_DEVOPS_IDENTIFIER_PATTERN = /^[A-Za-z0-9_.-]+$/;
// `az devops invoke` strips `-preview` and runs `float(api_version)`, so
// sub-revisions like `7.1-preview.1` raise `ValueError: could not convert string to float`.
const AZURE_DEVOPS_INVOKE_API_VERSION_PATTERN = /^\d+\.\d+(?:-preview)?$/;

function validateTrustedAzureDevOpsUrl(
  operation: string,
  rawUrl: string,
  subject: string,
): Effect.Effect<URL, AzureDevOpsCliError> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return Effect.fail(
      new AzureDevOpsCliError({
        operation,
        detail: `Invalid Azure DevOps ${subject} URL.`,
      }),
    );
  }
  if (parsedUrl.username.length > 0 || parsedUrl.password.length > 0) {
    return Effect.fail(
      new AzureDevOpsCliError({
        operation,
        detail: `Refused Azure DevOps ${subject} URL containing embedded credentials.`,
      }),
    );
  }
  if (parsedUrl.protocol !== "https:" || !isTrustedAzureDevOpsRestHost(parsedUrl.hostname)) {
    return Effect.fail(
      new AzureDevOpsCliError({
        operation,
        detail: `Refused to send Azure DevOps credentials to untrusted host "${parsedUrl.hostname}".`,
      }),
    );
  }
  return Effect.succeed(parsedUrl);
}

function encodeInvokeParamPairs(
  operation: string,
  kind: "route" | "query",
  params: Readonly<Record<string, string>> | undefined,
): Effect.Effect<ReadonlyArray<string>, AzureDevOpsCliError> {
  if (!params) {
    return Effect.succeed([]);
  }
  const encoded: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (!AZURE_DEVOPS_PARAM_KEY_PATTERN.test(key)) {
      return Effect.fail(
        new AzureDevOpsCliError({
          operation,
          detail: `Invalid Azure DevOps ${kind} parameter name "${key}".`,
        }),
      );
    }
    if (/[\0\r\n]/u.test(value)) {
      return Effect.fail(
        new AzureDevOpsCliError({
          operation,
          detail: `Invalid control characters in Azure DevOps ${kind} parameter "${key}".`,
        }),
      );
    }
    encoded.push(`${key}=${value}`);
  }
  return Effect.succeed(encoded);
}

export const make = Effect.fn("makeAzureDevOpsCli")(function* () {
  const process = yield* VcsProcess.VcsProcess;
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const httpClient = yield* Effect.serviceOption(HttpClient.HttpClient);
  const secretStore = yield* Effect.serviceOption(ServerSecretStore);

  const cleanupTempDir = (dirToRemove: string) => {
    if (Option.isSome(fileSystem)) {
      return fileSystem.value
        .remove(dirToRemove, { recursive: true, force: true })
        .pipe(Effect.ignore);
    }
    return Effect.tryPromise(() => NodeFs.rm(dirToRemove, { recursive: true, force: true })).pipe(
      Effect.ignore,
    );
  };

  /** Writes each text to a file only this user can read, there for as long as `use` runs. */
  const withTextFiles = <A>(
    texts: Readonly<Record<string, string>>,
    use: (args: ReadonlyArray<string>) => Effect.Effect<A, AzureDevOpsCliError>,
  ) =>
    Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => NodeFs.mkdtemp(NodePath.join(NodeOS.tmpdir(), "threadlines-ado-")),
        catch: (cause) =>
          new AzureDevOpsCliError({
            operation: "execute",
            detail: "Could not create a temporary folder for Azure DevOps text.",
            cause,
          }),
      }),
      (folder) =>
        Effect.forEach(Object.entries(texts), ([flag, text], index) => {
          const textFile = NodePath.join(folder, `${index}.txt`);
          return Effect.tryPromise({
            try: () => NodeFs.writeFile(textFile, text, { encoding: "utf8", mode: 0o600 }),
            catch: (cause) =>
              new AzureDevOpsCliError({
                operation: "execute",
                detail: "Could not write Azure DevOps text to a temporary file.",
                cause,
              }),
          }).pipe(Effect.as(`${flag}=@${textFile}`));
        }).pipe(Effect.flatMap(use)),
      cleanupTempDir,
    );

  const execute: AzureDevOpsCliShape["execute"] = ({ textArgs, ...input }) => {
    if (textArgs !== undefined && Object.keys(textArgs).length > 0) {
      return withTextFiles(textArgs, (args) =>
        execute({ ...input, args: [...input.args, ...args] }),
      );
    }
    const jjEnv = jjBackingGitEnvSync(input.cwd);
    const hasJjEnv = Object.keys(jjEnv).length > 0;
    return process
      .run({
        operation: "AzureDevOpsCli.execute",
        command: "az",
        args: input.args,
        cwd: input.cwd,
        ...(hasJjEnv ? { env: jjEnv } : {}),
        timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
        ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
      })
      .pipe(Effect.mapError((error) => normalizeAzureDevOpsCliError("execute", error)));
  };

  const executeJson = (input: Parameters<AzureDevOpsCliShape["execute"]>[0]) =>
    execute({
      ...input,
      args: [...input.args, "--only-show-errors", "--output", "json"],
    });

  const rest: AzureDevOpsCliShape["rest"] = (input) =>
    Effect.gen(function* () {
      yield* validateTrustedAzureDevOpsUrl(input.operation, input.url, "REST endpoint");

      let tempDir: string | null = null;
      const runEffect = Effect.gen(function* () {
        const args = [
          "rest",
          "--method",
          input.method,
          "--url",
          input.url,
          "--resource",
          AZURE_DEVOPS_RESOURCE_ID,
          "--only-show-errors",
          "--output",
          "json",
        ];
        if (input.contentType) {
          args.push("--headers", `Content-Type=${input.contentType}`);
        }
        if (input.body !== undefined) {
          // Stage inside a private 0700 temp directory with a 0600 file so
          // private PR comment payloads are never readable by other local users.
          tempDir = yield* Effect.tryPromise({
            try: () => NodeFs.mkdtemp(NodePath.join(NodeOS.tmpdir(), "threadlines-ado-")),
            catch: (cause) =>
              new AzureDevOpsCliError({
                operation: input.operation,
                detail: "Could not create temporary directory for Azure DevOps REST request body.",
                cause,
              }),
          });
          const tempBodyFile = NodePath.join(tempDir, `${NodeCrypto.randomUUID()}.json`);
          const payload = JSON.stringify(input.body);
          yield* Effect.tryPromise({
            try: () => NodeFs.writeFile(tempBodyFile, payload, { encoding: "utf8", mode: 0o600 }),
            catch: (cause) =>
              new AzureDevOpsCliError({
                operation: input.operation,
                detail: "Could not stage Azure DevOps REST request body.",
                cause,
              }),
          });
          args.push("--body", `@${tempBodyFile}`);
        }
        return yield* execute({
          cwd: input.cwd,
          args,
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          ...(input.maxOutputBytes !== undefined ? { maxOutputBytes: input.maxOutputBytes } : {}),
        });
      });

      return yield* runEffect.pipe(
        Effect.ensuring(
          Effect.suspend(() => (tempDir === null ? Effect.void : cleanupTempDir(tempDir))),
        ),
      );
    });

  const buildInvokeArgs = (input: {
    readonly operation: string;
    readonly organization: string;
    readonly area: string;
    readonly resource: string;
    readonly method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
    readonly apiVersion?: string;
    readonly routeParameters?: Readonly<Record<string, string>>;
    readonly queryParameters?: Readonly<Record<string, string>>;
    readonly mediaType?: string;
    readonly acceptMediaType?: string;
    readonly hasBody: boolean;
    readonly inFile: string | null;
    readonly outFile: string | null;
  }) =>
    Effect.gen(function* () {
      yield* validateTrustedAzureDevOpsUrl(input.operation, input.organization, "organization");
      if (
        !AZURE_DEVOPS_IDENTIFIER_PATTERN.test(input.area) ||
        !AZURE_DEVOPS_IDENTIFIER_PATTERN.test(input.resource)
      ) {
        return yield* new AzureDevOpsCliError({
          operation: input.operation,
          detail: `Invalid Azure DevOps API area/resource "${input.area}/${input.resource}".`,
        });
      }
      const apiVersion = input.apiVersion ?? AZURE_DEVOPS_REST_API_VERSION;
      if (!AZURE_DEVOPS_INVOKE_API_VERSION_PATTERN.test(apiVersion)) {
        return yield* new AzureDevOpsCliError({
          operation: input.operation,
          detail: `Invalid Azure DevOps invoke API version "${apiVersion}". Use "<major>.<minor>" or "<major>.<minor>-preview".`,
        });
      }
      const routePairs = yield* encodeInvokeParamPairs(
        input.operation,
        "route",
        input.routeParameters,
      );
      const queryPairs = yield* encodeInvokeParamPairs(
        input.operation,
        "query",
        input.queryParameters,
      );

      const args = [
        "devops",
        "invoke",
        "--detect",
        "false",
        "--org",
        input.organization,
        "--area",
        input.area,
        "--resource",
        input.resource,
        "--http-method",
        input.method,
        "--api-version",
        apiVersion,
      ];
      if (routePairs.length > 0) {
        args.push("--route-parameters", ...routePairs);
      }
      if (queryPairs.length > 0) {
        args.push("--query-parameters", ...queryPairs);
      }
      if (input.inFile !== null) {
        args.push("--in-file", input.inFile);
        args.push("--media-type", input.mediaType ?? "application/json");
      } else if (input.hasBody && input.mediaType) {
        args.push("--media-type", input.mediaType);
      }
      if (input.acceptMediaType) {
        args.push("--accept-media-type", input.acceptMediaType);
      }
      if (input.outFile !== null) {
        args.push("--out-file", input.outFile);
      }
      args.push("--only-show-errors");
      if (input.outFile === null) {
        args.push("--output", "json");
      }
      return args;
    });

  const invoke: AzureDevOpsCliShape["invoke"] = (input) =>
    Effect.gen(function* () {
      let tempDir: string | null = null;
      const runEffect = Effect.gen(function* () {
        let inFile: string | null = null;
        if (input.body !== undefined) {
          tempDir = yield* Effect.tryPromise({
            try: () => NodeFs.mkdtemp(NodePath.join(NodeOS.tmpdir(), "threadlines-ado-")),
            catch: (cause) =>
              new AzureDevOpsCliError({
                operation: input.operation,
                detail: "Could not create temporary directory for Azure DevOps request body.",
                cause,
              }),
          });
          inFile = NodePath.join(tempDir, `${NodeCrypto.randomUUID()}.json`);
          const payload = JSON.stringify(input.body);
          yield* Effect.tryPromise({
            try: () => NodeFs.writeFile(inFile!, payload, { encoding: "utf8", mode: 0o600 }),
            catch: (cause) =>
              new AzureDevOpsCliError({
                operation: input.operation,
                detail: "Could not stage Azure DevOps request body.",
                cause,
              }),
          });
        }
        const args = yield* buildInvokeArgs({
          operation: input.operation,
          organization: input.organization,
          area: input.area,
          resource: input.resource,
          method: input.method,
          ...(input.apiVersion === undefined ? {} : { apiVersion: input.apiVersion }),
          ...(input.routeParameters === undefined
            ? {}
            : { routeParameters: input.routeParameters }),
          ...(input.queryParameters === undefined
            ? {}
            : { queryParameters: input.queryParameters }),
          ...(input.mediaType === undefined ? {} : { mediaType: input.mediaType }),
          ...(input.acceptMediaType === undefined
            ? {}
            : { acceptMediaType: input.acceptMediaType }),
          hasBody: input.body !== undefined,
          inFile,
          outFile: null,
        });
        return yield* execute({
          cwd: input.cwd,
          args,
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          ...(input.maxOutputBytes !== undefined ? { maxOutputBytes: input.maxOutputBytes } : {}),
        });
      });

      return yield* runEffect.pipe(
        Effect.ensuring(
          Effect.suspend(() => (tempDir === null ? Effect.void : cleanupTempDir(tempDir))),
        ),
      );
    });

  const invokeBinary: AzureDevOpsCliShape["invokeBinary"] = (input) =>
    Effect.gen(function* () {
      let tempDir: string | null = null;
      const runEffect = Effect.gen(function* () {
        yield* validateTrustedAzureDevOpsUrl(input.operation, input.organization, "organization");
        tempDir = yield* Effect.tryPromise({
          try: () => NodeFs.mkdtemp(NodePath.join(NodeOS.tmpdir(), "threadlines-ado-")),
          catch: (cause) =>
            new AzureDevOpsCliError({
              operation: input.operation,
              detail: "Could not create temporary directory for Azure DevOps binary download.",
              cause,
            }),
        });
        let inFile: string | null = null;
        if (input.body !== undefined) {
          inFile = NodePath.join(tempDir, `${NodeCrypto.randomUUID()}.json`);
          const payload = JSON.stringify(input.body);
          yield* Effect.tryPromise({
            try: () => NodeFs.writeFile(inFile!, payload, { encoding: "utf8", mode: 0o600 }),
            catch: (cause) =>
              new AzureDevOpsCliError({
                operation: input.operation,
                detail: "Could not stage Azure DevOps request body.",
                cause,
              }),
          });
        }
        const outFile = NodePath.join(tempDir, `${NodeCrypto.randomUUID()}.bin`);
        const args = yield* buildInvokeArgs({
          operation: input.operation,
          organization: input.organization,
          area: input.area,
          resource: input.resource,
          method: input.method,
          ...(input.apiVersion === undefined ? {} : { apiVersion: input.apiVersion }),
          ...(input.routeParameters === undefined
            ? {}
            : { routeParameters: input.routeParameters }),
          ...(input.queryParameters === undefined
            ? {}
            : { queryParameters: input.queryParameters }),
          ...(input.mediaType === undefined ? {} : { mediaType: input.mediaType }),
          ...(input.acceptMediaType === undefined
            ? {}
            : { acceptMediaType: input.acceptMediaType }),
          hasBody: input.body !== undefined,
          inFile,
          outFile,
        });
        yield* execute({
          cwd: input.cwd,
          args,
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        });
        const stat = yield* Effect.tryPromise({
          try: () => NodeFs.stat(outFile),
          catch: (cause) =>
            new AzureDevOpsCliError({
              operation: input.operation,
              detail: "Azure DevOps did not produce the expected binary output file.",
              cause,
            }),
        });
        if (stat.size > input.maxBytes) {
          return yield* new AzureDevOpsCliError({
            operation: input.operation,
            detail: `Azure DevOps ${AZURE_DEVOPS_BINARY_LIMIT_EXCEEDED_MARKER} ${input.maxBytes}-byte limit (${stat.size} bytes).`,
          });
        }
        return yield* Effect.tryPromise({
          try: () => NodeFs.readFile(outFile),
          catch: (cause) =>
            new AzureDevOpsCliError({
              operation: input.operation,
              detail: "Could not read Azure DevOps binary download output.",
              cause,
            }),
        });
      });

      return yield* runEffect.pipe(
        Effect.ensuring(
          Effect.suspend(() => (tempDir === null ? Effect.void : cleanupTempDir(tempDir))),
        ),
      );
    });

  const getCheckoutOrganization: AzureDevOpsCliShape["getCheckoutOrganization"] = (input) =>
    Effect.gen(function* () {
      const explicitHost = input.host?.trim().toLowerCase();
      if (
        explicitHost &&
        explicitHost !== "vs-ssh.visualstudio.com" &&
        VISUALSTUDIO_ORG_HOST_PATTERN.test(explicitHost)
      ) {
        return `https://${explicitHost}`;
      }

      const jjEnv = jjBackingGitEnvSync(input.cwd);
      const hasJjEnv = Object.keys(jjEnv).length > 0;
      const originResult = yield* Effect.result(
        process.run({
          operation: "AzureDevOpsCli.getCheckoutOrganization",
          command: "git",
          args: ["remote", "get-url", "origin"],
          cwd: input.cwd,
          ...(hasJjEnv ? { env: jjEnv } : {}),
          timeoutMs: 5_000,
        }),
      );
      if (Result.isSuccess(originResult)) {
        const parsed = parseAzureDevOpsRemoteTarget(originResult.success.stdout.trim());
        if (parsed !== null) {
          yield* validateTrustedAzureDevOpsUrl(
            "getCheckoutOrganization",
            parsed.organizationUrl,
            "organization",
          );
          return parsed.organizationUrl;
        }
      }

      const remotesResult = yield* Effect.result(
        process.run({
          operation: "AzureDevOpsCli.getCheckoutOrganization",
          command: "git",
          args: ["remote", "-v"],
          cwd: input.cwd,
          ...(hasJjEnv ? { env: jjEnv } : {}),
          timeoutMs: 5_000,
        }),
      );
      if (Result.isSuccess(remotesResult)) {
        for (const line of remotesResult.success.stdout.split(/\r?\n/u)) {
          const match = /^\S+\s+(\S+)/u.exec(line.trim());
          if (!match?.[1]) continue;
          const parsed = parseAzureDevOpsRemoteTarget(match[1]);
          if (parsed !== null) {
            yield* validateTrustedAzureDevOpsUrl(
              "getCheckoutOrganization",
              parsed.organizationUrl,
              "organization",
            );
            return parsed.organizationUrl;
          }
        }
      }
      return null;
    });

  return AzureDevOpsCli.of({
    execute,
    rest,
    getCheckoutOrganization,
    invoke,
    invokeBinary,
    listPullRequests: (input) =>
      executeJson({
        cwd: input.cwd,
        args: [
          "repos",
          "pr",
          "list",
          "--detect",
          "true",
          "--source-branch",
          SourceControlProvider.sourceBranch(input),
          "--status",
          toAzureStatus(input.state),
          "--top",
          String(input.limit ?? 20),
        ],
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          raw.length === 0
            ? Effect.succeed([])
            : Effect.sync(() =>
                AzureDevOpsPullRequests.decodeAzureDevOpsPullRequestListJson(raw),
              ).pipe(
                Effect.flatMap((decoded) => {
                  if (!Result.isSuccess(decoded)) {
                    return Effect.fail(
                      new AzureDevOpsCliError({
                        operation: "listPullRequests",
                        detail: `Azure DevOps CLI returned invalid PR list JSON: ${AzureDevOpsPullRequests.formatAzureDevOpsJsonDecodeError(decoded.failure)}`,
                        cause: decoded.failure,
                      }),
                    );
                  }

                  return Effect.succeed(decoded.success);
                }),
              ),
        ),
      ),
    listRecentCompletedPullRequests: (input) =>
      Effect.gen(function* () {
        if (input.limit <= 0) {
          return [];
        }
        const fetchLimit = Math.min(Math.max(input.limit * 4, input.limit), 40);
        const remoteTarget =
          input.context?.provider.kind === "azure-devops"
            ? parseAzureDevOpsRemoteTarget(input.context.remoteUrl)
            : null;
        const targetArgs =
          remoteTarget !== null
            ? [
                "--organization",
                remoteTarget.organizationUrl,
                "--project",
                remoteTarget.project,
                "--repository",
                remoteTarget.repository,
              ]
            : ["--detect", "true"];
        const result = yield* executeJson({
          cwd: input.cwd,
          args: [
            "repos",
            "pr",
            "list",
            ...targetArgs,
            "--status",
            "completed",
            "--top",
            String(fetchLimit),
          ],
        });
        const raw = result.stdout.trim();
        if (raw.length === 0) {
          return [];
        }
        const rows = yield* decodeAzureDevOpsJson(
          raw,
          RawAzureDevOpsCompletedPullRequestSampleListSchema,
          "listRecentCompletedPullRequests",
          "Azure DevOps CLI returned invalid completed PR list JSON.",
        );
        const samples: SourceControlProvider.ChangeRequestSample[] = [];
        for (const row of rows) {
          if (row.createdBy?.isContainer === true) {
            continue;
          }
          const title = row.title.trim();
          if (title.length === 0) {
            continue;
          }
          samples.push({
            title,
            body: row.description?.trim() ?? "",
          });
          if (samples.length >= input.limit) {
            break;
          }
        }
        return samples;
      }),
    getPullRequest: (input) =>
      executeJson({
        cwd: input.cwd,
        args: [
          "repos",
          "pr",
          "show",
          "--detect",
          "true",
          "--id",
          normalizeChangeRequestId(input.reference),
        ],
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          Effect.sync(() => AzureDevOpsPullRequests.decodeAzureDevOpsPullRequestJson(raw)).pipe(
            Effect.flatMap((decoded) => {
              if (!Result.isSuccess(decoded)) {
                return Effect.fail(
                  new AzureDevOpsCliError({
                    operation: "getPullRequest",
                    detail: `Azure DevOps CLI returned invalid pull request JSON: ${AzureDevOpsPullRequests.formatAzureDevOpsJsonDecodeError(decoded.failure)}`,
                    cause: decoded.failure,
                  }),
                );
              }

              return Effect.succeed(decoded.success);
            }),
          ),
        ),
      ),
    getRepositoryCloneUrls: (input) => {
      const parsed = parseRepositorySpecifier(input.repository);
      if (
        parsed.name.startsWith("-") ||
        (parsed.project !== null && parsed.project.startsWith("-")) ||
        (parsed.organization !== null && parsed.organization.startsWith("-"))
      ) {
        return Effect.fail(
          new AzureDevOpsCliError({
            operation: "getRepositoryCloneUrls",
            detail: "Repository specifier cannot start with `-`.",
          }),
        );
      }
      const args =
        parsed.organization !== null && parsed.project !== null
          ? [
              "repos",
              "show",
              "--organization",
              `https://dev.azure.com/${encodeURIComponent(parsed.organization)}`,
              "--project",
              parsed.project,
              "--repository",
              parsed.name,
            ]
          : ["repos", "show", "--detect", "true", "--repository", input.repository];
      return executeJson({
        cwd: input.cwd,
        args,
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          decodeAzureDevOpsJson(
            raw,
            RawAzureDevOpsRepositorySchema,
            "getRepositoryCloneUrls",
            "Azure DevOps CLI returned invalid repository JSON.",
          ),
        ),
        Effect.map((raw) => normalizeRepositoryCloneUrls(raw, parsed.organization)),
      );
    },
    listRepositories: (input) =>
      Effect.gen(function* () {
        const limit = Math.max(
          1,
          Math.min(MAX_LIST_REPOSITORIES_LIMIT, input.limit ?? DEFAULT_LIST_REPOSITORIES_LIMIT),
        );
        const requestedHost = input.host?.trim().toLowerCase();
        if (requestedHost && !isTrustedAzureDevOpsRestHost(requestedHost)) {
          return yield* new AzureDevOpsCliError({
            operation: "listRepositories",
            detail: `Azure DevOps repository listing does not support host "${requestedHost}".`,
          });
        }

        const readPatOrganizations = Effect.gen(function* () {
          const tracked =
            yield* AzureDevOpsAuth.readTrackedAzureDevOpsPatOrganizations(secretStore);
          const defaultOrg = yield* execute({
            cwd: input.cwd,
            args: ["devops", "configure", "-l", "--only-show-errors"],
            timeoutMs: 5_000,
          }).pipe(
            Effect.map((out) => AzureDevOpsAuth.parseAzureDevOpsDefaultOrganization(out.stdout)),
            Effect.catch(() => Effect.succeed(null)),
          );
          const orgs: string[] = [];
          const seen = new Set<string>();
          for (const candidate of [
            ...(defaultOrg !== null ? [defaultOrg] : []),
            ...tracked.map((entry) => entry.organization),
          ]) {
            const key = candidate.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            orgs.push(candidate);
          }
          return orgs;
        });

        const listOrgReposViaPatInvoke = (org: string) =>
          Effect.gen(function* () {
            const orgUrl = buildAzureDevOpsOrganizationUrl(org);
            if (orgUrl === null) {
              return yield* new AzureDevOpsCliError({
                operation: "listRepositories",
                detail: `Invalid Azure DevOps organization "${org}".`,
              });
            }
            const output = yield* executeJson({
              cwd: input.cwd,
              args: [
                "devops",
                "invoke",
                "--area",
                "git",
                "--resource",
                "repositories",
                "--organization",
                orgUrl,
                "--api-version",
                AZURE_DEVOPS_REST_API_VERSION,
              ],
              maxOutputBytes: AZURE_ORG_REPOSITORIES_MAX_OUTPUT_BYTES,
            });
            if (output.stdoutTruncated) {
              return yield* new AzureDevOpsCliError({
                operation: "listRepositories",
                detail: `Azure DevOps repository listing for organization "${org}" exceeded the output size limit.`,
              });
            }
            const response = yield* decodeAzureDevOpsJson(
              output.stdout.trim(),
              RawAzureDevOpsRepositoriesResponseSchema,
              "listRepositories",
              "Azure DevOps CLI returned invalid repositories JSON.",
            );
            return response.value
              .filter((repo) => repo.isDisabled !== true)
              .map((repo) => normalizeRepositoryCloneUrls(repo, org));
          });

        const collectReposFromOrgs = (
          orgs: ReadonlyArray<string>,
          fetchOrg: (
            org: string,
          ) => Effect.Effect<ReadonlyArray<AzureDevOpsRepositoryCloneUrls>, AzureDevOpsCliError>,
        ) =>
          Effect.gen(function* () {
            const orgResults = yield* Effect.forEach(orgs, (org) => Effect.result(fetchOrg(org)), {
              concurrency: 4,
            });
            let firstError: AzureDevOpsCliError | null = null;
            let succeededOrgCount = 0;
            const orgRepoLists: Array<ReadonlyArray<AzureDevOpsRepositoryCloneUrls>> = [];
            for (const result of orgResults) {
              if (Result.isSuccess(result)) {
                succeededOrgCount += 1;
                orgRepoLists.push(result.success);
              } else if (firstError === null) {
                firstError = result.failure;
              }
            }
            if (succeededOrgCount === 0 && firstError !== null) {
              return yield* Effect.fail(firstError);
            }
            return orgRepoLists.flat();
          });

        const deduplicateAndCap = (items: ReadonlyArray<AzureDevOpsRepositoryCloneUrls>) => {
          const seen = new Set<string>();
          const repositories: AzureDevOpsRepositoryCloneUrls[] = [];
          for (const repo of items) {
            const key = repo.nameWithOwner.toLowerCase();
            if (seen.has(key)) {
              continue;
            }
            seen.add(key);
            repositories.push(repo);
            if (repositories.length >= limit) {
              break;
            }
          }
          return repositories;
        };

        const listOrgReposViaEnvPat = (org: string, envPat: string) =>
          Effect.gen(function* () {
            if (Option.isNone(httpClient)) {
              return yield* new AzureDevOpsCliError({
                operation: "listRepositories",
                detail:
                  "HTTP client is unavailable to list Azure DevOps repositories with AZURE_DEVOPS_EXT_PAT.",
              });
            }
            const orgUrl = buildAzureDevOpsOrganizationUrl(org);
            if (orgUrl === null) {
              return yield* new AzureDevOpsCliError({
                operation: "listRepositories",
                detail: `Invalid Azure DevOps organization "${org}".`,
              });
            }
            const basic = Buffer.from(`:${envPat}`, "utf8").toString("base64");
            const url = `${orgUrl}/_apis/git/repositories?api-version=${AZURE_DEVOPS_REST_API_VERSION}`;
            const response = yield* httpClient.value
              .execute(
                HttpClientRequest.get(url).pipe(
                  HttpClientRequest.acceptJson,
                  HttpClientRequest.setHeader("Authorization", `Basic ${basic}`),
                ),
              )
              .pipe(
                Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
                Effect.timeout(DEFAULT_TIMEOUT_MS),
                Effect.mapError(
                  (cause) =>
                    new AzureDevOpsCliError({
                      operation: "listRepositories",
                      detail: `Could not reach Azure DevOps to list repositories for organization "${org}".`,
                      cause,
                    }),
                ),
              );
            if (response.status === 200) {
              const body = yield* response.text.pipe(
                Effect.mapError(
                  (cause) =>
                    new AzureDevOpsCliError({
                      operation: "listRepositories",
                      detail: `Could not read Azure DevOps repositories response for organization "${org}".`,
                      cause,
                    }),
                ),
              );
              if (Buffer.byteLength(body, "utf8") > AZURE_ORG_REPOSITORIES_MAX_OUTPUT_BYTES) {
                return yield* new AzureDevOpsCliError({
                  operation: "listRepositories",
                  detail: `Azure DevOps repository listing for organization "${org}" exceeded the output size limit.`,
                });
              }
              const parsed = yield* decodeAzureDevOpsJson(
                body.trim(),
                RawAzureDevOpsRepositoriesResponseSchema,
                "listRepositories",
                "Azure DevOps returned invalid repositories JSON.",
              );
              return parsed.value
                .filter((repo) => repo.isDisabled !== true)
                .map((repo) => normalizeRepositoryCloneUrls(repo, org));
            }
            if (
              response.status === 203 ||
              response.status === 401 ||
              response.status === 403 ||
              (response.status >= 300 && response.status < 400)
            ) {
              return yield* new AzureDevOpsCliError({
                operation: "listRepositories",
                detail: `Azure DevOps rejected AZURE_DEVOPS_EXT_PAT for organization "${org}".`,
              });
            }
            if (response.status === 404) {
              return yield* new AzureDevOpsCliError({
                operation: "listRepositories",
                detail: `Azure DevOps organization "${org}" was not found or AZURE_DEVOPS_EXT_PAT cannot access it.`,
              });
            }
            return yield* new AzureDevOpsCliError({
              operation: "listRepositories",
              detail: `Azure DevOps returned HTTP ${response.status} while listing repositories for organization "${org}".`,
            });
          });

        // When AZURE_DEVOPS_EXT_PAT is configured on the server, query the
        // organization directly with Basic PAT auth so an active Entra CLI
        // session cannot satisfy the call with a different identity.
        const envPat = AzureDevOpsAuth.azureDevOpsEnvPat(globalThis.process.env);
        if (envPat !== null) {
          const patOrgs = yield* readPatOrganizations;
          if (patOrgs.length === 0) {
            return yield* new AzureDevOpsCliError({
              operation: "listRepositories",
              detail:
                "AZURE_DEVOPS_EXT_PAT is set without a configured default organization. Run `az devops configure --defaults organization=https://dev.azure.com/<org>` or sign in with Microsoft Entra ID.",
            });
          }
          const repos = yield* collectReposFromOrgs(patOrgs, (org) =>
            listOrgReposViaEnvPat(org, envPat),
          );
          return deduplicateAndCap(repos);
        }

        const profileResult = yield* Effect.result(
          rest({
            operation: "listRepositories.profile",
            cwd: input.cwd,
            method: "get",
            url: `https://app.vssps.visualstudio.com/_apis/profile/profiles/me?api-version=${AZURE_DEVOPS_REST_API_VERSION}`,
          }),
        );
        if (Result.isFailure(profileResult)) {
          // PAT-only fallback when Entra CLI login is not active.
          const patOrgs = yield* readPatOrganizations;
          if (patOrgs.length > 0) {
            const patRepos = yield* collectReposFromOrgs(patOrgs, listOrgReposViaPatInvoke);
            return deduplicateAndCap(patRepos);
          }
          return yield* Effect.fail(profileResult.failure);
        }

        const profile = yield* decodeAzureDevOpsJson(
          profileResult.success.stdout.trim(),
          RawAzureDevOpsProfileSchema,
          "listRepositories",
          "Azure DevOps CLI returned invalid profile JSON.",
        );

        const accountsOutput = yield* rest({
          operation: "listRepositories.accounts",
          cwd: input.cwd,
          method: "get",
          url: `https://app.vssps.visualstudio.com/_apis/accounts?memberId=${encodeURIComponent(profile.id)}&api-version=${AZURE_DEVOPS_REST_API_VERSION}`,
        });
        const accounts = yield* decodeAzureDevOpsJson(
          accountsOutput.stdout.trim(),
          RawAzureDevOpsAccountsResponseSchema,
          "listRepositories",
          "Azure DevOps CLI returned invalid organizations JSON.",
        );

        const orgs: string[] = [];
        const seenOrgs = new Set<string>();
        for (const entry of accounts.value) {
          const name = entry.accountName?.trim();
          if (!name) continue;
          const key = name.toLowerCase();
          if (seenOrgs.has(key)) continue;
          seenOrgs.add(key);
          orgs.push(name);
        }
        const entraRepos =
          orgs.length === 0
            ? ([] as ReadonlyArray<AzureDevOpsRepositoryCloneUrls>)
            : yield* collectReposFromOrgs(orgs, (org) =>
                rest({
                  operation: "listRepositories.repos",
                  cwd: input.cwd,
                  method: "get",
                  url: `https://dev.azure.com/${encodeURIComponent(org)}/_apis/git/repositories?api-version=${AZURE_DEVOPS_REST_API_VERSION}`,
                  maxOutputBytes: AZURE_ORG_REPOSITORIES_MAX_OUTPUT_BYTES,
                }).pipe(
                  Effect.flatMap((output) =>
                    output.stdoutTruncated
                      ? Effect.fail(
                          new AzureDevOpsCliError({
                            operation: "listRepositories",
                            detail: `Azure DevOps repository listing for organization "${org}" exceeded the output size limit.`,
                          }),
                        )
                      : decodeAzureDevOpsJson(
                          output.stdout.trim(),
                          RawAzureDevOpsRepositoriesResponseSchema,
                          "listRepositories",
                          "Azure DevOps CLI returned invalid repositories JSON.",
                        ),
                  ),
                  Effect.map((response) =>
                    response.value
                      .filter((repo) => repo.isDisabled !== true)
                      .map((repo) => normalizeRepositoryCloneUrls(repo, org)),
                  ),
                ),
              );

        const trackedPatOrgs =
          yield* AzureDevOpsAuth.readTrackedAzureDevOpsPatOrganizations(secretStore);
        const entraOrgSet = new Set(orgs.map((org) => org.toLowerCase()));
        const extraPatOrgs = trackedPatOrgs
          .map((entry) => entry.organization)
          .filter((org) => !entraOrgSet.has(org.toLowerCase()));
        if (extraPatOrgs.length === 0) {
          return deduplicateAndCap(entraRepos);
        }
        const extraRepos = yield* collectReposFromOrgs(extraPatOrgs, listOrgReposViaPatInvoke).pipe(
          Effect.catch(() => Effect.succeed([] as ReadonlyArray<AzureDevOpsRepositoryCloneUrls>)),
        );
        return deduplicateAndCap([...entraRepos, ...extraRepos]);
      }),
    createRepository: (input) => {
      const repository = parseRepositorySpecifier(input.repository);
      // Azure Repos access is governed by project/organization permissions.
      // `az repos create` does not expose a per-repository visibility flag, so
      // the generic source-control visibility input is intentionally not
      // translated into CLI args for this provider.
      return executeJson({
        cwd: input.cwd,
        args: [
          "repos",
          "create",
          "--detect",
          "true",
          "--name",
          repository.name,
          ...(repository.project ? ["--project", repository.project] : []),
        ],
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          decodeAzureDevOpsJson(
            raw,
            RawAzureDevOpsRepositorySchema,
            "createRepository",
            "Azure DevOps CLI returned invalid repository JSON.",
          ),
        ),
        Effect.map(normalizeCreatedRepositoryCloneUrls),
      );
    },
    createPullRequest: (input) =>
      execute({
        cwd: input.cwd,
        args: [
          "repos",
          "pr",
          "create",
          "--only-show-errors",
          "--detect",
          "true",
          "--target-branch",
          input.target?.refName ?? input.baseBranch,
          "--source-branch",
          SourceControlProvider.sourceBranch(input),
          // One argument: `az` swaps in the file's text before it looks for flags, and a
          // description can start with a dash.
          `--description=@${input.bodyFile}`,
          ...(input.draft ? ["--draft", "true"] : []),
        ],
        textArgs: { "--title": input.title },
      }).pipe(Effect.asVoid),
    getDefaultBranch: (input) =>
      executeJson({
        cwd: input.cwd,
        args: ["repos", "show", "--detect", "true"],
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          decodeAzureDevOpsJson(
            raw,
            RawAzureDevOpsRepositorySchema,
            "getDefaultBranch",
            "Azure DevOps CLI returned invalid repository JSON.",
          ),
        ),
        Effect.map((repo) => normalizeDefaultBranch(repo.defaultBranch)),
      ),
    checkoutPullRequest: (input) =>
      execute({
        cwd: input.cwd,
        args: [
          "repos",
          "pr",
          "checkout",
          "--only-show-errors",
          "--detect",
          "true",
          "--id",
          normalizeChangeRequestId(input.reference),
          "--remote-name",
          input.remoteName ?? "origin",
        ],
      }).pipe(Effect.asVoid),
  });
});

export const layer = Layer.effect(AzureDevOpsCli, make());
