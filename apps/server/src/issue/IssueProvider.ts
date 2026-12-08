import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  SourceControlProviderKind,
  type IssueActor,
  type IssueBodyFormat,
  type IssueCandidates,
  type IssueCapabilities,
  type IssueComment,
  type IssueCommentResult,
  type IssueCommentsPage,
  type IssueCreateResult,
  type IssueHostAvailability,
  type IssueLabel,
  type IssueLinkedPullRequest,
  type IssueReaction,
  type IssueReactionContent,
  type IssueScope,
  type IssueSetStateResult,
  type IssueSort,
  type IssueState,
  type IssueStateReason,
  type IssueWriteAccess,
} from "@threadlines/contracts";

export class IssueProviderError extends Schema.TaggedError<IssueProviderError>()(
  "IssueProviderError",
  {
    provider: SourceControlProviderKind,
    operation: Schema.String,
    reason: Schema.Literals([
      "missing-tool",
      "unauthenticated",
      "rate-limited",
      "not-found",
      "unsupported",
      "failed",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.provider} failed in ${this.operation}: ${this.detail}`;
  }
}

/** One Git repository belonging to an issue container, before workspace matching. */
export interface ProviderIssueRepositoryTarget {
  readonly repository: string;
  readonly httpsUrl: string | null;
  readonly sshUrl: string | null;
}

/** One authenticated or unauthenticated account/host discovered for a provider. */
export interface DiscoveredIssueAccount {
  readonly provider: SourceControlProviderKind;
  readonly host: string;
  readonly account: string | null;
  readonly status: IssueHostAvailability;
  readonly detail: string | null;
}

/** One writable/maintained repository or Azure DevOps project discovered for an account. */
export interface DiscoveredIssueContainer {
  readonly provider: SourceControlProviderKind;
  readonly host: string;
  readonly container: string;
  readonly account?: string;
  readonly label: string;
  readonly openIssueCount: number | null;
  readonly viewerWriteAccess: IssueWriteAccess;
  readonly repositories: ReadonlyArray<ProviderIssueRepositoryTarget>;
}

/** One issue row produced by a provider before workspace project enrichment. */
export interface ProviderIssueItem {
  readonly provider: SourceControlProviderKind;
  readonly host: string;
  readonly container: string;
  readonly account?: string;
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly state: IssueState;
  readonly stateReason: IssueStateReason | null;
  readonly hostState?: string;
  readonly workItemType?: string;
  readonly author: IssueActor | null;
  readonly assignees: ReadonlyArray<IssueActor>;
  readonly labels: ReadonlyArray<IssueLabel>;
  readonly commentCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedAt: string | null;
  readonly viewerIsAuthor: boolean;
  readonly viewerIsAssigned: boolean;
  readonly viewerWriteAccess: IssueWriteAccess;
  readonly repositories: ReadonlyArray<ProviderIssueRepositoryTarget>;
}

export interface ProviderIssueDetail extends ProviderIssueItem {
  readonly body: string;
  readonly bodyFormat: IssueBodyFormat;
  readonly canWrite: boolean;
  readonly canManage: boolean;
  readonly canComment: boolean;
  readonly linkedPullRequests: ReadonlyArray<IssueLinkedPullRequest>;
  readonly reactions: ReadonlyArray<IssueReaction>;
  readonly comments: ReadonlyArray<IssueComment>;
  readonly commentsHasMore: boolean;
  readonly commentsNextCursor: string | null;
}

export interface ProviderIssuePageError {
  readonly container: string | null;
  readonly reason: IssueProviderError["reason"];
  readonly detail: string;
}

export interface ProviderIssuePage {
  readonly items: ReadonlyArray<ProviderIssueItem>;
  /** Opaque provider-owned cursor for the next page, or null when exhausted. */
  readonly nextCursor: string | null;
  /** Non-fatal partial failures from individual orgs/repos/shards in this step. */
  readonly errors?: ReadonlyArray<ProviderIssuePageError>;
}

export interface ProviderIssueContext {
  readonly cwd: string;
  readonly host: string;
  readonly account?: string;
}

export interface ProviderIssueContainerContext extends ProviderIssueContext {
  readonly container: string;
}

export interface ProviderIssueItemContext extends ProviderIssueContainerContext {
  readonly number: number;
}

export interface ProviderIssueListInput extends ProviderIssueContext {
  readonly scope: IssueScope;
  readonly state: IssueState;
  /** Maintained containers discovered for this `(host, account)`, used when `scope === "maintained"`. */
  readonly maintainedContainers?: ReadonlyArray<DiscoveredIssueContainer>;
  /**
   * Container names (e.g. local workspace repos) that open maintained queries
   * must still read even if cached `openIssueCount` was 0, so a newly opened
   * issue shows up both in workspace activity checks and when opening Issues.
   */
  readonly alwaysIncludeContainers?: ReadonlyArray<string>;
  readonly container?: string;
  readonly query?: string;
  readonly labels?: ReadonlyArray<string>;
  readonly assignee?: string;
  readonly author?: string;
  readonly sort: IssueSort;
  readonly limit: number;
  readonly cursor?: string | null;
}

export interface IssueProviderApi {
  readonly kind: SourceControlProviderKind;
  readonly capabilities: IssueCapabilities;

  readonly discoverAccounts: (input: {
    readonly cwd: string;
    readonly workspaceHosts: ReadonlyArray<string>;
  }) => Effect.Effect<ReadonlyArray<DiscoveredIssueAccount>, IssueProviderError>;

  readonly discoverMaintainedContainers: (
    input: ProviderIssueContext & {
      readonly workspaceContainers: ReadonlyArray<string>;
    },
  ) => Effect.Effect<ReadonlyArray<DiscoveredIssueContainer>, IssueProviderError>;

  readonly listIssues: (
    input: ProviderIssueListInput,
  ) => Effect.Effect<ProviderIssuePage, IssueProviderError>;

  readonly getIssue: (
    input: ProviderIssueItemContext,
  ) => Effect.Effect<ProviderIssueDetail, IssueProviderError>;

  readonly listComments: (
    input: ProviderIssueItemContext & {
      readonly cursor?: string;
      readonly limit: number;
    },
  ) => Effect.Effect<IssueCommentsPage, IssueProviderError>;

  readonly listCandidates: (
    input: ProviderIssueContainerContext & {
      readonly query?: string;
    },
  ) => Effect.Effect<IssueCandidates, IssueProviderError>;

  readonly createIssue: (
    input: ProviderIssueContainerContext & {
      readonly title: string;
      readonly body?: string;
      readonly labels?: ReadonlyArray<string>;
      readonly assignees?: ReadonlyArray<string>;
      readonly workItemType?: string;
    },
  ) => Effect.Effect<IssueCreateResult, IssueProviderError>;

  readonly comment: (
    input: ProviderIssueItemContext & {
      readonly body: string;
    },
  ) => Effect.Effect<IssueCommentResult, IssueProviderError>;

  readonly updateIssue: (
    input: ProviderIssueItemContext & {
      readonly title?: string;
      readonly body?: string;
      readonly bodyFormat?: IssueBodyFormat;
      readonly labels?: ReadonlyArray<string>;
      readonly assignees?: ReadonlyArray<string>;
    },
  ) => Effect.Effect<void, IssueProviderError>;

  readonly updateComment: (
    input: ProviderIssueItemContext & {
      readonly commentId: string;
      readonly body: string;
      readonly bodyFormat?: IssueBodyFormat;
    },
  ) => Effect.Effect<void, IssueProviderError>;

  readonly setState: (
    input: ProviderIssueItemContext & {
      readonly state: IssueState;
      readonly stateReason?: IssueStateReason | null;
    },
  ) => Effect.Effect<IssueSetStateResult, IssueProviderError>;

  readonly setReaction: (
    input: ProviderIssueItemContext & {
      readonly subjectId?: string;
      readonly content: IssueReactionContent;
      readonly reacted: boolean;
    },
  ) => Effect.Effect<void, IssueProviderError>;

  readonly invalidateAuthCaches?: Effect.Effect<void>;
}

export interface IssueProviderRegistryShape {
  readonly get: (kind: SourceControlProviderKind) => IssueProviderApi | null;
  readonly all: ReadonlyArray<IssueProviderApi>;
  readonly invalidateAuthCaches: Effect.Effect<void>;
}

export class IssueProviderRegistry extends Context.Service<
  IssueProviderRegistry,
  IssueProviderRegistryShape
>()("threadlines/issue/IssueProviderRegistry") {}

export function fromIssueProviders(
  providers: ReadonlyArray<IssueProviderApi>,
): IssueProviderRegistryShape {
  const byKind = new Map(providers.map((provider) => [provider.kind, provider]));
  return {
    get: (kind) => byKind.get(kind) ?? null,
    all: providers,
    invalidateAuthCaches: Effect.forEach(
      providers,
      (provider) => provider.invalidateAuthCaches ?? Effect.void,
      { concurrency: "unbounded", discard: true },
    ),
  };
}
