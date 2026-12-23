/**
 * Checks whether the owner's GitHub account on this computer has starred
 * Threadlines and stars it in place on explicit click, always pinning a single
 * credential across account verification, PUT, and timeout recovery so a
 * concurrent `gh auth switch` can never mutate or verify the wrong account.
 */
import * as NodeOS from "node:os";

import {
  type GitHubStarTelemetryEvent,
  type RepositoryStarStatus,
  type StarRepositoryInput,
  type StarRepositoryResult,
} from "@threadlines/contracts";
import { THREADLINES_REPOSITORY } from "@threadlines/shared/reportIssue";
import { isValidSourceControlAccountLogin } from "@threadlines/shared/sourceControl";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import { AnalyticsService } from "../telemetry/Services/AnalyticsService.ts";

import {
  GitHubCli,
  type GitHubCliError,
  gitHubFailureKind,
  gitHubHttpStatus,
} from "./GitHubCli.ts";

const GITHUB_HOST = "github.com";
const [THREADLINES_OWNER, THREADLINES_REPO_NAME] = THREADLINES_REPOSITORY.split("/") as [
  string,
  string,
];
const STAR_ENDPOINT = `user/starred/${THREADLINES_REPOSITORY}`;
const STATUS_GRAPHQL_QUERY = `query { viewer { login } repository(owner: "${THREADLINES_OWNER}", name: "${THREADLINES_REPO_NAME}") { viewerHasStarred } organization(login: "${THREADLINES_OWNER}") { viewerIsSponsoring } }`;
const LOOKUP_TIMEOUT_MS = 10_000;
const STAR_TIMEOUT_MS = 15_000;

const REASONS = {
  rateLimited: "GitHub is limiting requests right now. Open GitHub to star instead.",
  permissionDenied:
    "This GitHub token does not have permission to star repositories. Open GitHub to star instead.",
  permissionUnavailable:
    "This GitHub token cannot check repository stars. Open GitHub to star instead.",
  unreachable: "Could not reach GitHub. Open GitHub to star instead.",
  uncertain:
    "GitHub did not answer in time, so the star could not be confirmed. Try again or open GitHub.",
  invalidLogin: "Invalid GitHub account name.",
} as const;

export interface RepositoryStarsShape {
  readonly getStatus: Effect.Effect<RepositoryStarStatus>;
  readonly star: (input: StarRepositoryInput) => Effect.Effect<StarRepositoryResult>;
  readonly recordEvent: (event: GitHubStarTelemetryEvent) => Effect.Effect<void>;
}

export class RepositoryStars extends Context.Service<RepositoryStars, RepositoryStarsShape>()(
  "threadlines/source-control/RepositoryStars",
) {}

function isRateLimitError(error: GitHubCliError): boolean {
  const status = gitHubHttpStatus(error);
  if (status === 429) return true;
  if (status !== 403) return false;
  return /rate limit/iu.test(error.detail);
}

function parseGraphQlStatusResponse(
  stdout: string,
): Extract<RepositoryStarStatus, { readonly status: "signedIn" }> | null {
  try {
    const parsed = JSON.parse(stdout) as {
      readonly data?: {
        readonly viewer?: { readonly login?: unknown } | null;
        readonly repository?: { readonly viewerHasStarred?: unknown } | null;
        readonly organization?: { readonly viewerIsSponsoring?: unknown } | null;
      } | null;
    };
    const login =
      typeof parsed?.data?.viewer?.login === "string" ? parsed.data.viewer.login.trim() : "";
    const starred = parsed?.data?.repository?.viewerHasStarred;
    if (login.length === 0 || typeof starred !== "boolean") {
      return null;
    }
    const sponsoring = parsed?.data?.organization?.viewerIsSponsoring;
    return {
      status: "signedIn",
      login,
      starred,
      ...(typeof sponsoring === "boolean" ? { sponsoring } : {}),
    };
  } catch {
    return null;
  }
}

type TokenResolution =
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly kind: "noGitHubCli" | "signedOut" | "unavailable" };

