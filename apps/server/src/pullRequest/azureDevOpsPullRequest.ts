import type * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  TrimmedNonEmptyString,
  type PullRequestActor,
  type PullRequestComment,
  type PullRequestCommit,
  type PullRequestDiffSide,
  type PullRequestMergeability,
  type PullRequestReviewer,
  type PullRequestReviewThread,
  type PullRequestState,
  type PullRequestThreadComment,
} from "@threadlines/contracts";
import { decodeJsonResult } from "@threadlines/shared/schemaJson";

import {
  azureDevOpsOrganizationBaseFromRestApiUrl,
  azureDevOpsPullRequestWebUrl,
} from "../sourceControl/azureDevOpsPullRequests.ts";
import { isValidGitBlobSha, type AzureDevOpsDiffChange } from "./azureDevOpsDiff.ts";

type DecodeFailure = Cause.Cause<Schema.SchemaError>;

/**
 * Azure's enums are decoded as plain strings and normalized here, in the same
 * tolerant style as the other hosts. Every field beyond the identity is
 * optional, because `az repos pr` returns rather more or less of the REST
 * object depending on the command.
 */
const AzureIdentitySchema = Schema.Struct({
  displayName: Schema.optional(Schema.NullOr(Schema.String)),
  /** An email or UPN, which is what `az account show` reports for the viewer. */
  uniqueName: Schema.optional(Schema.NullOr(Schema.String)),
  /** How `az repos pr reviewer` names one, when Azure carries it. */
  id: Schema.optional(Schema.NullOr(Schema.String)),
  /** Azure's picture for the identity, which is not always a plain URL. */
  imageUrl: Schema.optional(Schema.NullOr(Schema.String)),
  vote: Schema.optional(Schema.NullOr(Schema.Int)),
});

const AzureRepositoryRefSchema = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  webUrl: Schema.optional(Schema.NullOr(Schema.String)),
  url: Schema.optional(Schema.NullOr(Schema.String)),
  project: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        id: Schema.optional(Schema.NullOr(Schema.String)),
        name: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});

const AzurePullRequestSchema = Schema.Struct({
  pullRequestId: Schema.Int,
  title: TrimmedNonEmptyString,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  isDraft: Schema.optional(Schema.NullOr(Schema.Boolean)),
  /**
   * Who armed auto-complete, which is all Azure says about it: the field
   * carries an identity while the pull request is set to complete on its own,
   * and Azure leaves it out entirely once nobody has.
   */
  autoCompleteSetBy: Schema.optional(Schema.NullOr(AzureIdentitySchema)),
  mergeStatus: Schema.optional(Schema.NullOr(Schema.String)),
  createdBy: Schema.optional(Schema.NullOr(AzureIdentitySchema)),
  reviewers: Schema.optional(Schema.NullOr(Schema.Array(AzureIdentitySchema))),
  // Required, and required to be non-empty: the wire contract will not carry a
  // pull request without a branch or a created time, so a row missing one is
  // skipped rather than breaking the response it travels in.
  sourceRefName: TrimmedNonEmptyString,
  targetRefName: TrimmedNonEmptyString,
  lastMergeSourceCommit: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        commitId: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  lastMergeTargetCommit: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        commitId: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  forkSource: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        name: Schema.optional(Schema.NullOr(Schema.String)),
        repository: Schema.optional(Schema.NullOr(AzureRepositoryRefSchema)),
      }),
    ),
  ),
  creationDate: TrimmedNonEmptyString,
  closedDate: Schema.optional(Schema.NullOr(Schema.String)),
  url: Schema.optional(Schema.NullOr(Schema.String)),
  repository: Schema.optional(Schema.NullOr(AzureRepositoryRefSchema)),
  _links: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        web: Schema.optional(
          Schema.NullOr(Schema.Struct({ href: Schema.optional(Schema.String) })),
        ),
      }),
    ),
  ),
});

const AzureCommentPositionSchema = Schema.Struct({
  line: Schema.optional(Schema.NullOr(Schema.Int)),
  offset: Schema.optional(Schema.NullOr(Schema.Int)),
});

const AzureThreadCommentSchema = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.Int)),
  parentCommentId: Schema.optional(Schema.NullOr(Schema.Int)),
  content: Schema.optional(Schema.NullOr(Schema.String)),
  author: Schema.optional(Schema.NullOr(AzureIdentitySchema)),
  publishedDate: Schema.optional(Schema.NullOr(Schema.String)),
  isDeleted: Schema.optional(Schema.NullOr(Schema.Boolean)),
  /** `system` (or integer `3`) marks the notes Azure writes itself, which are events. */
  commentType: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Int]))),
});

/** A pull request thread, which carries both conversation remarks and inline code threads. */
const AzureThreadSchema = Schema.Struct({
  id: Schema.Int,
  status: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Int]))),
  isDeleted: Schema.optional(Schema.NullOr(Schema.Boolean)),
  threadContext: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        filePath: Schema.optional(Schema.NullOr(Schema.String)),
        leftFileStart: Schema.optional(Schema.NullOr(AzureCommentPositionSchema)),
        leftFileEnd: Schema.optional(Schema.NullOr(AzureCommentPositionSchema)),
        rightFileStart: Schema.optional(Schema.NullOr(AzureCommentPositionSchema)),
        rightFileEnd: Schema.optional(Schema.NullOr(AzureCommentPositionSchema)),
      }),
    ),
  ),
  pullRequestThreadContext: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        changeTrackingId: Schema.optional(Schema.NullOr(Schema.Int)),
        trackingCriteria: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              origFilePath: Schema.optional(Schema.NullOr(Schema.String)),
              origLeftFileStart: Schema.optional(Schema.NullOr(AzureCommentPositionSchema)),
              origLeftFileEnd: Schema.optional(Schema.NullOr(AzureCommentPositionSchema)),
              origRightFileStart: Schema.optional(Schema.NullOr(AzureCommentPositionSchema)),
              origRightFileEnd: Schema.optional(Schema.NullOr(AzureCommentPositionSchema)),
            }),
          ),
        ),
      }),
    ),
  ),
  comments: Schema.optional(Schema.NullOr(Schema.Array(AzureThreadCommentSchema))),
});

