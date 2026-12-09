import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import type * as DateTime from "effect/DateTime";

import {
  TrimmedNonEmptyString,
  type SourceControlRepositoryVisibility,
} from "@threadlines/contracts";

import { jjBackingGitEnvSync } from "../vcs/jjLayout.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitLabMergeRequests from "./gitLabMergeRequests.ts";
import type * as SourceControlProvider from "./SourceControlProvider.ts";

const DEFAULT_TIMEOUT_MS = 30_000;

export class GitLabCliError extends Schema.TaggedError<GitLabCliError>()("GitLabCliError", {
  operation: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export interface GitLabMergeRequestSummary {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly baseRefName: string;
  readonly headRefName: string;
  readonly state?: "open" | "closed" | "merged";
  readonly updatedAt?: Option.Option<DateTime.Utc>;
  readonly autoMergeEnabled?: boolean;
  readonly isCrossRepository?: boolean;
  readonly headRepositoryNameWithOwner?: string | null;
  readonly headRepositoryOwnerLogin?: string | null;
}

export interface GitLabRepositoryCloneUrls {
  readonly nameWithOwner: string;
  readonly url: string;
  readonly sshUrl: string;
  readonly defaultBranch?: string;
}

export interface GitLabCliShape {
  readonly execute: (input: {
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    /**
     * Written to the process's stdin and closed. Every request body and
     * reader-written note travels this way: argv shows up in process listings
     * and is echoed back inside process-runner failures.
     */
    readonly stdin?: string;
    readonly timeoutMs?: number;
    readonly allowNonZeroExit?: boolean;
    /** Raises the process runner's default output ceiling; patches need it. */
    readonly maxOutputBytes?: number;
  }) => Effect.Effect<VcsProcess.VcsProcessOutput, GitLabCliError>;

  readonly listMergeRequests: (input: {
    readonly cwd: string;
    readonly host?: string;
    readonly repository?: string;
    readonly headSelector: string;
    readonly source?: SourceControlProvider.SourceControlRefSelector;
    readonly state: "open" | "closed" | "merged" | "all";
    readonly limit?: number;
  }) => Effect.Effect<ReadonlyArray<GitLabMergeRequestSummary>, GitLabCliError>;

  readonly getMergeRequest: (input: {
    readonly cwd: string;
    readonly reference: string;
  }) => Effect.Effect<GitLabMergeRequestSummary, GitLabCliError>;

  readonly getRepositoryCloneUrls: (input: {
    readonly cwd: string;
    readonly host?: string;
    readonly repository: string;
  }) => Effect.Effect<GitLabRepositoryCloneUrls, GitLabCliError>;

  readonly listRepositories: (input: {
    readonly cwd: string;
    readonly host?: string;
    readonly limit?: number;
  }) => Effect.Effect<ReadonlyArray<GitLabRepositoryCloneUrls>, GitLabCliError>;

  readonly createRepository: (input: {
    readonly cwd: string;
    readonly repository: string;
    readonly visibility: SourceControlRepositoryVisibility;
    readonly description?: string;
  }) => Effect.Effect<GitLabRepositoryCloneUrls, GitLabCliError>;

  readonly createMergeRequest: (input: {
    readonly cwd: string;
    readonly host?: string;
    readonly targetProject?: string;
    readonly baseBranch: string;
    readonly headSelector: string;
    readonly source?: SourceControlProvider.SourceControlRefSelector;
    readonly target?: SourceControlProvider.SourceControlRefSelector;
    readonly title: string;
    readonly bodyFile: string;
    readonly draft?: boolean;
  }) => Effect.Effect<void, GitLabCliError>;

  readonly getDefaultBranch: (input: {
    readonly cwd: string;
    readonly host?: string;
    readonly repository?: string;
  }) => Effect.Effect<string | null, GitLabCliError>;

  readonly checkoutMergeRequest: (input: {
    readonly cwd: string;
    readonly reference: string;
    readonly force?: boolean;
  }) => Effect.Effect<void, GitLabCliError>;
}

export class GitLabCli extends Context.Service<GitLabCli, GitLabCliShape>()(
  "threadlines/source-control/GitLabCli",
) {}

function isVcsProcessSpawnError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "VcsProcessSpawnError"
  );
}