export const make = Effect.fn("makeRepositoryStars")(function* () {
  const github = yield* GitHubCli;
  const analytics = yield* Effect.serviceOption(AnalyticsService);
  const lock = yield* Semaphore.make(1);
  const cwd = NodeOS.homedir();
  let lastReportedStatusKey: string | null = null;

  const isAnalyticsEnabled = (): boolean => {
    if (Option.isNone(analytics)) return false;
    const consent = analytics.value.consent;
    return consent === undefined || consent.isEnabledSync();
  };

  const recordStatusTelemetry = (result: RepositoryStarStatus): Effect.Effect<void> => {
    if (Option.isNone(analytics) || !isAnalyticsEnabled()) return Effect.void;
    const ghStatus =
      result.status === "signedIn"
        ? "signed_in"
        : result.status === "signedOut"
          ? "signed_out"
          : result.status === "noGitHubCli"
            ? "no_github_cli"
            : "unavailable";
    const key = result.status === "signedIn" ? `${ghStatus}:${result.starred}` : ghStatus;
    if (lastReportedStatusKey === key) return Effect.void;
    lastReportedStatusKey = key;
    return analytics.value.record("github_star.status", {
      ghStatus,
      ...(result.status === "signedIn" ? { starred: result.starred } : {}),
    });
  };

  const recordAttemptTelemetry = (
    input: StarRepositoryInput,
    result: StarRepositoryResult,
  ): Effect.Effect<void> => {
    if (Option.isNone(analytics)) return Effect.void;
    const outcome =
      result.status === "starred"
        ? "starred"
        : result.status === "accountMismatch"
          ? "account_mismatch"
          : result.status === "signedOut"
            ? "signed_out"
            : result.status === "noGitHubCli"
              ? "no_github_cli"
              : result.status === "permissionDenied"
                ? "permission_denied"
                : result.status === "uncertain"
                  ? "uncertain"
                  : "unavailable";
    const unavailableReason =
      result.status === "unavailable"
        ? result.reason === REASONS.rateLimited
          ? "rate_limited"
          : result.reason === REASONS.invalidLogin
            ? "invalid_login"
            : "unreachable"
        : undefined;
    return analytics.value.record("github_star.attempted", {
      placement: input.placement ?? "unknown",
      outcome,
      retry: input.retry === true,
      ...(unavailableReason !== undefined ? { unavailableReason } : {}),
    });
  };

  const recordEvent: RepositoryStarsShape["recordEvent"] = (event) => {
    if (Option.isNone(analytics)) return Effect.void;
    switch (event.kind) {
      case "prompt_eligible":
        return analytics.value.record("github_star.prompt.eligible", {});
      case "prompt_skipped_already_starred":
        return analytics.value.record("github_star.prompt.skipped", {
          reason: "already_starred",
        });
      case "prompt_shown":
        return analytics.value.record("github_star.prompt.shown", {
          mode: event.mode,
          ghStatus: event.mode === "one_click" ? "signed_in" : event.ghStatus,
          repeat: event.repeat === true,
        });
      case "prompt_dismissed":
        return analytics.value.record("github_star.prompt.dismissed", {});
      case "link_clicked":
        return analytics.value.record(
          "github_star.link.clicked",
          event.target === "star"
            ? {
                placement: event.placement,
                target: event.target,
                fallback: event.fallback,
              }
            : {
                placement: event.placement,
                target: event.target,
              },
        );
    }
  };

  const ghApi = (
    token: string,
    args: ReadonlyArray<string>,
    timeoutMs: number,
  ): Effect.Effect<string, GitHubCliError> =>
    github
      .execute({
        cwd,
        host: GITHUB_HOST,
        token,
        args: ["api", "--hostname", GITHUB_HOST, ...args],
        timeoutMs,
      })
      .pipe(Effect.map((result) => result.stdout.trim()));

  const resolveActiveToken = (): Effect.Effect<TokenResolution> =>
    github
      .execute({
        cwd,
        host: GITHUB_HOST,
        args: ["auth", "token", "--hostname", GITHUB_HOST],
        timeoutMs: LOOKUP_TIMEOUT_MS,
      })
      .pipe(
        Effect.map((result): TokenResolution => {
          const token = result.stdout.trim();
          return token.length > 0 ? { ok: true, token } : { ok: false, kind: "signedOut" };
        }),
        Effect.catch((error): Effect.Effect<TokenResolution> => {
          const kind = gitHubFailureKind(error);
          if (kind === "noGitHubCli") return Effect.succeed({ ok: false, kind: "noGitHubCli" });
          if (kind === "signedOut") return Effect.succeed({ ok: false, kind: "signedOut" });
          return Effect.succeed({ ok: false, kind: "unavailable" });
        }),
      );

  const resolveTokenForLogin = (login: string): Effect.Effect<TokenResolution> =>
    github
      .execute({
        cwd,
        host: GITHUB_HOST,
        args: ["auth", "token", "--hostname", GITHUB_HOST, "--user", login],
        timeoutMs: LOOKUP_TIMEOUT_MS,
      })
      .pipe(
        Effect.flatMap((result): Effect.Effect<TokenResolution> => {
          const token = result.stdout.trim();
          return token.length > 0 ? Effect.succeed({ ok: true, token }) : resolveActiveToken();
        }),
        Effect.catch((error): Effect.Effect<TokenResolution> => {
          if (gitHubFailureKind(error) === "noGitHubCli") {
            return Effect.succeed({ ok: false, kind: "noGitHubCli" });
          }
          // Env-var tokens (GH_TOKEN/GITHUB_TOKEN) and logged-out accounts can
          // fail `--user`; fall back to the active token and let login check
          // confirm identity or report an account mismatch.
          return resolveActiveToken();
        }),
      );

  const verifyLogin = (token: string) =>
    ghApi(token, ["user", "--jq", ".login"], LOOKUP_TIMEOUT_MS);

  type CheckStarredOutcome =
    | { readonly state: "starred" }
    | { readonly state: "unstarred" }
    | { readonly state: "signedOut" }
    | { readonly state: "noGitHubCli" }
    | { readonly state: "unavailable"; readonly reason: string };

  const checkStarred = (token: string): Effect.Effect<CheckStarredOutcome> =>
    ghApi(token, [STAR_ENDPOINT, "--silent"], LOOKUP_TIMEOUT_MS).pipe(
      Effect.as<CheckStarredOutcome>({ state: "starred" }),
      Effect.catch((error): Effect.Effect<CheckStarredOutcome> => {
        const status = gitHubHttpStatus(error);
        if (status === 404) return Effect.succeed({ state: "unstarred" });
        const kind = gitHubFailureKind(error);
        if (kind === "noGitHubCli") return Effect.succeed({ state: "noGitHubCli" });
        if (kind === "signedOut") return Effect.succeed({ state: "signedOut" });
        if (status === 403 || status === 429) {
          return Effect.succeed({
            state: "unavailable",
            reason: isRateLimitError(error) ? REASONS.rateLimited : REASONS.permissionUnavailable,
          });
        }
        return Effect.succeed({ state: "unavailable", reason: REASONS.unreachable });
      }),
    );

  const getStatusViaRest = (token: string): Effect.Effect<RepositoryStarStatus> =>
    Effect.gen(function* () {
      const loginResult = yield* verifyLogin(token).pipe(Effect.result);
      if (loginResult._tag === "Failure") {
        const kind = gitHubFailureKind(loginResult.failure);
        if (kind === "noGitHubCli") return { status: "noGitHubCli" as const };
        if (kind === "signedOut") return { status: "signedOut" as const };
        if (kind === "rateLimited") {
          return {
            status: "unavailable" as const,
            reason: isRateLimitError(loginResult.failure)
              ? REASONS.rateLimited
              : REASONS.permissionUnavailable,
          };
        }
        return { status: "unavailable" as const, reason: REASONS.unreachable };
      }

      const login = loginResult.success;
      if (login.length === 0) {
        return { status: "unavailable" as const, reason: REASONS.unreachable };
      }

      const starState = yield* checkStarred(token);
      switch (starState.state) {
        case "starred":
          return { status: "signedIn" as const, login, starred: true };
        case "unstarred":
          return { status: "signedIn" as const, login, starred: false };
        case "signedOut":
          return { status: "signedOut" as const };
        case "noGitHubCli":
          return { status: "noGitHubCli" as const };
        case "unavailable":
          return { status: "unavailable" as const, reason: starState.reason };
      }
    });

  const getStatus: RepositoryStarsShape["getStatus"] = Effect.gen(function* () {
    const resolved = yield* resolveActiveToken();
    if (!resolved.ok) {
      if (resolved.kind === "noGitHubCli") return { status: "noGitHubCli" as const };
      if (resolved.kind === "signedOut") return { status: "signedOut" as const };
      return { status: "unavailable" as const, reason: REASONS.unreachable };
    }

    // Fetch login, repository star, and organization sponsorship in one GraphQL
    // request; fall back to REST if a restricted token rejects GraphQL.
    const graphQlResult = yield* ghApi(
      resolved.token,
      ["graphql", "-f", `query=${STATUS_GRAPHQL_QUERY}`],
      LOOKUP_TIMEOUT_MS,
    ).pipe(Effect.result);

    if (graphQlResult._tag === "Success") {
      const parsed = parseGraphQlStatusResponse(graphQlResult.success);
      if (parsed !== null) {
        return parsed;
      }
    } else {
      const kind = gitHubFailureKind(graphQlResult.failure);
      if (kind === "noGitHubCli") return { status: "noGitHubCli" as const };
      if (kind === "signedOut") return { status: "signedOut" as const };
      if (isRateLimitError(graphQlResult.failure)) {
        return { status: "unavailable" as const, reason: REASONS.rateLimited };
      }
    }

    return yield* getStatusViaRest(resolved.token);
  }).pipe(Effect.tap(recordStatusTelemetry), lock.withPermits(1));

  const star: RepositoryStarsShape["star"] = (input) =>
    Effect.gen(function* () {
      const requestedLogin = input.login.trim();
      if (!isValidSourceControlAccountLogin(requestedLogin)) {
        return { status: "unavailable" as const, reason: REASONS.invalidLogin };
      }

      const resolved = yield* resolveTokenForLogin(requestedLogin);
      if (!resolved.ok) {
        if (resolved.kind === "noGitHubCli") return { status: "noGitHubCli" as const };
        if (resolved.kind === "signedOut") return { status: "signedOut" as const };
        return { status: "unavailable" as const, reason: REASONS.unreachable };
      }

      const loginResult = yield* verifyLogin(resolved.token).pipe(Effect.result);
      if (loginResult._tag === "Failure") {
        const kind = gitHubFailureKind(loginResult.failure);
        if (kind === "noGitHubCli") return { status: "noGitHubCli" as const };
        if (kind === "signedOut") return { status: "signedOut" as const };
        return {
          status: "unavailable" as const,
          reason: isRateLimitError(loginResult.failure) ? REASONS.rateLimited : REASONS.unreachable,
        };
      }

      const activeLogin = loginResult.success;
      if (activeLogin.length === 0) {
        return { status: "unavailable" as const, reason: REASONS.unreachable };
      }
      if (activeLogin.toLowerCase() !== requestedLogin.toLowerCase()) {
        return { status: "accountMismatch" as const, activeLogin };
      }

      const putResult = yield* ghApi(
        resolved.token,
        ["--method", "PUT", STAR_ENDPOINT, "--silent"],
        STAR_TIMEOUT_MS,
      ).pipe(Effect.result);

      if (putResult._tag === "Success") {
        return { status: "starred" as const, login: activeLogin };
      }

      const error = putResult.failure;
      const status = gitHubHttpStatus(error);
      const kind = gitHubFailureKind(error);
      if (kind === "noGitHubCli") return { status: "noGitHubCli" as const };
      if (kind === "signedOut") return { status: "signedOut" as const };
      if (status === 429 || isRateLimitError(error)) {
        return { status: "unavailable" as const, reason: REASONS.rateLimited };
      }
      if (status === 403 || status === 404 || kind === "rejected") {
        return { status: "permissionDenied" as const, reason: REASONS.permissionDenied };
      }

      // Timeout or dropped response: check once with the same pinned credential
      // before reporting an uncertain outcome.
      const confirmed = yield* checkStarred(resolved.token);
      if (confirmed.state === "starred") {
        return { status: "starred" as const, login: activeLogin };
      }
      return { status: "uncertain" as const, reason: REASONS.uncertain };
    }).pipe(
      Effect.tap((result) => recordAttemptTelemetry(input, result)),
      lock.withPermits(1),
    );

  return RepositoryStars.of({ getStatus, star, recordEvent });
});

export const layer = Layer.effect(RepositoryStars, make());
