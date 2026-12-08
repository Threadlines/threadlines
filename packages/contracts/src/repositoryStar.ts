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

export const StarRepositoryInput = Schema.Struct({
  /** The GitHub account shown to the user; the server refuses to star as anyone else. */
  login: TrimmedNonEmptyString,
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