function normalizeGitLabCliError(operation: "execute" | "stdout", error: unknown): GitLabCliError {
  if (error instanceof Error) {
    if (error.message.includes("Command not found: glab") || isVcsProcessSpawnError(error)) {
      return new GitLabCliError({
        operation,
        detail: "GitLab CLI (`glab`) is required but not available on PATH.",
        cause: error,
      });
    }

    const lower = error.message.toLowerCase();
    if (
      lower.includes("authentication failed") ||
      lower.includes("not logged in") ||
      lower.includes("glab auth login") ||
      lower.includes("token")
    ) {
      return new GitLabCliError({
        operation,
        detail: "GitLab CLI is not authenticated. Run `glab auth login` and retry.",
        cause: error,
      });
    }

    if (
      lower.includes("merge request not found") ||
      lower.includes("not found") ||
      lower.includes("404")
    ) {
      return new GitLabCliError({
        operation,
        detail: "Merge request not found. Check the MR number or URL and try again.",
        cause: error,
      });
    }

    return new GitLabCliError({
      operation,
      detail: `GitLab CLI command failed: ${error.message}`,
      cause: error,
    });
  }

  return new GitLabCliError({
    operation,
    detail: "GitLab CLI command failed.",
    cause: error,
  });
}

const RawGitLabRepositoryCloneUrlsSchema = Schema.Struct({
  path_with_namespace: TrimmedNonEmptyString,
  web_url: TrimmedNonEmptyString,
  http_url_to_repo: TrimmedNonEmptyString,
  ssh_url_to_repo: TrimmedNonEmptyString,
  archived: Schema.optional(Schema.Boolean),
  default_branch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
});

const RawGitLabRepositoryListSchema = Schema.Array(RawGitLabRepositoryCloneUrlsSchema);

const DEFAULT_LIST_REPOSITORIES_LIMIT = 100;
const MAX_LIST_REPOSITORIES_LIMIT = 100;
const MAX_LIST_REPOSITORIES_PAGES = 5;

const RawGitLabDefaultBranchSchema = Schema.Struct({
  default_branch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
});

const RawGitLabNamespaceSchema = Schema.Struct({
  id: Schema.Number,
});

const RawGitLabProjectIdSchema = Schema.Struct({
  id: Schema.Number,
});

function normalizeRepositoryCloneUrls(
  raw: Schema.Schema.Type<typeof RawGitLabRepositoryCloneUrlsSchema>,
): GitLabRepositoryCloneUrls {
  return {
    nameWithOwner: raw.path_with_namespace,
    url: raw.web_url,
    sshUrl: raw.ssh_url_to_repo,
  };
}

function normalizeCreatedRepositoryCloneUrls(
  raw: Schema.Schema.Type<typeof RawGitLabRepositoryCloneUrlsSchema>,
): GitLabRepositoryCloneUrls {
  return {
    ...normalizeRepositoryCloneUrls(raw),
    ...(raw.default_branch ? { defaultBranch: raw.default_branch } : {}),
  };
}

function decodeGitLabJson<S extends Schema.Top>(
  raw: string,
  schema: S,
  operation:
    | "getRepositoryCloneUrls"
    | "listRepositories"
    | "getDefaultBranch"
    | "createRepository"
    | "createMergeRequest",
  invalidDetail: string,
): Effect.Effect<S["Type"], GitLabCliError, S["DecodingServices"]> {
  return Schema.decodeEffect(Schema.fromJsonString(schema))(raw).pipe(
    Effect.mapError(
      (error) =>
        new GitLabCliError({
          operation,
          detail: `${invalidDetail}: ${SchemaIssue.makeFormatterDefault()(error.issue)}`,
          cause: error,
        }),
    ),
  );
}

