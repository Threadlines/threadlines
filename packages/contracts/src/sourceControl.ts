import * as Schema from "effect/Schema";
import { IsoDateTime, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { VcsDriverKind } from "./vcs.ts";

export const SourceControlProviderKind = Schema.Literals([
  "github",
  "gitlab",
  "azure-devops",
  "bitbucket",
  "gitea",
  "unknown",
]);
export type SourceControlProviderKind = typeof SourceControlProviderKind.Type;

export const SourceControlProviderInfo = Schema.Struct({
  kind: SourceControlProviderKind,
  name: TrimmedNonEmptyString,
  baseUrl: Schema.String,
});
export type SourceControlProviderInfo = typeof SourceControlProviderInfo.Type;

export const ChangeRequestState = Schema.Literals(["open", "closed", "merged"]);
export type ChangeRequestState = typeof ChangeRequestState.Type;

export const ChangeRequest = Schema.Struct({
  provider: SourceControlProviderKind,
  number: PositiveInt,
  title: TrimmedNonEmptyString,
  url: Schema.String,
  baseRefName: TrimmedNonEmptyString,
  headRefName: TrimmedNonEmptyString,
  state: ChangeRequestState,
  updatedAt: Schema.Option(Schema.DateTimeUtc),
  /** Auto-merge is enabled or the PR is in the merge queue; absent where the host does not say. */
  autoMergeEnabled: Schema.optional(Schema.Boolean),
  isCrossRepository: Schema.optional(Schema.Boolean),
  headRepositoryNameWithOwner: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  headRepositoryOwnerLogin: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
});
export type ChangeRequest = typeof ChangeRequest.Type;

export const SourceControlRepositoryCloneUrls = Schema.Struct({
  nameWithOwner: TrimmedNonEmptyString,
  url: TrimmedNonEmptyString,
  sshUrl: TrimmedNonEmptyString,
  defaultBranch: Schema.optional(TrimmedNonEmptyString),
});
export type SourceControlRepositoryCloneUrls = typeof SourceControlRepositoryCloneUrls.Type;

export const SourceControlRepositoryVisibility = Schema.Literals(["private", "public", "internal"]);
export type SourceControlRepositoryVisibility = typeof SourceControlRepositoryVisibility.Type;

export const SourceControlCloneProtocol = Schema.Literals(["auto", "ssh", "https"]);
export type SourceControlCloneProtocol = typeof SourceControlCloneProtocol.Type;

export const SourceControlRepositoryInfo = Schema.Struct({
  provider: SourceControlProviderKind,
  nameWithOwner: TrimmedNonEmptyString,
  url: TrimmedNonEmptyString,
  sshUrl: TrimmedNonEmptyString,
});
export type SourceControlRepositoryInfo = typeof SourceControlRepositoryInfo.Type;

export const SourceControlRepositoryLookupInput = Schema.Struct({
  provider: SourceControlProviderKind,
  repository: TrimmedNonEmptyString,
  /** Optional canonical host (e.g. `gitlab.acme.internal`) so self-hosted lookups never hit the default instance. */
  host: Schema.optional(TrimmedNonEmptyString),
  cwd: Schema.optional(TrimmedNonEmptyString),
});
export type SourceControlRepositoryLookupInput = typeof SourceControlRepositoryLookupInput.Type;

export const SourceControlListRepositoriesInput = Schema.Struct({
  provider: SourceControlProviderKind,
  /** Optional canonical host (e.g. `gitlab.acme.internal`) for multi-host providers. */
  host: Schema.optional(TrimmedNonEmptyString),
  cwd: Schema.optional(TrimmedNonEmptyString),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(100))),
});
export type SourceControlListRepositoriesInput = typeof SourceControlListRepositoriesInput.Type;

export const SourceControlListRepositoriesResult = Schema.Struct({
  repositories: Schema.Array(SourceControlRepositoryInfo),
});
export type SourceControlListRepositoriesResult = typeof SourceControlListRepositoriesResult.Type;

export const SourceControlCloneRepositoryInput = Schema.Struct({
  provider: Schema.optional(SourceControlProviderKind),
  repository: Schema.optional(TrimmedNonEmptyString),
  /** Optional canonical host when cloning by `provider + repository`. */
  host: Schema.optional(TrimmedNonEmptyString),
  remoteUrl: Schema.optional(TrimmedNonEmptyString),
  destinationPath: TrimmedNonEmptyString,
  protocol: Schema.optional(SourceControlCloneProtocol),
});
export type SourceControlCloneRepositoryInput = typeof SourceControlCloneRepositoryInput.Type;

export const SourceControlCloneRepositoryResult = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  remoteUrl: TrimmedNonEmptyString,
  repository: Schema.NullOr(SourceControlRepositoryInfo),
});
export type SourceControlCloneRepositoryResult = typeof SourceControlCloneRepositoryResult.Type;

export const SourceControlPublishRepositoryInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  provider: SourceControlProviderKind,
  /** Optional target host (e.g. `codeberg.org` or `git.company.internal:8443`) for multi-host providers. */
  host: Schema.optional(TrimmedNonEmptyString),
  repository: TrimmedNonEmptyString,
  visibility: SourceControlRepositoryVisibility,
  description: Schema.optional(TrimmedNonEmptyString),
  team: Schema.optional(TrimmedNonEmptyString),
  remoteName: Schema.optional(TrimmedNonEmptyString),
  protocol: Schema.optional(SourceControlCloneProtocol),
});
export type SourceControlPublishRepositoryInput = typeof SourceControlPublishRepositoryInput.Type;

export const SourceControlPublishStatus = Schema.Literals(["pushed", "remote_added"]);
export type SourceControlPublishStatus = typeof SourceControlPublishStatus.Type;

export const SourceControlPublishRepositoryResult = Schema.Struct({
  repository: SourceControlRepositoryInfo,
  remoteName: TrimmedNonEmptyString,
  remoteUrl: TrimmedNonEmptyString,
  branch: TrimmedNonEmptyString,
  upstreamBranch: Schema.optional(TrimmedNonEmptyString),
  status: SourceControlPublishStatus,
});
export type SourceControlPublishRepositoryResult = typeof SourceControlPublishRepositoryResult.Type;

export const SourceControlDiscoveryStatus = Schema.Literals(["available", "missing"]);
export type SourceControlDiscoveryStatus = typeof SourceControlDiscoveryStatus.Type;

export const SourceControlProviderAuthStatus = Schema.Literals([
  "authenticated",
  "unauthenticated",
  "unknown",
]);
export type SourceControlProviderAuthStatus = typeof SourceControlProviderAuthStatus.Type;

export const SourceControlProviderAuthSource = Schema.Literals(["cli", "saved", "env"]);
export type SourceControlProviderAuthSource = typeof SourceControlProviderAuthSource.Type;

export const BitbucketCredentialAuthType = Schema.Literals(["api-token", "access-token"]);
export type BitbucketCredentialAuthType = typeof BitbucketCredentialAuthType.Type;

export const AzureDevOpsAuthMode = Schema.Literals(["entra", "pat"]);
export type AzureDevOpsAuthMode = typeof AzureDevOpsAuthMode.Type;

export const SourceControlProviderAccount = Schema.Struct({
  host: TrimmedNonEmptyString,
  account: Schema.Option(TrimmedNonEmptyString),
  status: SourceControlProviderAuthStatus,
  active: Schema.optional(Schema.Boolean),
  preferredProtocol: Schema.optional(SourceControlCloneProtocol),
  source: Schema.optional(SourceControlProviderAuthSource),
  authType: Schema.optional(BitbucketCredentialAuthType),
  organization: Schema.optional(TrimmedNonEmptyString),
  azureAuthMode: Schema.optional(AzureDevOpsAuthMode),
  detail: Schema.Option(TrimmedNonEmptyString),
});
export type SourceControlProviderAccount = typeof SourceControlProviderAccount.Type;

export const SourceControlProviderAuth = Schema.Struct({
  status: SourceControlProviderAuthStatus,
  account: Schema.Option(TrimmedNonEmptyString),
  host: Schema.Option(TrimmedNonEmptyString),
  detail: Schema.Option(TrimmedNonEmptyString),
  preferredProtocol: Schema.optional(SourceControlCloneProtocol),
  accounts: Schema.optional(Schema.Array(SourceControlProviderAccount)),
});
export type SourceControlProviderAuth = typeof SourceControlProviderAuth.Type;

export const SourceControlToolVersionAdvisoryStatus = Schema.Literals([
  "unknown",
  "install_available",
  "current",
  "behind_latest",
  "recommended_update",
]);
export type SourceControlToolVersionAdvisoryStatus =
  typeof SourceControlToolVersionAdvisoryStatus.Type;

export const SourceControlToolVersionAdvisorySeverity = Schema.Literals(["info", "warning"]);
export type SourceControlToolVersionAdvisorySeverity =
  typeof SourceControlToolVersionAdvisorySeverity.Type;

export const SourceControlToolUpdateTarget = Schema.Literals([
  "github-cli",
  "git",
  "gitlab-cli",
  "azure-cli",
  "jj",
]);
export type SourceControlToolUpdateTarget = typeof SourceControlToolUpdateTarget.Type;

export const SourceControlToolUpdateOperation = Schema.Literals(["install", "update"]);
export type SourceControlToolUpdateOperation = typeof SourceControlToolUpdateOperation.Type;