const AzureThreadPageSchema = Schema.Struct({ value: Schema.Array(Schema.Unknown) });

const AzureViewerSchema = Schema.Struct({
  user: Schema.optional(
    Schema.NullOr(Schema.Struct({ name: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
});

const AzureConnectionDataSchema = Schema.Struct({
  authenticatedUser: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        providerDisplayName: Schema.optional(Schema.NullOr(Schema.String)),
        customDisplayName: Schema.optional(Schema.NullOr(Schema.String)),
        properties: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              Account: Schema.optional(
                Schema.NullOr(
                  Schema.Union([
                    Schema.String,
                    Schema.Struct({
                      $value: Schema.optional(Schema.NullOr(Schema.String)),
                    }),
                  ]),
                ),
              ),
            }),
          ),
        ),
      }),
    ),
  ),
});

const AzureRepositorySchema = Schema.Struct({
  defaultBranch: Schema.optional(Schema.NullOr(Schema.String)),
  id: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  webUrl: Schema.optional(Schema.NullOr(Schema.String)),
  url: Schema.optional(Schema.NullOr(Schema.String)),
  project: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        id: Schema.optional(Schema.NullOr(Schema.String)),
        name: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});

const AzureCommitRefSchema = Schema.Struct({
  commitId: Schema.optional(Schema.NullOr(Schema.String)),
});

const AzureIterationSchema = Schema.Struct({
  id: Schema.Int,
  sourceRefCommit: Schema.optional(Schema.NullOr(AzureCommitRefSchema)),
  targetRefCommit: Schema.optional(Schema.NullOr(AzureCommitRefSchema)),
  commonRefCommit: Schema.optional(Schema.NullOr(AzureCommitRefSchema)),
});

const AzureIterationsPageSchema = Schema.Struct({
  value: Schema.Array(Schema.Unknown),
});

const AzureIterationChangeEntrySchema = Schema.Struct({
  changeTrackingId: Schema.optional(Schema.NullOr(Schema.Int)),
  changeType: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Int]))),
  originalPath: Schema.optional(Schema.NullOr(Schema.String)),
  item: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        objectId: Schema.optional(Schema.NullOr(Schema.String)),
        originalObjectId: Schema.optional(Schema.NullOr(Schema.String)),
        path: Schema.optional(Schema.NullOr(Schema.String)),
        originalPath: Schema.optional(Schema.NullOr(Schema.String)),
        gitObjectType: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Int]))),
        isFolder: Schema.optional(Schema.NullOr(Schema.Boolean)),
      }),
    ),
  ),
});

const AzureIterationChangesPageSchema = Schema.Struct({
  changeEntries: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  nextTop: Schema.optional(Schema.NullOr(Schema.Int)),
  nextSkip: Schema.optional(Schema.NullOr(Schema.Int)),
});

const AzureItemsBatchItemSchema = Schema.Struct({
  path: Schema.optional(Schema.NullOr(Schema.String)),
  objectId: Schema.optional(Schema.NullOr(Schema.String)),
});

const AzureItemsBatchResponseSchema = Schema.Struct({
  value: Schema.Array(Schema.Array(Schema.Unknown)),
});

const AzureCommitUserSchema = Schema.Struct({
  name: Schema.optional(Schema.NullOr(Schema.String)),
  email: Schema.optional(Schema.NullOr(Schema.String)),
  date: Schema.optional(Schema.NullOr(Schema.String)),
});

const AzureCommitSchema = Schema.Struct({
  commitId: TrimmedNonEmptyString,
  comment: Schema.optional(Schema.NullOr(Schema.String)),
  author: Schema.optional(Schema.NullOr(AzureCommitUserSchema)),
  committer: Schema.optional(Schema.NullOr(AzureCommitUserSchema)),
});

const AzureCommitsPageSchema = Schema.Struct({
  value: Schema.Array(Schema.Unknown),
});

export interface AzureDevOpsRepositoryApiTarget {
  readonly organizationBase: string;
  /** Project GUID when present, otherwise project name. */
  readonly project: string;
  /** Repository GUID when present, otherwise repository name. */
  readonly repositoryId: string;
}

export interface AzureDevOpsPullRequestIteration {
  readonly id: number;
  readonly sourceCommitId: string | null;
  readonly targetCommitId: string | null;
  readonly commonCommitId: string | null;
}

export interface AzureDevOpsIterationChange extends AzureDevOpsDiffChange {
  /** Original path with Azure's leading slash, preserved for inline thread anchors. */
  readonly azurePath: string;
  readonly changeTrackingId: number | null;
}

export interface AzureDevOpsIterationChangesPage {
  readonly changes: ReadonlyArray<AzureDevOpsIterationChange>;
  readonly nextTop: number;
  readonly nextSkip: number;
}