function stateArgs(state: "open" | "closed" | "merged" | "all"): ReadonlyArray<string> {
  switch (state) {
    case "open":
      return [];
    case "closed":
      return ["--closed"];
    case "merged":
      return ["--merged"];
    case "all":
      return ["--all"];
  }
}

function normalizeHeadSelector(headSelector: string): string {
  const trimmed = headSelector.trim();
  const ownerBranch = /^[^:]+:(.+)$/.exec(trimmed);
  return ownerBranch?.[1]?.trim() || trimmed;
}

function sourceRefName(input: {
  readonly headSelector: string;
  readonly source?: SourceControlProvider.SourceControlRefSelector;
}): string {
  return input.source?.refName ?? normalizeHeadSelector(input.headSelector);
}

function sourceProjectIdentifier(
  source: SourceControlProvider.SourceControlRefSelector | undefined,
): string | null {
  const repo = source?.repository?.trim();
  return repo && repo.includes("/") ? repo : null;
}

function toSummaryWithOptionalUpdatedAt(
  record: GitLabMergeRequestSummary & {
    readonly updatedAt: Option.Option<DateTime.Utc>;
  },
): GitLabMergeRequestSummary {
  const { updatedAt, ...summary } = record;
  return Option.isSome(updatedAt) ? { ...summary, updatedAt } : summary;
}

function parseRepositoryPath(repository: string): {
  readonly namespacePath: string | null;
  readonly projectPath: string;
} {
  const parts = repository
    .split("/")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const projectPath = parts.at(-1) ?? repository.trim();
  const namespacePath = parts.length > 1 ? parts.slice(0, -1).join("/") : null;
  return { namespacePath, projectPath };
}

