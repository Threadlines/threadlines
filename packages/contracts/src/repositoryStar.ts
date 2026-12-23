import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Status of Threadlines' GitHub repository star and sponsorship for the active
 * `gh` account on github.com on the owner's computer.
 */
export const RepositoryStarStatus = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("signedIn"),
    login: TrimmedNonEmptyString,
    starred: Schema.Boolean,
    /** Present when GitHub reported whether this account sponsors Threadlines. */
    sponsoring: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({ status: Schema.Literal("signedOut") }),
  Schema.Struct({ status: Schema.Literal("noGitHubCli") }),
  Schema.Struct({ status: Schema.Literal("unavailable"), reason: TrimmedNonEmptyString }),
]);
export type RepositoryStarStatus = typeof RepositoryStarStatus.Type;

export const GitHubStarPlacement = Schema.Literals([
  "popup",
  "settings",
  "empty_state",
  "command_palette",
]);
export type GitHubStarPlacement = typeof GitHubStarPlacement.Type;

export const GitHubStarPromptExternalReason = Schema.Literals([
  "signed_out",
  "no_github_cli",
  "unavailable",
]);
export type GitHubStarPromptExternalReason = typeof GitHubStarPromptExternalReason.Type;

/**
 * Anonymous client-side GitHub star and sponsor prompt/click events sent to
 * the server for PostHog telemetry. Strictly closed enums: no GitHub logins,
 * URLs, or sponsorship status.
 */
export const GitHubStarTelemetryEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("prompt_eligible"),
  }),
  Schema.Struct({
    kind: Schema.Literal("prompt_skipped_already_starred"),
  }),
  Schema.Struct({
    kind: Schema.Literal("prompt_shown"),
    mode: Schema.Literal("one_click"),
    /** The second and last ask, after a first one nobody answered. */
    repeat: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("prompt_shown"),
    mode: Schema.Literal("external_link"),
    ghStatus: GitHubStarPromptExternalReason,
    repeat: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("prompt_dismissed"),
  }),
  Schema.Struct({
    kind: Schema.Literal("link_clicked"),
    placement: GitHubStarPlacement,
    target: Schema.Literal("star"),
    fallback: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("link_clicked"),
    placement: GitHubStarPlacement,
    target: Schema.Literal("sponsor"),
  }),
]);
export type GitHubStarTelemetryEvent = typeof GitHubStarTelemetryEvent.Type;

export const StarRepositoryInput = Schema.Struct({
  /** The GitHub account shown to the user; the server refuses to star as anyone else. */
  login: TrimmedNonEmptyString,
  /** Where the user clicked Star on GitHub, for anonymous telemetry. */
  placement: Schema.optionalKey(GitHubStarPlacement),
  /** True when retrying after an account mismatch or uncertain response. */
  retry: Schema.optionalKey(Schema.Boolean),
});
export type StarRepositoryInput = typeof StarRepositoryInput.Type;

export const StarRepositoryResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("starred"), login: TrimmedNonEmptyString }),
  Schema.Struct({ status: Schema.Literal("accountMismatch"), activeLogin: TrimmedNonEmptyString }),
  Schema.Struct({ status: Schema.Literal("signedOut") }),
  Schema.Struct({ status: Schema.Literal("noGitHubCli") }),
  Schema.Struct({ status: Schema.Literal("permissionDenied"), reason: TrimmedNonEmptyString }),
  Schema.Struct({ status: Schema.Literal("uncertain"), reason: TrimmedNonEmptyString }),
  Schema.Struct({ status: Schema.Literal("unavailable"), reason: TrimmedNonEmptyString }),
]);
export type StarRepositoryResult = typeof StarRepositoryResult.Type;