export const SourceControlToolMaintenanceState = Schema.Struct({
  target: SourceControlToolUpdateTarget,
  operation: SourceControlToolUpdateOperation,
  status: Schema.Literals(["queued", "running", "checking", "succeeded", "failed", "started"]),
  message: Schema.String,
});
export type SourceControlToolMaintenanceState = typeof SourceControlToolMaintenanceState.Type;

/** The queued message from the click until the server has checked the tool may update. */
export const SOURCE_CONTROL_TOOL_PREFLIGHT_MESSAGE = "Checking availability before starting…";

export const GitHubAuthState = Schema.Struct({
  status: Schema.Literals(["idle", "running", "succeeded", "failed", "cancelled"]),
  host: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  verificationUrl: Schema.NullOr(Schema.String),
  userCode: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
});
export type GitHubAuthState = typeof GitHubAuthState.Type;

export const StartGitHubAuthInput = Schema.Struct({
  host: Schema.optional(TrimmedNonEmptyString),
});
export type StartGitHubAuthInput = typeof StartGitHubAuthInput.Type;

export const CancelGitHubAuthInput = Schema.Struct({
  host: Schema.optional(TrimmedNonEmptyString),
});
export type CancelGitHubAuthInput = typeof CancelGitHubAuthInput.Type;

export const GitHubAccountSwitchInput = Schema.Struct({
  host: TrimmedNonEmptyString,
  account: TrimmedNonEmptyString,
});
export type GitHubAccountSwitchInput = typeof GitHubAccountSwitchInput.Type;

export const AzureDevOpsAuthState = Schema.Struct({
  status: Schema.Literals(["idle", "running", "succeeded", "failed", "cancelled"]),
  verificationUrl: Schema.NullOr(Schema.String),
  userCode: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
});
export type AzureDevOpsAuthState = typeof AzureDevOpsAuthState.Type;

export const AzureDevOpsPatSignInInput = Schema.Struct({
  organization: TrimmedNonEmptyString,
  token: TrimmedNonEmptyString,
});
export type AzureDevOpsPatSignInInput = typeof AzureDevOpsPatSignInInput.Type;

export const AzureDevOpsSignOutInput = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal("entra"),
    account: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    mode: Schema.Literal("pat"),
    organization: TrimmedNonEmptyString,
  }),
]);
export type AzureDevOpsSignOutInput = typeof AzureDevOpsSignOutInput.Type;

export const SourceControlTokenAuthProvider = Schema.Literals(["github", "gitlab", "gitea"]);
export type SourceControlTokenAuthProvider = typeof SourceControlTokenAuthProvider.Type;

export const SourceControlHostAuthProvider = Schema.Literals([
  "github",
  "gitlab",
  "gitea",
  "azure-devops",
]);
export type SourceControlHostAuthProvider = typeof SourceControlHostAuthProvider.Type;

export const SourceControlTokenSignInInput = Schema.Struct({
  provider: SourceControlTokenAuthProvider,
  host: Schema.optional(TrimmedNonEmptyString),
  token: TrimmedNonEmptyString,
});
export type SourceControlTokenSignInInput = typeof SourceControlTokenSignInInput.Type;

export const SourceControlHostSignOutInput = Schema.Struct({
  provider: SourceControlTokenAuthProvider,
  host: TrimmedNonEmptyString,
  account: Schema.optional(TrimmedNonEmptyString),
});
export type SourceControlHostSignOutInput = typeof SourceControlHostSignOutInput.Type;

export const SourceControlHostAuthResult = Schema.Struct({
  provider: SourceControlHostAuthProvider,
  host: TrimmedNonEmptyString,
  account: Schema.NullOr(TrimmedNonEmptyString),
  message: TrimmedNonEmptyString,
});
export type SourceControlHostAuthResult = typeof SourceControlHostAuthResult.Type;

export const BitbucketCredentialsSaveInput = Schema.Union([
  Schema.Struct({
    authType: Schema.Literal("api-token"),
    email: TrimmedNonEmptyString,
    apiToken: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    authType: Schema.Literal("access-token"),
    accessToken: TrimmedNonEmptyString,
    repository: Schema.optional(TrimmedNonEmptyString),
  }),
]);
export type BitbucketCredentialsSaveInput = typeof BitbucketCredentialsSaveInput.Type;

export const SourceControlSetupState = Schema.Struct({
  tools: Schema.Array(SourceControlToolMaintenanceState),
  githubAuth: GitHubAuthState,
  azureAuth: Schema.optionalKey(AzureDevOpsAuthState),
});
export type SourceControlSetupState = typeof SourceControlSetupState.Type;