/** One decoded pull request, before the service attaches its project. */
export interface AzureDevOpsPullRequestRow {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly author: PullRequestActor | null;
  readonly headBranch: string;
  readonly baseBranch: string;
  /** The source commit SHA reported by Azure DevOps, when present. */
  readonly headSha?: string;
  readonly state: PullRequestState;
  readonly isDraft: boolean;
  readonly mergeability: PullRequestMergeability;
  readonly createdAt: string;
  /**
   * Azure records no last-touched time on a pull request, so its closing time
   * stands in where there is one and its creation time otherwise.
   */
  readonly updatedAt: string;
  readonly closedAt: string | null;
  readonly body: string;
  readonly reviewRequestedLogins: ReadonlyArray<string>;
  readonly reviewers: ReadonlyArray<PullRequestReviewer>;
  /** Where this pull request's threads live, when Azure said enough to say. */
  readonly threadsUrl: string | null;
  /** Organization base URL (`https://dev.azure.com/{org}` or `https://{org}.visualstudio.com`). */
  readonly organizationBase: string | null;
  /** Structured REST target for the PR's destination repository. */
  readonly repositoryTarget: AzureDevOpsRepositoryApiTarget | null;
  /** Structured REST target for the fork source repository on cross-repo fork PRs. */
  readonly forkSourceTarget: AzureDevOpsRepositoryApiTarget | null;
  /** Parsed coordinates from Azure's response, used to verify the target repository before reads/writes. */
  readonly repositoryCoords: {
    readonly organization: string | null;
    readonly project: string | null;
    readonly repository: string | null;
  };
  /** Whether Azure is set to complete this on its own once its policies pass. */
  readonly autoMergeEnabled: boolean;
}

function trimmed(value: string | null | undefined): string | null {
  const text = value?.trim() ?? "";
  return text.length > 0 ? text : null;
}

function positiveInt(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function normalizeRefName(refName: string): string {
  return refName.trim().replace(/^refs\/heads\//, "");
}

/**
 * Removes Azure DevOps's leading slash from a Git path without trimming
 * significant leading or trailing whitespace in filenames.
 */
function stripLeadingAzureSlash(path: string): string {
  return path.replace(/^\/+/u, "");
}

function nonEmptyRawPath(value: string | null | undefined): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * The picture Azure named, if it is one a browser can fetch on its own. Azure
 * writes a relative path or a `data:` blob as readily as a URL, and only an
 * absolute http one is worth handing the client; the rest draw initials.
 */
function toAvatarUrl(value: string | null | undefined): string | null {
  const raw = trimmed(value);
  if (raw === null) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? raw : null;
  } catch {
    return null;
  }
}

/** A login has to compare against `az account show` / `connectionData`, which reports an email. */
function toActor(
  raw: Schema.Schema.Type<typeof AzureIdentitySchema> | null | undefined,
): PullRequestActor | null {
  const login = trimmed(raw?.uniqueName) ?? trimmed(raw?.displayName);
  // Azure names no bot flag on the identities it hands back.
  return login === null ? null : { login, isBot: false, avatarUrl: toAvatarUrl(raw?.imageUrl) };
}

function toState(raw: Schema.Schema.Type<typeof AzurePullRequestSchema>): PullRequestState {
  switch (raw.status?.trim().toLowerCase()) {
    case "completed":
      return "merged";
    case "abandoned":
      return "closed";
    default:
      return "open";
  }
}

function toMergeability(value: string | null | undefined): PullRequestMergeability {
  switch (value?.trim().toLowerCase()) {
    case "succeeded":
      return "mergeable";
    case "conflicts":
    case "failure":
      return "conflicting";
    default:
      // `queued`, `notSet`, and `rejectedByPolicy` do not indicate a Git merge conflict.
      return "unknown";
  }
}

/**
 * Azure records a reviewer's verdict as a vote: 10 and 5 approve, -5 waits for
 * the author, -10 rejects, and 0 means they have not voted yet.
 */
function toReviewerState(vote: number | null | undefined): PullRequestReviewer["state"] {
  if (vote === undefined || vote === null || vote === 0) {
    return "pending";
  }
  if (vote > 0) {
    return "approved";
  }
  // Both -5 ("wait for author") and -10 ("reject") request changes before merge.
  return "changes-requested";
}

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function organizationFromUrl(value: string | null | undefined): string | null {
  const raw = trimmed(value);
  if (raw === null) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    const hostname = parsed.hostname.toLowerCase();
    if (hostname === "dev.azure.com") {
      const firstSegment = parsed.pathname.split("/").find((segment) => segment.length > 0);
      return firstSegment ? trimmed(safeDecodeSegment(firstSegment)) : null;
    }
    if (hostname.endsWith(".visualstudio.com") && hostname !== "vs-ssh.visualstudio.com") {
      return trimmed(hostname.slice(0, -".visualstudio.com".length));
    }
    return null;
  } catch {
    return null;
  }
}

