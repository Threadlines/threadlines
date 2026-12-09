import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { PositiveInt, TrimmedNonEmptyString } from "@threadlines/contracts";

export interface NormalizedGiteaPullRequestRecord {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly baseRefName: string;
  readonly headRefName: string;
  readonly state: "open" | "closed" | "merged";
  readonly updatedAt: Option.Option<DateTime.Utc>;
  readonly draft?: boolean;
  readonly isCrossRepository?: boolean;
  readonly headRepositoryNameWithOwner?: string | null;
  readonly headRepositoryOwnerLogin?: string | null;
}

const GiteaUserRefSchema = Schema.Struct({
  login: Schema.optional(Schema.NullOr(Schema.String)),
  username: Schema.optional(Schema.NullOr(Schema.String)),
  type: Schema.optional(Schema.NullOr(Schema.String)),
});

const GiteaRepoRefSchema = Schema.Struct({
  full_name: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  name: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  clone_url: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  ssh_url: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  html_url: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  owner: Schema.optional(Schema.NullOr(GiteaUserRefSchema)),
});

export const GiteaPullRequestBranchSchema = Schema.Struct({
  ref: Schema.optional(Schema.NullOr(Schema.String)),
  label: Schema.optional(Schema.NullOr(Schema.String)),
  sha: Schema.optional(Schema.NullOr(Schema.String)),
  repo_id: Schema.optional(Schema.NullOr(Schema.Int)),
  repo: Schema.optional(Schema.NullOr(GiteaRepoRefSchema)),
});

export const GiteaPullRequestSchema = Schema.Struct({
  number: PositiveInt,
  title: TrimmedNonEmptyString,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.optional(Schema.NullOr(Schema.String)),
  draft: Schema.optional(Schema.NullOr(Schema.Boolean)),
  merged: Schema.optional(Schema.NullOr(Schema.Boolean)),
  merged_at: Schema.optional(Schema.NullOr(Schema.String)),
  updated_at: Schema.optional(Schema.OptionFromNullOr(Schema.DateTimeUtcFromString)),
  html_url: TrimmedNonEmptyString,
  user: Schema.optional(Schema.NullOr(GiteaUserRefSchema)),
  head: GiteaPullRequestBranchSchema,
  base: GiteaPullRequestBranchSchema,
});

export const GiteaPullRequestListSchema = Schema.Array(GiteaPullRequestSchema);

function trimOptionalString(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeBranchRef(raw: string | null | undefined): string | null {
  const value = trimOptionalString(raw);
  if (value === null) {
    return null;
  }
  return value.replace(/^refs\/heads\//u, "");
}

function branchFromLabel(label: string | null | undefined): string | null {
  const value = trimOptionalString(label);
  if (value === null) {
    return null;
  }
  const colonIndex = value.indexOf(":");
  if (colonIndex === -1) {
    return value;
  }
  const branch = value.slice(colonIndex + 1).trim();
  return branch.length > 0 ? branch : null;
}

function ownerFromLabel(label: string | null | undefined): string | null {
  const value = trimOptionalString(label);
  if (value === null) {
    return null;
  }
  const colonIndex = value.indexOf(":");
  if (colonIndex <= 0) {
    return null;
  }
  const owner = value.slice(0, colonIndex).trim();
  return owner.length > 0 ? owner : null;
}

/**
 * Resolve a Gitea/Forgejo PR head branch name. When a source branch is deleted
 * after merge, Gitea can put a synthetic `refs/pull/<n>/head` ref in `head.ref`
 * while preserving the original branch name in `head.label`.
 */
export function resolveGiteaPullRequestBranchName(
  branch: Schema.Schema.Type<typeof GiteaPullRequestBranchSchema>,
): string {
  const ref = normalizeBranchRef(branch.ref);
  const labelBranch = branchFromLabel(branch.label);
  if (ref !== null && !/^refs\/pull\/\d+\//iu.test(ref)) {
    return ref;
  }
  return labelBranch ?? ref ?? "";
}

function repositoryOwner(
  repository: Schema.Schema.Type<typeof GiteaRepoRefSchema> | null | undefined,
  label: string | null | undefined,
): string | null {
  const fromOwner =
    trimOptionalString(repository?.owner?.login) ?? trimOptionalString(repository?.owner?.username);
  if (fromOwner !== null) {
    return fromOwner;
  }
  const fullName = trimOptionalString(repository?.full_name);
  if (fullName?.includes("/")) {
    const owner = fullName.split("/")[0]?.trim();
    if (owner) {
      return owner;
    }
  }
  return ownerFromLabel(label);
}

function normalizeGiteaPullRequestState(
  raw: Pick<Schema.Schema.Type<typeof GiteaPullRequestSchema>, "state" | "merged" | "merged_at">,
): "open" | "closed" | "merged" {
  if (raw.merged === true || trimOptionalString(raw.merged_at) !== null) {
    return "merged";
  }
  switch (raw.state?.trim().toLowerCase()) {
    case "closed":
      return "closed";
    case "open":
    default:
      return "open";
  }
}

export function normalizeGiteaPullRequestRecord(
  raw: Schema.Schema.Type<typeof GiteaPullRequestSchema>,
): NormalizedGiteaPullRequestRecord {
  const headRepositoryNameWithOwner = trimOptionalString(raw.head.repo?.full_name);
  const baseRepositoryNameWithOwner = trimOptionalString(raw.base.repo?.full_name);
  const headRepositoryOwnerLogin = repositoryOwner(raw.head.repo, raw.head.label);
  const baseRepositoryOwnerLogin = repositoryOwner(raw.base.repo, raw.base.label);
  const isCrossRepository: boolean | undefined =
    typeof raw.head.repo_id === "number" &&
    typeof raw.base.repo_id === "number" &&
    raw.head.repo_id > 0 &&
    raw.base.repo_id > 0
      ? raw.head.repo_id !== raw.base.repo_id
      : headRepositoryNameWithOwner !== null && baseRepositoryNameWithOwner !== null
        ? headRepositoryNameWithOwner.toLowerCase() !== baseRepositoryNameWithOwner.toLowerCase()
        : headRepositoryOwnerLogin !== null &&
            baseRepositoryOwnerLogin !== null &&
            headRepositoryOwnerLogin.toLowerCase() !== baseRepositoryOwnerLogin.toLowerCase()
          ? true
          : undefined;

  return {
    number: raw.number,
    title: raw.title,
    url: raw.html_url,
    baseRefName: resolveGiteaPullRequestBranchName(raw.base),
    headRefName: resolveGiteaPullRequestBranchName(raw.head),
    state: normalizeGiteaPullRequestState(raw),
    updatedAt: raw.updated_at ?? Option.none(),
    ...(raw.draft === true || raw.draft === false ? { draft: raw.draft } : {}),
    ...(isCrossRepository !== undefined ? { isCrossRepository } : {}),
    ...(headRepositoryNameWithOwner ? { headRepositoryNameWithOwner } : {}),
    ...(headRepositoryOwnerLogin ? { headRepositoryOwnerLogin } : {}),
  };
}
