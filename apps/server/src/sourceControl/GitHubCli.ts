import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

import { withGitHubMergeQueue } from "./gitHubMergeQueue.ts";
import {
  TrimmedNonEmptyString,
  type SourceControlRepositoryVisibility,
  type VcsError,
} from "@threadlines/contracts";
import {
  canonicalHostFromUrl,
  canonicalSourceControlHost,
} from "@threadlines/shared/sourceControl";

import { jjBackingGitEnvSync } from "../vcs/jjLayout.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { THREADLINES_GITHUB_CLI_ENV } from "./GitHubCliEnvironment.ts";
import * as GitHubPullRequests from "./gitHubPullRequests.ts";

const DEFAULT_TIMEOUT_MS = 30_000;

const GITHUB_PULL_REQUEST_NOT_FOUND_DETAIL =
  "Pull request not found. Check the PR number or URL and try again.";

export class GitHubCliError extends Schema.TaggedError<GitHubCliError>()("GitHubCliError", {
  operation: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `GitHub CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export interface GitHubPullRequestSummary {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly baseRefName: string;
  readonly headRefName: string;
  readonly state?: "open" | "closed" | "merged";
  readonly updatedAt?: Option.Option<DateTime.Utc>;
  /** Auto-merge is enabled or the PR is in the merge queue. */
  readonly autoMergeEnabled?: boolean;
  readonly isCrossRepository?: boolean;
  readonly headRepositoryNameWithOwner?: string | null;
  readonly headRepositoryOwnerLogin?: string | null;
}

export interface GitHubRepositoryCloneUrls {
  readonly nameWithOwner: string;
  readonly url: string;
  readonly sshUrl: string;
  readonly defaultBranch?: string;
}

export interface GitHubCliShape {
  readonly execute: (input: {
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    /** Optional canonical GitHub host (`github.com` or a GHES host) pinned via `GH_HOST`. */
    readonly host?: string;
    /** Optional per-account token pinned via `GH_TOKEN` in env (never argv) for multi-account hosts. */
    readonly token?: string;
    /**
     * Written to the process's stdin and closed. Every GraphQL document, review
     * payload, and reader-written body travels this way: argv shows up in
     * process listings and is echoed back inside process-runner failures.
     */
    readonly stdin?: string;
    readonly timeoutMs?: number;
    readonly allowNonZeroExit?: boolean;
    /** Raises the process runner's default output ceiling; patches need it. */
    readonly maxOutputBytes?: number;
  }) => Effect.Effect<VcsProcess.VcsProcessOutput, GitHubCliError>;

  readonly listOpenPullRequests: (input: {
    readonly cwd: string;
    readonly host?: string;
    readonly repository?: string;
    readonly headSelector: string;
    readonly limit?: number;
  }) => Effect.Effect<ReadonlyArray<GitHubPullRequestSummary>, GitHubCliError>;

  readonly getPullRequest: (input: {
    readonly cwd: string;
    readonly host?: string;
    readonly repository?: string;
    readonly reference: string;
  }) => Effect.Effect<GitHubPullRequestSummary, GitHubCliError>;

  readonly getRepositoryCloneUrls: (input: {
    readonly cwd: string;
    readonly host?: string;
    readonly repository: string;
  }) => Effect.Effect<GitHubRepositoryCloneUrls, GitHubCliError>;

  readonly listRepositories: (input: {
    readonly cwd: string;
    readonly host?: string;
    readonly limit?: number;
  }) => Effect.Effect<ReadonlyArray<GitHubRepositoryCloneUrls>, GitHubCliError>;

  readonly createRepository: (input: {
    readonly cwd: string;
    readonly host?: string;
    readonly repository: string;
    readonly visibility: SourceControlRepositoryVisibility;
    readonly description?: string;
    readonly team?: string;
  }) => Effect.Effect<GitHubRepositoryCloneUrls, GitHubCliError>;

  readonly createPullRequest: (input: {
    readonly cwd: string;
    readonly host?: string;
    readonly repository?: string;
    readonly baseBranch: string;
    readonly headSelector: string;
    readonly title: string;
    readonly bodyFile: string;
    readonly draft?: boolean;
  }) => Effect.Effect<void, GitHubCliError>;

  readonly getDefaultBranch: (input: {
    readonly cwd: string;
    readonly host?: string;
    readonly repository?: string;
  }) => Effect.Effect<string | null, GitHubCliError>;

  readonly checkoutPullRequest: (input: {
    readonly cwd: string;
    readonly host?: string;
    readonly repository?: string;
    readonly reference: string;
    readonly force?: boolean;
  }) => Effect.Effect<void, GitHubCliError>;
}

/** GitHub answered that a pull request it was asked about by number does not exist. */
export function isGitHubPullRequestNotFound(error: GitHubCliError): boolean {
  return error.detail === GITHUB_PULL_REQUEST_NOT_FOUND_DETAIL;
}

/** The HTTP status `gh api` prints when GitHub answers with an error, like "(HTTP 422)". */
export function gitHubHttpStatus(error: GitHubCliError): number | null {
  const match = /\(HTTP (\d{3})\)/.exec(error.detail);
  return match ? Number(match[1]) : null;
}

/**
 * What a failed `gh api` call says about posting as the person: no `gh`,
 * signed out, limited, refused (GitHub answered no, so nothing was written),
 * or unknown (no clear answer: GitHub may have taken it).
 */
export type GitHubFailureKind =
  | "noGitHubCli"
  | "signedOut"
  | "rejected"
  | "rateLimited"
  | "unknown";

export function gitHubFailureKind(error: GitHubCliError): GitHubFailureKind {
  if (error.detail.includes("not available on PATH")) return "noGitHubCli";
  if (error.detail.includes("not authenticated")) return "signedOut";
  const status = gitHubHttpStatus(error);
  if (status === 401) return "signedOut";
  if (status === 403 || status === 429) return "rateLimited";
  if (status !== null && status >= 400 && status < 500) return "rejected";
  return "unknown";
}

export class GitHubCli extends Context.Service<GitHubCli, GitHubCliShape>()(
  "threadlines/source-control/GitHubCli",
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

function normalizeGitHubCliError(
  operation: "execute" | "stdout",
  error: VcsError | unknown,
): GitHubCliError {
  const text = errorText(error);
  const lower = text.toLowerCase();

  if (
    isVcsProcessSpawnError(error) ||
    lower.includes("command not found: gh") ||
    lower.includes("enoent")
  ) {
    return new GitHubCliError({
      operation,
      detail: "GitHub CLI (`gh`) is required but not available on PATH.",
      cause: error,
    });
  }

  if (
    lower.includes("authentication failed") ||
    lower.includes("not logged in") ||
    lower.includes("gh auth login") ||
    lower.includes("no oauth token") ||
    lower.includes("bad credentials")
  ) {
    return new GitHubCliError({
      operation,
      detail: "GitHub CLI is not authenticated. Run `gh auth login` and retry.",
      cause: error,
    });
  }

  if (
    lower.includes("could not resolve to a pullrequest") ||
    /repository\.pullrequest\b/u.test(lower) ||
    lower.includes("no pull requests found for branch") ||
    lower.includes("pull request not found")
  ) {
    return new GitHubCliError({
      operation,
      detail: GITHUB_PULL_REQUEST_NOT_FOUND_DETAIL,
      cause: error,
    });
  }

  return new GitHubCliError({
    operation,
    detail: text,
    cause: error,
  });
}

const RawGitHubRepositoryCloneUrlsSchema = Schema.Struct({
  nameWithOwner: TrimmedNonEmptyString,
  url: TrimmedNonEmptyString,
  sshUrl: TrimmedNonEmptyString,
});

const RawGitHubRepositoryListSchema = Schema.Array(
  Schema.Struct({
    ...RawGitHubRepositoryCloneUrlsSchema.fields,
    archived: Schema.Boolean,
  }),
);

function normalizeRepositoryCloneUrls(
  raw: Schema.Schema.Type<typeof RawGitHubRepositoryCloneUrlsSchema>,
): GitHubRepositoryCloneUrls {
  return {
    nameWithOwner: raw.nameWithOwner,
    url: raw.url,
    sshUrl: raw.sshUrl,
  };
}

function repositoryFlagArgs(repository: string | undefined): ReadonlyArray<string> {
  const trimmed = repository?.trim() ?? "";
  return trimmed.length > 0 ? ["--repo", trimmed] : [];
}

function repositoryViewArgs(repository: string | undefined): ReadonlyArray<string> {
  const trimmed = repository?.trim() ?? "";
  return trimmed.length > 0 ? [trimmed] : [];
}

function apiHostFlagArgs(host: string | undefined): ReadonlyArray<string> {
  const canonicalHost = canonicalSourceControlHost(host);
  return canonicalHost !== null && canonicalHost !== "github.com"
    ? ["--hostname", canonicalHost]
    : [];
}

function hostOption(host: string | undefined): { readonly host?: string } {
  const canonicalHost = canonicalSourceControlHost(host);
  return canonicalHost !== null ? { host: canonicalHost } : {};
}

/**
 * `gh repo create` prints the canonical URL of the new repository on stdout
 * (e.g. `https://github.com/owner/repo`). Reading it back here avoids a
 * follow-up `gh repo view`, which can race GitHub's GraphQL eventual
 * consistency window and falsely report the just-created repo as missing.
 */
function deriveRepositoryCloneUrlsFromCreateOutput(
  stdout: string,
  repository: string,
  host?: string,
): GitHubRepositoryCloneUrls {
  const fallbackHost = canonicalSourceControlHost(host) ?? "github.com";
  const match = stdout.match(/https?:\/\/[^\s]+/);
  if (match) {
    const cleaned = match[0].replace(/\.git$/, "");
    try {
      const parsed = new URL(cleaned);
      const pathname = parsed.pathname.replace(/^\/+|\/+$/g, "");
      const segments = pathname.split("/").filter(Boolean);
      if (segments.length === 2) {
        const nameWithOwner = `${segments[0]}/${segments[1]}`;
        return {
          nameWithOwner,
          url: `${parsed.origin}/${nameWithOwner}`,
          sshUrl: `git@${parsed.host}:${nameWithOwner}.git`,
        };
      }
    } catch {
      // Fall through to the input-derived defaults below.
    }
  }
  return {
    nameWithOwner: repository,
    url: `https://${fallbackHost}/${repository}`,
    sshUrl: `git@${fallbackHost}:${repository}.git`,
  };
}

function decodeGitHubJson<S extends Schema.Top>(
  raw: string,
  schema: S,
  operation:
    | "listOpenPullRequests"
    | "getPullRequest"
    | "getRepositoryCloneUrls"
    | "listRepositories",
  invalidDetail: string,
): Effect.Effect<S["Type"], GitHubCliError, S["DecodingServices"]> {
  return Schema.decodeEffect(Schema.fromJsonString(schema))(raw).pipe(
    Effect.mapError(
      (error) =>
        new GitHubCliError({
          operation,
          detail: `${invalidDetail}: ${SchemaIssue.makeFormatterDefault()(error.issue)}`,
          cause: error,
        }),
    ),
  );
}

export const make = Effect.fn("makeGitHubCli")(function* () {
  const process = yield* VcsProcess.VcsProcess;

  const execute: GitHubCliShape["execute"] = (input) => {
    const normalizedHost = canonicalSourceControlHost(input.host);
    const token = input.token?.trim();
    const env: NodeJS.ProcessEnv = {
      ...THREADLINES_GITHUB_CLI_ENV,
      ...jjBackingGitEnvSync(input.cwd),
      ...(normalizedHost !== null ? { GH_HOST: normalizedHost } : {}),
      ...(token && token.length > 0 ? { GH_TOKEN: token } : {}),
    };
    return process
      .run({
        operation: "GitHubCli.execute",
        command: "gh",
        args: input.args,
        cwd: input.cwd,
        env,
        timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        ...(input.allowNonZeroExit === true ? { allowNonZeroExit: true } : {}),
        ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
        ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
      })
      .pipe(Effect.mapError((error) => normalizeGitHubCliError("execute", error)));
  };

  return GitHubCli.of({
    execute,
    listOpenPullRequests: (input) =>
      execute({
        cwd: input.cwd,
        ...hostOption(input.host),
        args: [
          "pr",
          "list",
          ...repositoryFlagArgs(input.repository),
          "--head",
          input.headSelector,
          "--state",
          "open",
          "--limit",
          String(input.limit ?? 1),
          "--json",
          "id,number,title,url,baseRefName,headRefName,state,mergedAt,updatedAt,autoMergeRequest,isCrossRepository,headRepository,headRepositoryOwner",
        ],
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          raw.length === 0
            ? Effect.succeed([])
            : Effect.sync(() => GitHubPullRequests.decodeGitHubPullRequestListJson(raw)).pipe(
                Effect.flatMap((decoded) => {
                  if (!Result.isSuccess(decoded)) {
                    return Effect.fail(
                      new GitHubCliError({
                        operation: "listOpenPullRequests",
                        detail: `GitHub CLI returned invalid PR list JSON: ${GitHubPullRequests.formatGitHubJsonDecodeError(decoded.failure)}`,
                        cause: decoded.failure,
                      }),
                    );
                  }

                  return withGitHubMergeQueue(execute, input.cwd, decoded.success).pipe(
                    Effect.map((rows) =>
                      rows.map(({ id: _id, updatedAt, ...summary }) => ({
                        ...summary,
                        ...(Option.isSome(updatedAt) ? { updatedAt } : {}),
                      })),
                    ),
                  );
                }),
              ),
        ),
      ),
    getPullRequest: (input) =>
      execute({
        cwd: input.cwd,
        ...hostOption(input.host),
        args: [
          "pr",
          "view",
          input.reference,
          ...repositoryFlagArgs(input.repository),
          "--json",
          "id,number,title,url,baseRefName,headRefName,state,mergedAt,autoMergeRequest,isCrossRepository,headRepository,headRepositoryOwner",
        ],
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          Effect.sync(() => GitHubPullRequests.decodeGitHubPullRequestJson(raw)).pipe(
            Effect.flatMap((decoded) => {
              if (!Result.isSuccess(decoded)) {
                return Effect.fail(
                  new GitHubCliError({
                    operation: "getPullRequest",
                    detail: `GitHub CLI returned invalid pull request JSON: ${GitHubPullRequests.formatGitHubJsonDecodeError(decoded.failure)}`,
                    cause: decoded.failure,
                  }),
                );
              }

              return withGitHubMergeQueue(execute, input.cwd, [decoded.success]).pipe(
                Effect.map((rows) =>
                  (({ id: _id, updatedAt: _updatedAt, ...summary }) => summary)(
                    rows[0] ?? decoded.success,
                  ),
                ),
              );
            }),
          ),
        ),
      ),
    getRepositoryCloneUrls: (input) =>
      execute({
        cwd: input.cwd,
        ...hostOption(input.host),
        args: ["repo", "view", input.repository, "--json", "nameWithOwner,url,sshUrl"],
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          decodeGitHubJson(
            raw,
            RawGitHubRepositoryCloneUrlsSchema,
            "getRepositoryCloneUrls",
            "GitHub CLI returned invalid repository JSON.",
          ),
        ),
        Effect.map(normalizeRepositoryCloneUrls),
      ),
    listRepositories: (input) =>
      Effect.gen(function* () {
        const limit = input.limit ?? 50;
        const pageSize = Math.min(limit, 100);
        const repositories: GitHubRepositoryCloneUrls[] = [];

        // The authenticated-user endpoint includes organization and collaborator
        // access. `gh repo list` only lists repositories the account owns.
        for (let page = 1; repositories.length < limit; page += 1) {
          const result = yield* execute({
            cwd: input.cwd,
            ...hostOption(input.host),
            args: [
              "api",
              ...apiHostFlagArgs(input.host),
              `user/repos?affiliation=owner,collaborator,organization_member&sort=updated&direction=desc&per_page=${pageSize}&page=${page}`,
              "--jq",
              "map({nameWithOwner: .full_name, url: .html_url, sshUrl: .ssh_url, archived: .archived})",
            ],
          });
          const raw = result.stdout.trim();
          const entries = yield* decodeGitHubJson(
            raw.length === 0 ? "[]" : raw,
            RawGitHubRepositoryListSchema,
            "listRepositories",
            "GitHub CLI returned invalid repository list JSON.",
          );
          for (const entry of entries) {
            if (!entry.archived && repositories.length < limit) {
              repositories.push(normalizeRepositoryCloneUrls(entry));
            }
          }
          if (entries.length < pageSize) {
            break;
          }
        }

        return repositories;
      }),
    createRepository: (input) =>
      execute({
        cwd: input.cwd,
        ...hostOption(input.host),
        args: [
          "repo",
          "create",
          input.repository,
          `--${input.visibility}`,
          ...(input.description ? ["--description", input.description] : []),
          ...(input.team ? ["--team", input.team] : []),
        ],
      }).pipe(
        Effect.map((result) =>
          deriveRepositoryCloneUrlsFromCreateOutput(result.stdout, input.repository, input.host),
        ),
        Effect.flatMap((urls) => {
          const derivedHost = canonicalHostFromUrl(urls.url) ?? input.host;
          return execute({
            cwd: input.cwd,
            ...hostOption(derivedHost),
            args: [
              "api",
              ...apiHostFlagArgs(derivedHost),
              `repos/${urls.nameWithOwner}`,
              "--jq",
              ".default_branch",
            ],
          }).pipe(
            Effect.map((result) => result.stdout.trim()),
            Effect.map((defaultBranch) => ({
              ...urls,
              ...(defaultBranch.length > 0 ? { defaultBranch } : {}),
            })),
            Effect.catch(() => Effect.succeed(urls)),
          );
        }),
      ),
    createPullRequest: (input) =>
      execute({
        cwd: input.cwd,
        ...hostOption(input.host),
        args: [
          "pr",
          "create",
          ...repositoryFlagArgs(input.repository),
          "--base",
          input.baseBranch,
          "--head",
          input.headSelector,
          "--title",
          input.title,
          "--body-file",
          input.bodyFile,
          ...(input.draft ? ["--draft"] : []),
        ],
      }).pipe(Effect.asVoid),
    getDefaultBranch: (input) =>
      execute({
        cwd: input.cwd,
        ...hostOption(input.host),
        args: input.repository
          ? [
              "api",
              ...apiHostFlagArgs(input.host),
              `repos/${input.repository}`,
              "--jq",
              ".default_branch",
            ]
          : [
              "repo",
              "view",
              ...repositoryViewArgs(input.repository),
              "--json",
              "defaultBranchRef",
              "--jq",
              ".defaultBranchRef.name",
            ],
      }).pipe(
        Effect.map((value) => {
          const trimmed = value.stdout.trim();
          return trimmed.length > 0 ? trimmed : null;
        }),
      ),
    checkoutPullRequest: (input) =>
      execute({
        cwd: input.cwd,
        ...hostOption(input.host),
        args: [
          "pr",
          "checkout",
          input.reference,
          ...repositoryFlagArgs(input.repository),
          ...(input.force ? ["--force"] : []),
        ],
      }).pipe(Effect.asVoid),
  });
});

export const layer = Layer.effect(GitHubCli, make());