export const SourceControlToolVersionAdvisoryAction = Schema.Union([
  Schema.Struct({
    label: TrimmedNonEmptyString,
    kind: Schema.Literals(["copyCommand", "openUrl"]),
    value: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    label: TrimmedNonEmptyString,
    kind: Schema.Literal("runUpdate"),
    target: SourceControlToolUpdateTarget,
    operation: Schema.optional(SourceControlToolUpdateOperation),
  }),
]);
export type SourceControlToolVersionAdvisoryAction =
  typeof SourceControlToolVersionAdvisoryAction.Type;

export const SourceControlToolVersionAdvisory = Schema.Struct({
  status: SourceControlToolVersionAdvisoryStatus,
  severity: SourceControlToolVersionAdvisorySeverity,
  currentVersion: Schema.NullOr(TrimmedNonEmptyString),
  latestVersion: Schema.NullOr(TrimmedNonEmptyString),
  recommendedVersion: Schema.NullOr(TrimmedNonEmptyString),
  checkedAt: Schema.NullOr(IsoDateTime),
  message: Schema.NullOr(TrimmedNonEmptyString),
  notificationKey: Schema.NullOr(TrimmedNonEmptyString),
  actions: Schema.Array(SourceControlToolVersionAdvisoryAction),
});
export type SourceControlToolVersionAdvisory = typeof SourceControlToolVersionAdvisory.Type;

const SourceControlDiscoverySharedFields = {
  label: TrimmedNonEmptyString,
  executable: Schema.optional(TrimmedNonEmptyString),
  status: SourceControlDiscoveryStatus,
  version: Schema.Option(TrimmedNonEmptyString),
  installHint: TrimmedNonEmptyString,
  detail: Schema.Option(TrimmedNonEmptyString),
  versionAdvisory: Schema.optionalKey(SourceControlToolVersionAdvisory),
} as const;

export const GitDiscoveryDetails = Schema.Struct({
  userName: Schema.NullOr(TrimmedNonEmptyString),
  userEmail: Schema.NullOr(TrimmedNonEmptyString),
  commitSigning: Schema.Boolean,
  signingFormat: Schema.NullOr(TrimmedNonEmptyString),
  signingKeyConfigured: Schema.Boolean,
  resolvedBinaryPath: Schema.NullOr(TrimmedNonEmptyString),
});
export type GitDiscoveryDetails = typeof GitDiscoveryDetails.Type;

export const VcsDiscoveryItem = Schema.Struct({
  kind: VcsDriverKind,
  implemented: Schema.Boolean,
  ...SourceControlDiscoverySharedFields,
  gitDetails: Schema.optionalKey(GitDiscoveryDetails),
});
export type VcsDiscoveryItem = typeof VcsDiscoveryItem.Type;

export const SourceControlProviderDiscoveryItem = Schema.Struct({
  kind: SourceControlProviderKind,
  ...SourceControlDiscoverySharedFields,
  auth: SourceControlProviderAuth,
});
export type SourceControlProviderDiscoveryItem = typeof SourceControlProviderDiscoveryItem.Type;

export const SourceControlDiscoveryResult = Schema.Struct({
  versionControlSystems: Schema.Array(VcsDiscoveryItem),
  sourceControlProviders: Schema.Array(SourceControlProviderDiscoveryItem),
});
export type SourceControlDiscoveryResult = typeof SourceControlDiscoveryResult.Type;

export const SourceControlToolUpdateInput = Schema.Struct({
  target: SourceControlToolUpdateTarget,
  operation: Schema.optional(SourceControlToolUpdateOperation),
});
export type SourceControlToolUpdateInput = typeof SourceControlToolUpdateInput.Type;

export const SourceControlToolUpdateResult = Schema.Struct({
  target: SourceControlToolUpdateTarget,
  operation: SourceControlToolUpdateOperation,
  status: Schema.Literals(["succeeded", "started", "unchanged"]),
  previousVersion: Schema.NullOr(TrimmedNonEmptyString),
  currentVersion: Schema.NullOr(TrimmedNonEmptyString),
  discovery: SourceControlDiscoveryResult,
});
export type SourceControlToolUpdateResult = typeof SourceControlToolUpdateResult.Type;

export class SourceControlToolUpdateError extends Schema.TaggedError<SourceControlToolUpdateError>()(
  "SourceControlToolUpdateError",
  {
    target: SourceControlToolUpdateTarget,
    reason: TrimmedNonEmptyString,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class SourceControlProviderError extends Schema.TaggedError<SourceControlProviderError>()(
  "SourceControlProviderError",
  {
    provider: SourceControlProviderKind,
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Source control provider ${this.provider} failed in ${this.operation}: ${this.detail}`;
  }
}

export class SourceControlRepositoryError extends Schema.TaggedError<SourceControlRepositoryError>()(
  "SourceControlRepositoryError",
  {
    provider: SourceControlProviderKind,
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Source control repository operation ${this.operation} failed for ${this.provider}: ${this.detail}`;
  }
}
