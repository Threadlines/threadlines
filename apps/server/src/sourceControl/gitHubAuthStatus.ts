import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { canonicalSourceControlHost } from "@threadlines/shared/sourceControl";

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
}

export interface GitHubAuthStatus {
  readonly parsed: boolean;
  readonly accounts: ReadonlyArray<GitHubAuthStatusAccount>;
}

function nonEmptyString(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function parseGitHubAuthStatus(text: string): GitHubAuthStatus {
  return Option.match(decodeGitHubAuthStatusJson(text), {
    onNone: () => ({ parsed: false, accounts: [] }),
    onSome: (status) =>
      ({
        parsed: true,
        accounts: Object.values(status.hosts).flatMap((accounts) =>
          accounts.flatMap((account) => {
            const host = nonEmptyString(account.host);
            const login = nonEmptyString(account.login);
            if (host === null || login === null) {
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
                host: host.toLowerCase(),
                account: login,
                authenticated: account.state === "success",
                active: account.active,
                error: account.error?.trim() || null,
                preferredProtocol:
                  account.gitProtocol === "ssh" || account.gitProtocol === "https"
                    ? account.gitProtocol
                    : null,
                ...(source !== undefined ? { source } : {}),
              },
            ];
          }),
        ),
      }) satisfies GitHubAuthStatus,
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
