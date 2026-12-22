import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { canonicalSourceControlHost } from "@threadlines/shared/sourceControl";

import { failedRequestDetail, serverErrorDetail, tooSlowDetail } from "./unansweredHost.ts";

const GitHubAuthStatusAccountSchema = Schema.Struct({
  state: Schema.String,
  error: Schema.optional(Schema.String),
  active: Schema.Boolean,
  host: Schema.String,
  login: Schema.String,
  gitProtocol: Schema.optional(Schema.String),
  tokenSource: Schema.optional(Schema.String),
});

const GITHUB_ENV_TOKEN_SOURCE_PATTERN = /^(?:GH|GITHUB)_(?:ENTERPRISE_)?TOKEN$/u;

export function isGitHubTokenEnvSource(tokenSource: string | undefined): boolean {
  const trimmed = tokenSource?.trim() ?? "";
  return trimmed.length > 0 && GITHUB_ENV_TOKEN_SOURCE_PATTERN.test(trimmed);
}

const GitHubAuthStatusSchema = Schema.Struct({
  hosts: Schema.Record(Schema.String, Schema.Array(GitHubAuthStatusAccountSchema)),
});

const decodeGitHubAuthStatusJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(GitHubAuthStatusSchema),
);

export interface GitHubAuthStatusAccount {
  readonly host: string;
  readonly account: string;
  readonly authenticated: boolean;
  readonly active: boolean;
  readonly error: string | null;
  readonly preferredProtocol: "ssh" | "https" | null;
  readonly source?: "cli" | "env";
  /** The host never answered, so the saved sign-in may still be good. */
  readonly unreachable?: true;
}

export interface GitHubAuthStatus {
  readonly parsed: boolean;
  readonly accounts: ReadonlyArray<GitHubAuthStatusAccount>;
  /**
   * Hosts that never answered, with what to say about each. These are listed
   * even when `accounts` can't name the sign-in: gh only learns an environment
   * token's login from the host.
   */
  readonly unreachableHosts?: ReadonlyMap<string, string>;
}

function nonEmptyString(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * What to say when the host never answered, and null when it did: a refused
 * token has a status (`HTTP 401: Bad credentials`).
 */
function unreachableDetail(
  account: typeof GitHubAuthStatusAccountSchema.Type,
  host: string,
): string | null {
  if (account.state === "success") return null;
  const error = account.error?.trim() ?? "";
  const failedRequest = failedRequestDetail(host, error);
  if (failedRequest !== null) return failedRequest;
  const serverError = /^HTTP (5\d\d)\b/u.exec(error)?.[1];
  if (serverError) return serverErrorDetail(host, serverError);
  return account.state === "timeout" ? tooSlowDetail(host) : null;
}

export function parseGitHubAuthStatus(text: string): GitHubAuthStatus {
  return Option.match(decodeGitHubAuthStatusJson(text), {
    onNone: () => ({ parsed: false, accounts: [] }),
    onSome: (status) => {
      const unreachableHosts = new Map<string, string>();
      const accounts = Object.values(status.hosts)
        .flat()
        .flatMap((account): ReadonlyArray<GitHubAuthStatusAccount> => {
          const host = nonEmptyString(account.host)?.toLowerCase() ?? null;
          if (host === null) {
            return [];
          }
          const noAnswer = unreachableDetail(account, host);
          if (noAnswer !== null) {
            unreachableHosts.set(host, noAnswer);
          }
          const login = nonEmptyString(account.login);
          if (login === null) {
            return [];
          }

          const source: "cli" | "env" | undefined =
            account.tokenSource !== undefined
              ? isGitHubTokenEnvSource(account.tokenSource)
                ? "env"
                : "cli"
              : undefined;

          return [
            {
              host,
              account: login,
              authenticated: account.state === "success",
              active: account.active,
              error: noAnswer ?? (account.error?.trim() || null),
              preferredProtocol:
                account.gitProtocol === "ssh" || account.gitProtocol === "https"
                  ? account.gitProtocol
                  : null,
              ...(source !== undefined ? { source } : {}),
              ...(noAnswer !== null ? { unreachable: true as const } : {}),
            },
          ];
        });
      return {
        parsed: true,
        accounts,
        ...(unreachableHosts.size > 0 ? { unreachableHosts } : {}),
      };
    },
  });
}

function hostMatches(accountHost: string, targetHost: string): boolean {
  const normalizedAccount = canonicalSourceControlHost(accountHost) ?? accountHost.toLowerCase();
  const normalizedTarget = canonicalSourceControlHost(targetHost) ?? targetHost.toLowerCase();
  if (normalizedAccount === normalizedTarget) {
    return true;
  }
  if (normalizedAccount.includes(":") && normalizedTarget.includes(":")) {
    return false;
  }
  return normalizedAccount.replace(/:\d+$/u, "") === normalizedTarget.replace(/:\d+$/u, "");
}

export function findAuthenticatedGitHubAccount(
  accounts: ReadonlyArray<GitHubAuthStatusAccount>,
  host?: string | null,
): GitHubAuthStatusAccount | undefined {
  const normalizedHost = canonicalSourceControlHost(host);
  const candidates =
    normalizedHost === null
      ? accounts
      : accounts.filter((account) => hostMatches(account.host, normalizedHost));
  return (
    candidates.find((account) => account.authenticated && account.active) ??
    candidates.find((account) => account.authenticated)
  );
}

export function hasAuthenticatedGitHubHost(
  accounts: ReadonlyArray<GitHubAuthStatusAccount>,
  host: string,
): boolean {
  return findAuthenticatedGitHubAccount(accounts, host) !== undefined;
}

export function hasConfiguredGitHubHost(
  accounts: ReadonlyArray<GitHubAuthStatusAccount>,
  host: string,
): boolean {
  return accounts.some((account) => hostMatches(account.host, host));
}