function organizationBaseFromAnyUrl(value: string | null | undefined): string | null {
  const fromRest = azureDevOpsOrganizationBaseFromRestApiUrl(value);
  if (fromRest !== null) {
    return fromRest;
  }
  const raw = trimmed(value);
  if (raw === null) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") {
      return null;
    }
    const hostname = parsed.hostname.toLowerCase();
    if (hostname === "dev.azure.com") {
      const firstSegment = parsed.pathname.split("/").find((segment) => segment.length > 0);
      return firstSegment ? `${parsed.origin}/${firstSegment}` : null;
    }
    if (hostname.endsWith(".visualstudio.com") && hostname !== "vs-ssh.visualstudio.com") {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

function parseExpectedAzureRepositoryTarget(input: {
  readonly repository: string;
  readonly host?: string;
}): {
  readonly organization: string | null;
  readonly project: string | null;
  readonly repository: string | null;
} {
  const rawSegments = input.repository
    .split("/")
    .map((segment) => safeDecodeSegment(segment).trim())
    .filter((segment) => segment.length > 0);
  const gitIndex = rawSegments.findIndex((segment) => segment.toLowerCase() === "_git");
  const segments = rawSegments.filter((segment) => segment.toLowerCase() !== "_git");
  const host = input.host?.trim().toLowerCase() ?? "";

  if (host.endsWith(".visualstudio.com") && host !== "vs-ssh.visualstudio.com") {
    const hostOrg = trimmed(host.slice(0, -".visualstudio.com".length));
    if (segments.length >= 3) {
      return {
        organization: segments[0] ?? hostOrg,
        project: segments[1] ?? null,
        repository: segments.at(-1) ?? null,
      };
    }
    if (segments.length === 2) {
      return {
        organization: hostOrg,
        project: segments[0] ?? null,
        repository: segments[1] ?? null,
      };
    }
    if (segments.length === 1) {
      return {
        organization: hostOrg,
        project: gitIndex >= 0 ? (segments[0] ?? null) : null,
        repository: segments[0] ?? null,
      };
    }
    return { organization: hostOrg, project: null, repository: null };
  }

  if (gitIndex >= 0) {
    if (rawSegments.length === 4 && gitIndex === 2) {
      return {
        organization: rawSegments[0] ?? null,
        project: rawSegments[1] ?? null,
        repository: rawSegments[3] ?? null,
      };
    }
    if (rawSegments.length === 3 && gitIndex === 1) {
      return {
        organization: rawSegments[0] ?? null,
        project: rawSegments[2] ?? null,
        repository: rawSegments[2] ?? null,
      };
    }
  }

  if (segments.length >= 3) {
    return {
      organization: segments[0] ?? null,
      project: segments[1] ?? null,
      repository: segments.at(-1) ?? null,
    };
  }
  if (segments.length === 2) {
    return {
      organization: null,
      project: segments[0] ?? null,
      repository: segments[1] ?? null,
    };
  }
  return {
    organization: null,
    project: null,
    repository: segments[0] ?? null,
  };
}

export function azureDevOpsTargetHasFullCoordinates(target: {
  readonly repository: string;
  readonly host?: string;
}): boolean {
  const expected = parseExpectedAzureRepositoryTarget(target);
  return (
    expected.organization !== null && expected.project !== null && expected.repository !== null
  );
}

/**
 * Verifies that a pull request returned by `az repos pr show --id <n>` belongs
 * to the requested Azure DevOps repository before exposing or writing comments.
 */
export function azureDevOpsPullRequestMatchesRepository(
  row: Pick<AzureDevOpsPullRequestRow, "repositoryCoords">,
  target: { readonly repository: string; readonly host?: string },
): boolean {
  const expected = parseExpectedAzureRepositoryTarget(target);
  if (expected.repository === null) {
    return false;
  }
  const actualRepo = row.repositoryCoords.repository;
  if (actualRepo === null || actualRepo.toLowerCase() !== expected.repository.toLowerCase()) {
    return false;
  }
  if (expected.project !== null) {
    const actualProject = row.repositoryCoords.project;
    if (actualProject === null || actualProject.toLowerCase() !== expected.project.toLowerCase()) {
      return false;
    }
  }
  if (expected.organization !== null) {
    const actualOrg = row.repositoryCoords.organization;
    if (actualOrg === null || actualOrg.toLowerCase() !== expected.organization.toLowerCase()) {
      return false;
    }
  }
  return true;
}

/**
 * The REST collection a pull request's threads hang from. Built from what Azure
 * returned rather than from the local remote, whose shape differs between the
 * modern, legacy and SSH forms.
 */
function toThreadsUrl(raw: Schema.Schema.Type<typeof AzurePullRequestSchema>): string | null {
  const base = azureDevOpsOrganizationBaseFromRestApiUrl(raw.url);
  const project = trimmed(raw.repository?.project?.name);
  const repository = trimmed(raw.repository?.name);
  if (base === null || project === null || repository === null) {
    return null;
  }
  return `${base}/${encodeURIComponent(project)}/_apis/git/repositories/${encodeURIComponent(
    repository,
  )}/pullRequests/${raw.pullRequestId}/threads`;
}

function toRepositoryApiTarget(
  repo: Schema.Schema.Type<typeof AzureRepositoryRefSchema> | null | undefined,
  fallbackOrgBase: string | null,
  fallbackProject?: string | null,
): AzureDevOpsRepositoryApiTarget | null {
  const organizationBase =
    organizationBaseFromAnyUrl(repo?.url) ??
    organizationBaseFromAnyUrl(repo?.webUrl) ??
    fallbackOrgBase;
  const project =
    trimmed(repo?.project?.id) ?? trimmed(repo?.project?.name) ?? trimmed(fallbackProject);
  const repositoryId = trimmed(repo?.id) ?? trimmed(repo?.name);
  if (organizationBase === null || project === null || repositoryId === null) {
    return null;
  }
  return { organizationBase, project, repositoryId };
}

/**
 * Null when Azure said too little to place the pull request: a row with no
 * browser url and no branch left after its prefix is dropped cannot be rendered
 * or opened, and the wire contract refuses to carry it either.
 */
function toRow(
  raw: Schema.Schema.Type<typeof AzurePullRequestSchema>,
): AzureDevOpsPullRequestRow | null {
  const url = trimmed(
    azureDevOpsPullRequestWebUrl({
      pullRequestId: raw.pullRequestId,
      webLink: raw._links?.web?.href,
      repositoryWebUrl: raw.repository?.webUrl,
      restApiUrl: raw.url,
      projectName: raw.repository?.project?.name,
      repositoryName: raw.repository?.name,
    }),
  );
  const headBranch = trimmed(normalizeRefName(raw.sourceRefName));
  const baseBranch = trimmed(normalizeRefName(raw.targetRefName));
  if (url === null || headBranch === null || baseBranch === null) {
    return null;
  }

  const reviewers = (raw.reviewers ?? []).flatMap(
    (reviewer): ReadonlyArray<PullRequestReviewer> => {
      const actor = toActor(reviewer);
      return actor === null
        ? []
        : [
            {
              // Azure names an identity by an email or a guid, and takes either.
              id: trimmed(reviewer.id) ?? actor.login,
              kind: "user",
              login: actor.login,
              state: toReviewerState(reviewer.vote),
              avatarUrl: actor.avatarUrl,
            },
          ];
    },
  );
  const closedAt = trimmed(raw.closedDate);
  const headSha = trimmed(raw.lastMergeSourceCommit?.commitId);
  const organizationBase =
    organizationBaseFromAnyUrl(raw.url) ??
    organizationBaseFromAnyUrl(raw.repository?.webUrl) ??
    organizationBaseFromAnyUrl(raw._links?.web?.href);
  const repositoryTarget = toRepositoryApiTarget(raw.repository, organizationBase);
  const forkSourceTarget =
    raw.forkSource?.repository != null
      ? toRepositoryApiTarget(
          raw.forkSource.repository,
          organizationBase,
          repositoryTarget?.project ?? null,
        )
      : null;

  return {
    number: raw.pullRequestId,
    title: raw.title,
    url,
    author: toActor(raw.createdBy),
    headBranch,
    baseBranch,
    ...(headSha === null ? {} : { headSha }),
    state: toState(raw),
    isDraft: raw.isDraft === true,
    mergeability: toMergeability(raw.mergeStatus),
    createdAt: raw.creationDate,
    updatedAt: closedAt ?? raw.creationDate,
    closedAt,
    body: raw.description ?? "",
    reviewRequestedLogins: reviewers
      .filter((reviewer) => reviewer.state === "pending")
      .map((reviewer) => reviewer.login),
    reviewers,
    threadsUrl: toThreadsUrl(raw),
    organizationBase,
    repositoryTarget,
    forkSourceTarget,
    repositoryCoords: {
      organization:
        organizationFromUrl(organizationBase) ??
        organizationFromUrl(raw.repository?.webUrl) ??
        organizationFromUrl(raw._links?.web?.href),
      project: trimmed(raw.repository?.project?.name),
      repository: trimmed(raw.repository?.name),
    },
    autoMergeEnabled: (raw.autoCompleteSetBy ?? null) !== null,
  };
}

const decodeUnknownList = decodeJsonResult(Schema.Array(Schema.Unknown));
const decodePullRequestEntry = Schema.decodeUnknownExit(AzurePullRequestSchema);
const decodePullRequest = decodeJsonResult(AzurePullRequestSchema);
const decodeThreadPage = decodeJsonResult(AzureThreadPageSchema);
const decodeThreadEntry = Schema.decodeUnknownExit(AzureThreadSchema);
const decodeSingleThread = decodeJsonResult(AzureThreadSchema);
const decodeViewer = decodeJsonResult(AzureViewerSchema);
const decodeConnectionData = decodeJsonResult(AzureConnectionDataSchema);
const decodeRepository = decodeJsonResult(AzureRepositorySchema);
const decodeIterationsPage = decodeJsonResult(AzureIterationsPageSchema);
const decodeIterationEntry = Schema.decodeUnknownExit(AzureIterationSchema);
const decodeIterationChangesPage = decodeJsonResult(AzureIterationChangesPageSchema);
const decodeIterationChangeEntry = Schema.decodeUnknownExit(AzureIterationChangeEntrySchema);
const decodeItemsBatchResponse = decodeJsonResult(AzureItemsBatchResponseSchema);
const decodeItemsBatchItem = Schema.decodeUnknownExit(AzureItemsBatchItemSchema);
const decodeCommitsPage = decodeJsonResult(AzureCommitsPageSchema);
const decodeCommitEntry = Schema.decodeUnknownExit(AzureCommitSchema);

/** Malformed entries are skipped rather than failing the batch. */
export function decodeAzureDevOpsPullRequestListJson(
  raw: string,
): Result.Result<ReadonlyArray<AzureDevOpsPullRequestRow>, DecodeFailure> {
  const payload = decodeUnknownList(raw);
  if (!Result.isSuccess(payload)) {
    return Result.fail(payload.failure);
  }
  const rows: AzureDevOpsPullRequestRow[] = [];
  for (const entry of payload.success) {
    const decoded = decodePullRequestEntry(entry);
    if (Exit.isFailure(decoded)) {
      continue;
    }
    const row = toRow(decoded.value);
    if (row !== null) {
      rows.push(row);
    }
  }
  return Result.succeed(rows);
}

/** Null carries "Azure answered, but with too little to use". */
export function decodeAzureDevOpsPullRequestJson(
  raw: string,
): Result.Result<AzureDevOpsPullRequestRow | null, DecodeFailure> {
  const payload = decodePullRequest(raw);
  return Result.isSuccess(payload)
    ? Result.succeed(toRow(payload.success))
    : Result.fail(payload.failure);
}

/** `az account show --query user` reports the viewer, whose name is an email. */
export function decodeAzureDevOpsViewerJson(
  raw: string,
): Result.Result<string | null, DecodeFailure> {
  const payload = decodeViewer(raw);
  return Result.isSuccess(payload)
    ? Result.succeed(trimmed(payload.success.user?.name))
    : Result.fail(payload.failure);
}

/**
 * Extracts the authenticated viewer identity from `_apis/connectionData` for
 * PAT-authenticated sessions (`az devops login` or `AZURE_DEVOPS_EXT_PAT`)
 * where `az account show` is unavailable.
 */
export function decodeAzureDevOpsConnectionDataViewerJson(
  raw: string,
): Result.Result<string | null, DecodeFailure> {
  const payload = decodeConnectionData(raw);
  if (!Result.isSuccess(payload)) {
    return Result.fail(payload.failure);
  }
  const user = payload.success.authenticatedUser;
  const accountProp = user?.properties?.Account;
  const account =
    typeof accountProp === "string" ? trimmed(accountProp) : trimmed(accountProp?.$value);
  return Result.succeed(
    account ?? trimmed(user?.customDisplayName) ?? trimmed(user?.providerDisplayName),
  );
}

export function decodeAzureDevOpsRepositoryJson(
  raw: string,
): Result.Result<string | null, DecodeFailure> {
  const payload = decodeRepository(raw);
  return Result.isSuccess(payload)
    ? Result.succeed(trimmed(normalizeRefName(payload.success.defaultBranch ?? "")))
    : Result.fail(payload.failure);
}

/**
 * Resolves the full `org/project/repo` coordinates from `az repos show --detect true`
 * when a legacy project identity only recorded the bare repository name.
 */
export function decodeAzureDevOpsRepositoryIdentityJson(raw: string): Result.Result<
  {
    readonly organization: string | null;
    readonly project: string | null;
    readonly repository: string | null;
  },
  DecodeFailure
> {
  const payload = decodeRepository(raw);
  if (!Result.isSuccess(payload)) {
    return Result.fail(payload.failure);
  }
  const repo = payload.success;
  const orgBase = azureDevOpsOrganizationBaseFromRestApiUrl(repo.url);
  return Result.succeed({
    organization: organizationFromUrl(orgBase) ?? organizationFromUrl(repo.webUrl),
    project: trimmed(repo.project?.name),
    repository: trimmed(repo.name),
  });
}

export function decodeAzureDevOpsIterationsJson(
  raw: string,
): Result.Result<ReadonlyArray<AzureDevOpsPullRequestIteration>, DecodeFailure> {
  const payload = decodeIterationsPage(raw);
  if (!Result.isSuccess(payload)) {
    return Result.fail(payload.failure);
  }
  const iterations: AzureDevOpsPullRequestIteration[] = [];
  for (const entry of payload.success.value) {
    const decoded = decodeIterationEntry(entry);
    if (Exit.isFailure(decoded)) {
      continue;
    }
    const id = positiveInt(decoded.value.id);
    if (id === null) {
      continue;
    }
    iterations.push({
      id,
      sourceCommitId: trimmed(decoded.value.sourceRefCommit?.commitId),
      targetCommitId: trimmed(decoded.value.targetRefCommit?.commitId),
      commonCommitId: trimmed(decoded.value.commonRefCommit?.commitId),
    });
  }
  return Result.succeed(iterations.toSorted((left, right) => left.id - right.id));
}

function parseChangeTypeFlags(changeType: string | number | null | undefined): {
  readonly add: boolean;
  readonly edit: boolean;
  readonly rename: boolean;
  readonly delete: boolean;
  readonly sourceRename: boolean;
} {
  if (typeof changeType === "number") {
    return {
      add: (changeType & 1) !== 0,
      edit: (changeType & 2) !== 0,
      rename: (changeType & 8) !== 0,
      delete: (changeType & 16) !== 0,
      sourceRename: (changeType & 1024) !== 0,
    };
  }
  const tokens = new Set(
    (changeType ?? "")
      .split(",")
      .map((token) => token.trim().toLowerCase())
      .filter((token) => token.length > 0),
  );
  return {
    add: tokens.has("add"),
    edit: tokens.has("edit") || tokens.has("encoding"),
    rename: tokens.has("rename"),
    delete: tokens.has("delete"),
    sourceRename: tokens.has("sourcerename"),
  };
}

function isFolderItem(
  item: NonNullable<Schema.Schema.Type<typeof AzureIterationChangeEntrySchema>["item"]>,
): boolean {
  if (item.isFolder === true) {
    return true;
  }
  if (typeof item.gitObjectType === "number") {
    // Azure DevOps GitObjectType enum: Tree = 2.
    return item.gitObjectType === 2;
  }
  return item.gitObjectType?.trim().toLowerCase() === "tree";
}

function validBlobSha(value: string | null | undefined): string | null {
  const candidate = trimmed(value);
  return isValidGitBlobSha(candidate) ? candidate.toLowerCase() : null;
}

export function decodeAzureDevOpsIterationChangesJson(
  raw: string,
): Result.Result<AzureDevOpsIterationChangesPage, DecodeFailure> {
  const payload = decodeIterationChangesPage(raw);
  if (!Result.isSuccess(payload)) {
    return Result.fail(payload.failure);
  }
  const changes: AzureDevOpsIterationChange[] = [];
  for (const entry of payload.success.changeEntries ?? []) {
    const decoded = decodeIterationChangeEntry(entry);
    if (Exit.isFailure(decoded)) {
      continue;
    }
    const row = decoded.value;
    const item = row.item;
    if (!item || isFolderItem(item)) {
      continue;
    }
    const flags = parseChangeTypeFlags(row.changeType);
    // Azure DevOps emits a companion `delete, sourceRename` entry alongside
    // every `rename` entry; skip it so renames are not double-counted as deletes.
    if (flags.sourceRename) {
      continue;
    }
    const rawPath = nonEmptyRawPath(item.path);
    if (rawPath === null) {
      continue;
    }
    const path = stripLeadingAzureSlash(rawPath);
    if (path.length === 0) {
      continue;
    }
    const rawOriginalPath = nonEmptyRawPath(row.originalPath) ?? nonEmptyRawPath(item.originalPath);
    const originalPath = rawOriginalPath === null ? null : stripLeadingAzureSlash(rawOriginalPath);
    const objectId = validBlobSha(item.objectId);
    const originalObjectId = validBlobSha(item.originalObjectId);
    const changeTrackingId = positiveInt(row.changeTrackingId);

    if (flags.rename) {
      changes.push({
        kind: "rename",
        path,
        oldPath: originalPath && originalPath.length > 0 ? originalPath : path,
        oldObjectId: originalObjectId,
        newObjectId: objectId,
        azurePath: rawPath.startsWith("/") ? rawPath : `/${path}`,
        changeTrackingId,
      });
      continue;
    }
    if (flags.delete && !flags.add) {
      changes.push({
        kind: "delete",
        path,
        oldPath: path,
        oldObjectId: originalObjectId ?? objectId,
        newObjectId: null,
        azurePath: rawPath.startsWith("/") ? rawPath : `/${path}`,
        changeTrackingId,
      });
      continue;
    }
    if (flags.add && !flags.delete) {
      changes.push({
        kind: "add",
        path,
        oldPath: path,
        oldObjectId: null,
        newObjectId: objectId,
        azurePath: rawPath.startsWith("/") ? rawPath : `/${path}`,
        changeTrackingId,
      });
      continue;
    }
    changes.push({
      kind: "edit",
      path,
      oldPath: originalPath && originalPath.length > 0 ? originalPath : path,
      oldObjectId: originalObjectId,
      newObjectId: objectId,
      azurePath: rawPath.startsWith("/") ? rawPath : `/${path}`,
      changeTrackingId,
    });
  }

  return Result.succeed({
    changes,
    nextTop: positiveInt(payload.success.nextTop) ?? 0,
    nextSkip: positiveInt(payload.success.nextSkip) ?? 0,
  });
}

export function decodeAzureDevOpsItemsBatchJson(
  raw: string,
): Result.Result<ReadonlyMap<string, string>, DecodeFailure> {
  const payload = decodeItemsBatchResponse(raw);
  if (!Result.isSuccess(payload)) {
    return Result.fail(payload.failure);
  }
  const objectIdsByPath = new Map<string, string>();
  for (const group of payload.success.value) {
    for (const entry of group) {
      const decoded = decodeItemsBatchItem(entry);
      if (Exit.isFailure(decoded)) {
        continue;
      }
      const rawPath = nonEmptyRawPath(decoded.value.path);
      const objectId = validBlobSha(decoded.value.objectId);
      if (rawPath === null || objectId === null) {
        continue;
      }
      const normalized = stripLeadingAzureSlash(rawPath);
      if (normalized.length > 0 && !objectIdsByPath.has(normalized)) {
        objectIdsByPath.set(normalized, objectId);
      }
    }
  }
  return Result.succeed(objectIdsByPath);
}

export function decodeAzureDevOpsCommitsJson(
  raw: string,
): Result.Result<ReadonlyArray<PullRequestCommit>, DecodeFailure> {
  const payload = decodeCommitsPage(raw);
  if (!Result.isSuccess(payload)) {
    return Result.fail(payload.failure);
  }
  const commits: PullRequestCommit[] = [];
  for (const entry of payload.success.value) {
    const decoded = decodeCommitEntry(entry);
    if (Exit.isFailure(decoded)) {
      continue;
    }
    const row = decoded.value;
    const committedDate = trimmed(row.committer?.date) ?? trimmed(row.author?.date);
    if (committedDate === null) {
      continue;
    }
    const messageHeadline =
      (row.comment ?? "")
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? "";
    const authorLogin =
      trimmed(row.author?.email) ??
      trimmed(row.author?.name) ??
      trimmed(row.committer?.email) ??
      trimmed(row.committer?.name);
    commits.push({
      oid: row.commitId,
      messageHeadline,
      committedDate,
      authorLogin,
    });
  }
  // Azure DevOps lists pull request commits newest first; the timeline reads oldest first.
  return Result.succeed(commits.toReversed());
}

function isSystemComment(
  commentType: Schema.Schema.Type<typeof AzureThreadCommentSchema>["commentType"],
): boolean {
  if (typeof commentType === "number") {
    return commentType === 3;
  }
  return commentType?.trim().toLowerCase() === "system";
}

function isResolvedThreadStatus(status: string | number | null | undefined): boolean {
  if (typeof status === "number") {
    // 2=fixed, 3=wontFix, 4=closed, 5=byDesign
    return status === 2 || status === 3 || status === 4 || status === 5;
  }
  switch (status?.trim().toLowerCase()) {
    case "fixed":
    case "wontfix":
    case "closed":
    case "bydesign":
      return true;
    default:
      return false;
  }
}

function resolveThreadAnchor(thread: Schema.Schema.Type<typeof AzureThreadSchema>): {
  readonly side: PullRequestDiffSide;
  readonly line: number | null;
  readonly isOutdated: boolean;
} {
  const context = thread.threadContext;
  const rightLine = positiveInt(context?.rightFileEnd?.line ?? context?.rightFileStart?.line);
  if (rightLine !== null) {
    return { side: "right", line: rightLine, isOutdated: false };
  }
  const leftLine = positiveInt(context?.leftFileEnd?.line ?? context?.leftFileStart?.line);
  if (leftLine !== null) {
    return { side: "left", line: leftLine, isOutdated: false };
  }
  const tracking = thread.pullRequestThreadContext?.trackingCriteria;
  const origRight = positiveInt(
    tracking?.origRightFileEnd?.line ?? tracking?.origRightFileStart?.line,
  );
  const origLeft = positiveInt(
    tracking?.origLeftFileEnd?.line ?? tracking?.origLeftFileStart?.line,
  );
  if (origRight !== null || origLeft !== null) {
    return {
      side: origLeft !== null && origRight === null ? "left" : "right",
      line: null,
      isOutdated: true,
    };
  }
  // File-level thread with no line anchor.
  return { side: "right", line: null, isOutdated: false };
}

/**
 * Splits Azure DevOps pull request threads into general conversation comments
 * (threads with no file anchor) and inline code review threads (threads with a
 * file path). System notes and deleted comments are omitted from both.
 */
export function partitionAzureDevOpsThreadsJson(
  raw: string,
  viewer: string | null,
): Result.Result<
  {
    readonly comments: ReadonlyArray<PullRequestComment>;
    readonly reviewThreads: ReadonlyArray<PullRequestReviewThread>;
  },
  DecodeFailure
> {
  const payload = decodeThreadPage(raw);
  if (!Result.isSuccess(payload)) {
    return Result.fail(payload.failure);
  }
  const viewerLogin = viewer?.toLowerCase() ?? null;
  const comments: PullRequestComment[] = [];
  const reviewThreads: PullRequestReviewThread[] = [];

  for (const entry of payload.success.value) {
    const decoded = decodeThreadEntry(entry);
    if (Exit.isFailure(decoded)) {
      continue;
    }
    const thread = decoded.value;
    if (thread.isDeleted === true || thread.id <= 0) {
      continue;
    }

    const threadComments: PullRequestThreadComment[] = [];
    for (const comment of thread.comments ?? []) {
      const publishedDate = trimmed(comment.publishedDate);
      if (
        comment.isDeleted === true ||
        isSystemComment(comment.commentType) ||
        (comment.content ?? "").trim().length === 0 ||
        publishedDate === null
      ) {
        continue;
      }
      const author = toActor(comment.author);
      threadComments.push({
        id: `${thread.id}:${comment.id ?? 0}`,
        author,
        body: comment.content ?? "",
        createdAt: publishedDate,
        url: null,
        // Azure DevOps has no reaction on a pull request comment.
        reactions: [],
        viewerIsAuthor: viewerLogin !== null && author?.login.toLowerCase() === viewerLogin,
      });
    }

    if (threadComments.length === 0) {
      continue;
    }

    const rawFilePath = nonEmptyRawPath(thread.threadContext?.filePath);
    const normalizedPath = rawFilePath === null ? "" : stripLeadingAzureSlash(rawFilePath);
    if (normalizedPath.trim().length > 0) {
      const sortedComments = threadComments.toSorted((left, right) =>
        left.createdAt.localeCompare(right.createdAt),
      );
      const anchor = resolveThreadAnchor(thread);
      reviewThreads.push({
        id: String(thread.id),
        path: normalizedPath,
        line: anchor.line,
        side: anchor.side,
        isResolved: isResolvedThreadStatus(thread.status),
        isOutdated: anchor.isOutdated,
        comments: sortedComments,
      });
      continue;
    }

    for (const comment of threadComments) {
      comments.push({
        id: comment.id,
        kind: "issue-comment",
        author: comment.author,
        body: comment.body,
        createdAt: comment.createdAt,
        url: comment.url,
        reviewState: null,
        reactions: comment.reactions,
        viewerIsAuthor: comment.viewerIsAuthor,
      });
    }
  }

  return Result.succeed({
    comments: comments.toSorted((left, right) => left.createdAt.localeCompare(right.createdAt)),
    reviewThreads: reviewThreads.toSorted((left, right) =>
      (left.comments[0]?.createdAt ?? "").localeCompare(right.comments[0]?.createdAt ?? ""),
    ),
  });
}

/**
 * Resolves the root comment ID of an Azure DevOps thread so replies attach to
 * the real existing parent comment even when comment `1` was deleted or absent.
 */
export function decodeAzureDevOpsThreadRootCommentIdJson(
  raw: string,
): Result.Result<number, DecodeFailure> {
  const payload = decodeSingleThread(raw);
  if (!Result.isSuccess(payload)) {
    return Result.fail(payload.failure);
  }
  const list = payload.success.comments ?? [];
  const activeRoot = list.find(
    (comment) =>
      comment.isDeleted !== true &&
      !isSystemComment(comment.commentType) &&
      (comment.parentCommentId === undefined ||
        comment.parentCommentId === null ||
        comment.parentCommentId === 0) &&
      positiveInt(comment.id) !== null,
  );
  if (activeRoot && positiveInt(activeRoot.id) !== null) {
    return Result.succeed(activeRoot.id!);
  }
  const firstActive = list.find(
    (comment) => comment.isDeleted !== true && positiveInt(comment.id) !== null,
  );
  if (firstActive && positiveInt(firstActive.id) !== null) {
    return Result.succeed(firstActive.id!);
  }
  const firstAny = list.find((comment) => positiveInt(comment.id) !== null);
  return Result.succeed(firstAny?.id ?? 0);
}

export function buildAzureDevOpsConversationThreadBody(content: string) {
  return {
    comments: [
      {
        parentCommentId: 0,
        content,
        commentType: 1,
      },
    ],
    status: 1,
  };
}

export function buildAzureDevOpsInlineReviewThreadBody(input: {
  readonly content: string;
  readonly filePath: string;
  readonly side: PullRequestDiffSide;
  readonly line: number;
  readonly changeTrackingId: number;
  readonly iterationId: number;
}) {
  const azurePath = input.filePath.startsWith("/") ? input.filePath : `/${input.filePath}`;
  const position = { line: input.line, offset: 1 };
  return {
    comments: [
      {
        parentCommentId: 0,
        content: input.content,
        commentType: 1,
      },
    ],
    status: 1,
    threadContext: {
      filePath: azurePath,
      ...(input.side === "left"
        ? { leftFileStart: position, leftFileEnd: position }
        : { rightFileStart: position, rightFileEnd: position }),
    },
    pullRequestThreadContext: {
      changeTrackingId: input.changeTrackingId,
      // Setting firstComparingIteration === secondComparingIteration anchors
      // the comment to the common-base diff of that iteration.
      iterationContext: {
        firstComparingIteration: input.iterationId,
        secondComparingIteration: input.iterationId,
      },
    },
  };
}

export function buildAzureDevOpsThreadReplyBody(content: string, parentCommentId: number) {
  return {
    parentCommentId,
    content,
    commentType: 1,
  };
}

export function buildAzureDevOpsThreadResolutionBody(resolved: boolean) {
  return {
    status: resolved ? "fixed" : "active",
  };
}

export function buildAzureDevOpsItemsBatchBody(paths: ReadonlyArray<string>, commitId: string) {
  return {
    includeContentMetadata: false,
    includeLinks: false,
    latestProcessedChange: false,
    itemDescriptors: paths.map((path) => ({
      path: path.startsWith("/") ? path : `/${path}`,
      recursionLevel: "none",
      version: commitId,
      versionType: "commit",
      versionOptions: "none",
    })),
  };
}