export const make = Effect.fn("makeGitLabCli")(function* () {
  const process = yield* VcsProcess.VcsProcess;

  const execute: GitLabCliShape["execute"] = (input) => {
    const jjEnv = jjBackingGitEnvSync(input.cwd);
    const hasJjEnv = Object.keys(jjEnv).length > 0;
    return process
      .run({
        operation: "GitLabCli.execute",
        command: "glab",
        args: input.args,
        cwd: input.cwd,
        ...(hasJjEnv ? { env: jjEnv } : {}),
        ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
        ...(input.allowNonZeroExit === true ? { allowNonZeroExit: true } : {}),
        ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
        timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      })
      .pipe(Effect.mapError((error) => normalizeGitLabCliError("execute", error)));
  };

  return GitLabCli.of({
    execute,
    listMergeRequests: (input) => {
      const normalizedHost = input.host?.trim().toLowerCase();
      const repository = input.repository?.trim();
      const repoArg = repository
        ? normalizedHost && normalizedHost !== "gitlab.com"
          ? `${normalizedHost}/${repository}`
          : repository
        : null;
      return execute({
        cwd: input.cwd,
        args: [
          "mr",
          "list",
          ...(repoArg ? ["--repo", repoArg] : []),
          "--source-branch",
          sourceRefName(input),
          ...stateArgs(input.state),
          "--per-page",
          String(input.limit ?? 20),
          "--output",
          "json",
        ],
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          raw.length === 0
            ? Effect.succeed([])
            : Effect.sync(() => GitLabMergeRequests.decodeGitLabMergeRequestListJson(raw)).pipe(
                Effect.flatMap((decoded) => {
                  if (!Result.isSuccess(decoded)) {
                    return Effect.fail(
                      new GitLabCliError({
                        operation: "listMergeRequests",
                        detail: `GitLab CLI returned invalid MR list JSON: ${GitLabMergeRequests.formatGitLabJsonDecodeError(decoded.failure)}`,
                        cause: decoded.failure,
                      }),
                    );
                  }

                  return Effect.succeed(decoded.success.map(toSummaryWithOptionalUpdatedAt));
                }),
              ),
        ),
      );
    },
    getMergeRequest: (input) =>
      execute({
        cwd: input.cwd,
        args: ["mr", "view", input.reference, "--output", "json"],
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          Effect.sync(() => GitLabMergeRequests.decodeGitLabMergeRequestJson(raw)).pipe(
            Effect.flatMap((decoded) => {
              if (!Result.isSuccess(decoded)) {
                return Effect.fail(
                  new GitLabCliError({
                    operation: "getMergeRequest",
                    detail: `GitLab CLI returned invalid merge request JSON: ${GitLabMergeRequests.formatGitLabJsonDecodeError(decoded.failure)}`,
                    cause: decoded.failure,
                  }),
                );
              }

              return Effect.succeed(toSummaryWithOptionalUpdatedAt(decoded.success));
            }),
          ),
        ),
      ),
    getRepositoryCloneUrls: (input) => {
      const normalizedHost = input.host?.trim().toLowerCase();
      const hostArgs = normalizedHost ? ["--hostname", normalizedHost] : [];
      return execute({
        cwd: input.cwd,
        args: ["api", ...hostArgs, `projects/${encodeURIComponent(input.repository)}`],
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          decodeGitLabJson(
            raw,
            RawGitLabRepositoryCloneUrlsSchema,
            "getRepositoryCloneUrls",
            "GitLab CLI returned invalid repository JSON.",
          ),
        ),
        Effect.map(normalizeRepositoryCloneUrls),
      );
    },
    listRepositories: (input) =>
      Effect.gen(function* () {
        const limit = Math.max(
          1,
          Math.min(MAX_LIST_REPOSITORIES_LIMIT, input.limit ?? DEFAULT_LIST_REPOSITORIES_LIMIT),
        );
        const normalizedHost = input.host?.trim().toLowerCase();
        const hostArgs = normalizedHost ? ["--hostname", normalizedHost] : [];
        const perPage = Math.min(100, limit);
        const seen = new Set<string>();
        const repositories: GitLabRepositoryCloneUrls[] = [];

        for (let page = 1; page <= MAX_LIST_REPOSITORIES_PAGES; page += 1) {
          const endpoint = `projects?membership=true&archived=false&order_by=last_activity_at&sort=desc&per_page=${perPage}&page=${page}`;
          const result = yield* execute({
            cwd: input.cwd,
            args: ["api", ...hostArgs, endpoint],
          });
          const raw = result.stdout.trim();
          const pageItems =
            raw.length === 0
              ? []
              : yield* decodeGitLabJson(
                  raw,
                  RawGitLabRepositoryListSchema,
                  "listRepositories",
                  "GitLab CLI returned invalid repository list JSON.",
                );

          for (const item of pageItems) {
            if (item.archived === true) {
              continue;
            }
            const normalized = normalizeRepositoryCloneUrls(item);
            const key = normalized.nameWithOwner.toLowerCase();
            if (seen.has(key)) {
              continue;
            }
            seen.add(key);
            repositories.push(normalized);
            if (repositories.length >= limit) {
              return repositories;
            }
          }

          if (pageItems.length < perPage) {
            break;
          }
        }

        return repositories;
      }),
    createRepository: (input) => {
      const { namespacePath, projectPath } = parseRepositoryPath(input.repository);
      const namespaceId: Effect.Effect<number | null, GitLabCliError> = namespacePath
        ? execute({
            cwd: input.cwd,
            args: ["api", `namespaces/${encodeURIComponent(namespacePath)}`],
          }).pipe(
            Effect.map((result) => result.stdout.trim()),
            Effect.flatMap((raw) =>
              decodeGitLabJson(
                raw,
                RawGitLabNamespaceSchema,
                "createRepository",
                "GitLab CLI returned invalid namespace JSON.",
              ),
            ),
            Effect.map((namespace) => namespace.id),
          )
        : Effect.succeed(null);

      return namespaceId.pipe(
        Effect.flatMap((resolvedNamespaceId) =>
          execute({
            cwd: input.cwd,
            args: [
              "api",
              "--method",
              "POST",
              "projects",
              "--raw-field",
              `path=${projectPath}`,
              "--raw-field",
              `name=${projectPath}`,
              "--raw-field",
              `visibility=${input.visibility}`,
              ...(input.description ? ["--raw-field", `description=${input.description}`] : []),
              ...(resolvedNamespaceId === null
                ? []
                : ["--raw-field", `namespace_id=${resolvedNamespaceId}`]),
            ],
          }),
        ),
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          decodeGitLabJson(
            raw,
            RawGitLabRepositoryCloneUrlsSchema,
            "createRepository",
            "GitLab CLI returned invalid repository JSON.",
          ),
        ),
        Effect.map(normalizeCreatedRepositoryCloneUrls),
      );
    },
    createMergeRequest: (input) =>
      Effect.gen(function* () {
        const normalizedHost = input.host?.trim().toLowerCase();
        const hostArgs = normalizedHost ? ["--hostname", normalizedHost] : [];
        const sourceProject = sourceProjectIdentifier(input.source)?.trim() || null;
        const targetProject =
          input.target?.repository?.trim() || input.targetProject?.trim() || null;
        const isForkMergeRequest =
          sourceProject !== null &&
          targetProject !== null &&
          sourceProject.toLowerCase() !== targetProject.toLowerCase();
        const hasDraftPrefix = /^(?:draft:|\[draft\]|\(draft\))/iu.test(input.title.trim());
        const title = input.draft && !hasDraftPrefix ? `Draft: ${input.title}` : input.title;

        // GitLab REST API v4 creates fork MRs by POSTing to the SOURCE project
        // with `target_project_id` set to the numeric ID of the target project.
        let targetProjectId: number | null = null;
        if (isForkMergeRequest) {
          const targetProjectRes = yield* execute({
            cwd: input.cwd,
            args: ["api", ...hostArgs, `projects/${encodeURIComponent(targetProject)}`],
          });
          const decodedTarget = yield* decodeGitLabJson(
            targetProjectRes.stdout.trim(),
            RawGitLabProjectIdSchema,
            "createMergeRequest",
            "GitLab CLI returned invalid target project JSON.",
          );
          targetProjectId = decodedTarget.id;
        }

        const endpointProject = isForkMergeRequest
          ? encodeURIComponent(sourceProject)
          : targetProject !== null
            ? encodeURIComponent(targetProject)
            : sourceProject !== null
              ? encodeURIComponent(sourceProject)
              : ":fullpath";

        yield* execute({
          cwd: input.cwd,
          args: [
            "api",
            ...hostArgs,
            "--method",
            "POST",
            `projects/${endpointProject}/merge_requests`,
            "--raw-field",
            `source_branch=${sourceRefName(input)}`,
            "--raw-field",
            `target_branch=${input.target?.refName ?? input.baseBranch}`,
            ...(targetProjectId !== null
              ? ["--raw-field", `target_project_id=${targetProjectId}`]
              : []),
            "--raw-field",
            `title=${title}`,
            "--field",
            `description=@${input.bodyFile}`,
          ],
        });
      }),
    getDefaultBranch: (input) => {
      const normalizedHost = input.host?.trim().toLowerCase();
      const hostArgs = normalizedHost ? ["--hostname", normalizedHost] : [];
      const repository = input.repository?.trim();
      const projectSegment = repository ? encodeURIComponent(repository) : ":fullpath";
      return execute({
        cwd: input.cwd,
        args: ["api", ...hostArgs, `projects/${projectSegment}`],
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          decodeGitLabJson(
            raw,
            RawGitLabDefaultBranchSchema,
            "getDefaultBranch",
            "GitLab CLI returned invalid repository JSON.",
          ),
        ),
        Effect.map((value) => value.default_branch ?? null),
      );
    },
    checkoutMergeRequest: (input) =>
      execute({
        cwd: input.cwd,
        args: ["mr", "checkout", input.reference],
      }).pipe(Effect.asVoid),
  });
});

export const layer = Layer.effect(GitLabCli, make());
