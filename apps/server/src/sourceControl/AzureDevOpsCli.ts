import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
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

import * as VcsProcess from "../vcs/VcsProcess.ts";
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

export interface AzureDevOpsCliShape {
  readonly execute: (input: {
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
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
    lower.includes("please run az login") ||
    lower.includes("not logged in") ||
    lower.includes("authentication failed") ||
    lower.includes("unauthorized")
  ) {
    return new AzureDevOpsCliError({
      operation,
      detail: "Azure DevOps CLI is not authenticated. Run `az devops login` and retry.",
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

export const make = Effect.fn("makeAzureDevOpsCli")(function* () {
  const process = yield* VcsProcess.VcsProcess;
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);

  const execute: AzureDevOpsCliShape["execute"] = (input) =>
    process
      .run({
        operation: "AzureDevOpsCli.execute",
        command: "az",
        args: input.args,
        cwd: input.cwd,
        timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
        ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
      })
      .pipe(Effect.mapError((error) => normalizeAzureDevOpsCliError("execute", error)));

  const executeJson = (input: Parameters<AzureDevOpsCliShape["execute"]>[0]) =>
    execute({
      ...input,
      args: [...input.args, "--only-show-errors", "--output", "json"],
    });

  const rest: AzureDevOpsCliShape["rest"] = (input) =>
    Effect.gen(function* () {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(input.url);
      } catch {
        return yield* new AzureDevOpsCliError({
          operation: input.operation,
          detail: "Invalid Azure DevOps REST endpoint URL.",
        });
      }
      if (parsedUrl.protocol !== "https:" || !isTrustedAzureDevOpsRestHost(parsedUrl.hostname)) {
        return yield* new AzureDevOpsCliError({
          operation: input.operation,
          detail: `Refused to send Azure DevOps credentials to untrusted host "${parsedUrl.hostname}".`,
        });
      }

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
          Effect.suspend(() => {
            if (tempDir === null) {
              return Effect.void;
            }
            const dirToRemove = tempDir;
            if (Option.isSome(fileSystem)) {
              return fileSystem.value
                .remove(dirToRemove, { recursive: true, force: true })
                .pipe(Effect.ignore);
            }
            return Effect.promise(() =>
              NodeFs.rm(dirToRemove, { recursive: true, force: true }),
            ).pipe(Effect.ignore);
          }),
        ),
      );
    });

  return AzureDevOpsCli.of({
    execute,
    rest,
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

        const profileOutput = yield* rest({
          operation: "listRepositories.profile",
          cwd: input.cwd,
          method: "get",
          url: `https://app.vssps.visualstudio.com/_apis/profile/profiles/me?api-version=${AZURE_DEVOPS_REST_API_VERSION}`,
        });
        const profile = yield* decodeAzureDevOpsJson(
          profileOutput.stdout.trim(),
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
        if (orgs.length === 0) {
          return [];
        }

        const orgResults = yield* Effect.forEach(
          orgs,
          (org) =>
            Effect.result(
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
            ),
          { concurrency: 4 },
        );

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

        const seen = new Set<string>();
        const repositories: AzureDevOpsRepositoryCloneUrls[] = [];
        for (const repo of orgRepoLists.flat()) {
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
          "--title",
          input.title,
          "--description",
          `@${input.bodyFile}`,
          ...(input.draft ? ["--draft", "true"] : []),
        ],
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
