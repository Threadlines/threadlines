import {
  SourceControlProviderError,
  type CancelGitHubAuthInput,
  type GitHubAuthState,
  type SourceControlHostAuthResult,
  type StartGitHubAuthInput,
} from "@threadlines/contracts";
import { hideWindowsConsole } from "@threadlines/shared/childProcess";
import { isCommandAvailable } from "@threadlines/shared/shell";
import {
  buildGitHubDeviceVerificationUrl,
  canonicalSourceControlHost,
  isGitHubCloudHost,
  isValidSourceControlAccountLogin,
  normalizeSourceControlAuthHost,
} from "@threadlines/shared/sourceControl";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { planCliSpawn } from "../cliSpawn.ts";
import { THREADLINES_GITHUB_CLI_ENV } from "./GitHubCliEnvironment.ts";
import { parseGitHubAuthStatus } from "./gitHubAuthStatus.ts";

const isSourceControlProviderError = Schema.is(SourceControlProviderError);

const DEFAULT_GITHUB_HOST = "github.com";
const AUTH_OUTPUT_LIMIT = 8_192;
const STATUS_OUTPUT_LIMIT = 131_072;
const CONTROL_CHAR_PATTERN = /[\r\n\0]/u;

const GitHubUserLoginSchema = Schema.Struct({
  login: Schema.String,
});
const decodeGitHubUserLogin = Schema.decodeUnknownOption(
  Schema.fromJsonString(GitHubUserLoginSchema),
);

export interface GitHubAuthShape {
  readonly getState: Effect.Effect<GitHubAuthState>;
  readonly start: (
    input?: StartGitHubAuthInput,
  ) => Effect.Effect<GitHubAuthState, SourceControlProviderError>;
  readonly cancel: (input?: CancelGitHubAuthInput) => Effect.Effect<void>;
  readonly signInWithToken: (input: {
    readonly host?: string;
    readonly token: string;
  }) => Effect.Effect<SourceControlHostAuthResult, SourceControlProviderError>;
  readonly signOut: (input: {
    readonly host: string;
    readonly account?: string;
  }) => Effect.Effect<SourceControlHostAuthResult, SourceControlProviderError>;
  readonly switchAccount: (input: {
    readonly host: string;
    readonly account: string;
  }) => Effect.Effect<SourceControlHostAuthResult, SourceControlProviderError>;
  readonly configureGit: Effect.Effect<void, SourceControlProviderError>;
}

export class GitHubAuth extends Context.Service<GitHubAuth, GitHubAuthShape>()(
  "threadlines/source-control/GitHubAuth",
) {}

interface GitHubAuthOptions {
  readonly commandAvailable?: (command: string) => boolean;
  readonly environment?: () => NodeJS.ProcessEnv;
  readonly onAuthChanged?: Effect.Effect<void>;
}

const authError = (operation: string, detail: string) =>
  new SourceControlProviderError({ provider: "github", operation, detail });

const authState = (
  status: GitHubAuthState["status"],
  message: string | null,
  host?: string | null,
): GitHubAuthState => ({
  status,
  ...(host !== undefined ? { host } : {}),
  verificationUrl: null,
  userCode: null,
  message,
});

function envOverrideForHost(env: NodeJS.ProcessEnv, host: string): string | null {
  if (isGitHubCloudHost(host)) {
    if (env.GH_TOKEN || env.GITHUB_TOKEN) {
      return `GitHub credentials for ${host} are set through GH_TOKEN or GITHUB_TOKEN on this server. Update those credentials, or remove the override and restart Threadlines before managing sign-in here.`;
    }
    return null;
  }
  if (env.GH_ENTERPRISE_TOKEN || env.GITHUB_ENTERPRISE_TOKEN) {
    return `GitHub Enterprise credentials for ${host} are set through GH_ENTERPRISE_TOKEN or GITHUB_ENTERPRISE_TOKEN on this server. Update those credentials, or remove the override and restart Threadlines before managing sign-in here.`;
  }
  return null;
}

function resolveRequestedHost(
  rawHost: string | undefined,
  operation: string,
): Effect.Effect<string, SourceControlProviderError> {
  if (rawHost === undefined || rawHost.trim().length === 0) {
    return Effect.succeed(DEFAULT_GITHUB_HOST);
  }
  const normalized = normalizeSourceControlAuthHost(rawHost);
  if (normalized === null) {
    return Effect.fail(
      authError(
        operation,
        "Enter a valid GitHub hostname (for example github.com or github.company.internal).",
      ),
    );
  }
  return Effect.succeed(normalized);
}

function hostMatches(left: string, right: string): boolean {
  const a = canonicalSourceControlHost(left) ?? left.toLowerCase();
  const b = canonicalSourceControlHost(right) ?? right.toLowerCase();
  return a === b;
}

/** The server owns the sign-in process, so reconnecting clients can resume its device prompt. */
export const make = Effect.fn("makeGitHubAuth")(function* (options: GitHubAuthOptions = {}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scope = yield* Effect.scope;
  const state = yield* Ref.make(authState("idle", null));
  const lock = yield* Semaphore.make(1);
  const commandAvailable = options.commandAvailable ?? isCommandAvailable;
  const environment = options.environment ?? (() => process.env);
  const onAuthChanged = options.onAuthChanged ?? Effect.void;
  let activeFiber: Fiber.Fiber<void> | null = null;

  const notifyAuthChanged = onAuthChanged.pipe(Effect.catch(() => Effect.void));

  const runCommand = Effect.fn("GitHubAuth.runCommand")(function* (
    args: ReadonlyArray<string>,
    runOptions: {
      readonly stdin?: string;
      readonly captureStdoutLimit?: number;
      readonly captureStderrLimit?: number;
      readonly onOutput?: (chunk: string) => Effect.Effect<void>;
    } = {},
  ) {
    const env = {
      ...environment(),
      ...THREADLINES_GITHUB_CLI_ENV,
      GH_PROMPT_DISABLED: "1",
      NO_COLOR: "1",
    };
    const plan = planCliSpawn("gh", args, env);
    const child = yield* spawner.spawn(
      ChildProcess.make(
        plan.command,
        [...plan.args],
        hideWindowsConsole({
          ...plan.options,
          env,
          extendEnv: false,
          stdin: runOptions.stdin !== undefined ? "pipe" : "ignore",
          forceKillAfter: "5 seconds",
        }),
      ),
    );
    yield* Effect.addFinalizer(() =>
      child
        .kill({ forceKillAfter: "5 seconds" })
        .pipe(Effect.timeoutOption("7 seconds"), Effect.ignore),
    );

    let stdout = "";
    let stderr = "";
    const stdoutLimit = runOptions.captureStdoutLimit ?? 0;
    const stderrLimit = runOptions.captureStderrLimit ?? 0;

    const writeStdin =
      runOptions.stdin === undefined
        ? Effect.void
        : Stream.run(Stream.encodeText(Stream.make(runOptions.stdin)), child.stdin);

    const readStdout =
      stdoutLimit > 0 || runOptions.onOutput
        ? child.stdout.pipe(
            Stream.decodeText(),
            Stream.runForEach((chunk) =>
              Effect.gen(function* () {
                if (stdoutLimit > 0 && stdout.length < stdoutLimit) {
                  stdout += chunk.slice(0, stdoutLimit - stdout.length);
                }
                if (runOptions.onOutput) {
                  yield* runOptions.onOutput(chunk);
                }
              }),
            ),
          )
        : Stream.runDrain(child.stdout);

    const readStderr =
      stderrLimit > 0 || runOptions.onOutput
        ? child.stderr.pipe(
            Stream.decodeText(),
            Stream.runForEach((chunk) =>
              Effect.gen(function* () {
                if (stderrLimit > 0 && stderr.length < stderrLimit) {
                  stderr += chunk.slice(0, stderrLimit - stderr.length);
                }
                if (runOptions.onOutput) {
                  yield* runOptions.onOutput(chunk);
                }
              }),
            ),
          )
        : Stream.runDrain(child.stderr);

    const [, , , exitCode] = yield* Effect.all(
      [writeStdin, readStdout, readStderr, child.exitCode],
      { concurrency: "unbounded" },
    );
    return {
      exitCode: Number(exitCode),
      stdout,
      stderr,
    };
  });

  const configureGitFailed = (host: string) =>
    new SourceControlProviderError({
      provider: "github",
      operation: "configureGit",
      detail: `Git is installed, but GitHub could not configure Git access. Run \`gh auth setup-git --hostname ${host}\` to use your GitHub account for Git.`,
    });

  const setupGitForHost = (host: string) =>
    runCommand(["auth", "setup-git", "--hostname", host]).pipe(
      Effect.scoped,
      Effect.timeout("30 seconds"),
      Effect.mapError(() => configureGitFailed(host)),
      Effect.flatMap(({ exitCode }) =>
        exitCode === 0 ? Effect.void : Effect.fail(configureGitFailed(host)),
      ),
    );

  const verifyCredentialForHost = (host: string) =>
    runCommand(["api", "--hostname", host, "user", "--silent"]).pipe(
      Effect.scoped,
      Effect.timeout("30 seconds"),
      Effect.map(({ exitCode }) => exitCode),
    );

  const fetchVerifiedLogin = (host: string) =>
    runCommand(["api", "--hostname", host, "user"], { captureStdoutLimit: 32_768 }).pipe(
      Effect.scoped,
      Effect.timeout("30 seconds"),
      Effect.map(({ exitCode, stdout }) => {
        if (exitCode !== 0) {
          return { ok: false as const, login: null };
        }
        const parsed = decodeGitHubUserLogin(stdout);
        const login = Option.isSome(parsed) ? parsed.value.login.trim() || null : null;
        return { ok: true as const, login };
      }),
    );

  const runBrowserSignIn = (host: string) => {
    const verificationUrl =
      buildGitHubDeviceVerificationUrl(host) ?? `https://${host}/login/device`;
    const hostLabel = host === DEFAULT_GITHUB_HOST ? "GitHub" : host;

    return Effect.gen(function* () {
      let output = "";
      // GitHub refuses a push that touches .github/workflows without `workflow`.
      const loginArgs = ["auth", "login", "--hostname", host, "--web", "--scopes", "workflow"];
      const { exitCode } = yield* runCommand(loginArgs, {
        onOutput: (chunk) =>
          Effect.gen(function* () {
            output = `${output}${chunk}`.slice(-AUTH_OUTPUT_LIMIT);
            // The CLI uses parentheses instead of a colon when clipboard copying is enabled.
            const userCode = /one-time code(?:\s*:\s*|\s*\()([A-Z0-9]{4}-[A-Z0-9]{4})\b/i.exec(
              output,
            )?.[1];
            if (userCode) {
              yield* Ref.update(state, (current) =>
                current.status === "running" && (current.host ?? DEFAULT_GITHUB_HOST) === host
                  ? {
                      ...current,
                      host,
                      userCode: userCode.toUpperCase(),
                      verificationUrl,
                      message: `Enter this code on ${hostLabel} to finish signing in.`,
                    }
                  : current,
              );
            }
          }),
      }).pipe(Effect.scoped);

      if (exitCode !== 0) {
        return yield* authError(
          "signIn",
          `Sign-in to ${hostLabel} did not finish. Try again and complete the browser step.`,
        );
      }

      // Local credentials already changed once `gh auth login` exited 0, so
      // invalidate caches before follow-up verification or git setup can fail.
      yield* notifyAuthChanged;

      // Check the active credential directly, without printing account data or tokens.
      const verified = yield* verifyCredentialForHost(host);
      if (verified !== 0) {
        return yield* authError(
          "signIn",
          `${hostLabel} could not verify the sign-in. Check your connection and try again.`,
        );
      }
      let message = `Signed in to ${hostLabel}.`;
      if (commandAvailable("git")) {
        const configured = yield* setupGitForHost(host).pipe(Effect.result);
        if (configured._tag === "Failure") {
          message =
            host === DEFAULT_GITHUB_HOST
              ? "Signed in to GitHub. Run `gh auth setup-git` to enable Git access with this account."
              : `Signed in to ${host}. Run \`gh auth setup-git --hostname ${host}\` to enable Git access with this account.`;
        }
      }
      yield* Ref.update(state, (current) =>
        current.status === "running" && (current.host ?? DEFAULT_GITHUB_HOST) === host
          ? authState("succeeded", message, host)
          : current,
      );
    }).pipe(
      Effect.timeoutOption("15 minutes"),
      Effect.flatMap((result) =>
        Option.isNone(result)
          ? Effect.fail(
              authError(
                "signIn",
                `Sign-in to ${hostLabel} timed out. Start again to get a new code.`,
              ),
            )
          : Effect.void,
      ),
      Effect.catch((error) =>
        Ref.update(state, (current) =>
          current.status === "running" && (current.host ?? DEFAULT_GITHUB_HOST) === host
            ? authState(
                "failed",
                isSourceControlProviderError(error)
                  ? error.detail
                  : "GitHub sign-in could not run. Check that GitHub CLI is installed and try again.",
                host,
              )
            : current,
        ),
      ),
    );
  };

  const inspectAccountsForHost = (operation: string, host: string) =>
    Effect.gen(function* () {
      const statusResult = yield* runCommand(["auth", "status", "--json", "hosts"], {
        captureStdoutLimit: STATUS_OUTPUT_LIMIT,
        captureStderrLimit: AUTH_OUTPUT_LIMIT,
      }).pipe(
        Effect.scoped,
        Effect.timeout("15 seconds"),
        Effect.mapError(() =>
          authError(operation, `Could not inspect GitHub CLI accounts for ${host}.`),
        ),
      );
      if (statusResult.exitCode !== 0 && /unknown flag:\s*--json/iu.test(statusResult.stderr)) {
        return yield* authError(
          operation,
          "Your installed GitHub CLI does not support `gh auth status --json`. Update GitHub CLI (v2.81.0 or newer) and try again.",
        );
      }
      const parsedStatus = parseGitHubAuthStatus(statusResult.stdout);
      if (!parsedStatus.parsed) {
        return yield* authError(
          operation,
          `Could not verify configured GitHub CLI accounts for ${host}.`,
        );
      }
      return parsedStatus.accounts.filter((entry) => hostMatches(entry.host, host));
    });

  return GitHubAuth.of({
    getState: Ref.get(state),
    // Git may be installed after GitHub sign-in, including across server restarts.
    configureGit: Effect.gen(function* () {
      if (!commandAvailable("git") || !commandAvailable("gh")) return;
      const verified = yield* verifyCredentialForHost(DEFAULT_GITHUB_HOST).pipe(
        Effect.catch(() => Effect.succeed(-1)),
      );
      if (verified === 0) yield* setupGitForHost(DEFAULT_GITHUB_HOST);
    }),
    start: (input?: StartGitHubAuthInput) =>
      Effect.gen(function* () {
        const host = yield* resolveRequestedHost(input?.host, "signIn");
        const current = yield* Ref.get(state);
        if (current.status === "running") {
          const activeHost = current.host ?? DEFAULT_GITHUB_HOST;
          if (activeHost === host) {
            return current;
          }
          return yield* authError(
            "signIn",
            `A GitHub sign-in is already in progress for ${activeHost}. Cancel it before signing in to ${host}.`,
          );
        }
        const envBlock = envOverrideForHost(environment(), host);
        if (envBlock !== null) {
          return yield* authError("signIn", envBlock);
        }
        if (!commandAvailable("gh")) {
          return yield* authError("signIn", "Install GitHub CLI before signing in.");
        }
        const hostLabel = host === DEFAULT_GITHUB_HOST ? "GitHub" : host;
        const next = authState("running", `Starting sign-in for ${hostLabel}...`, host);
        yield* Ref.set(state, next);
        activeFiber = yield* runBrowserSignIn(host).pipe(
          Effect.interruptible,
          Effect.forkIn(scope),
        );
        return next;
      }).pipe(lock.withPermits(1), Effect.uninterruptible),
    cancel: (input?: CancelGitHubAuthInput) =>
      Effect.gen(function* () {
        const current = yield* Ref.get(state);
        if (current.status !== "running") return;
        const activeHost = current.host ?? DEFAULT_GITHUB_HOST;
        const requestedHost =
          input?.host !== undefined
            ? normalizeSourceControlAuthHost(input.host)
            : DEFAULT_GITHUB_HOST;
        if (requestedHost === null || requestedHost !== activeHost) {
          return;
        }
        yield* Ref.set(state, authState("cancelled", "GitHub sign-in cancelled.", activeHost));
        if (activeFiber) {
          yield* Fiber.interrupt(activeFiber);
          activeFiber = null;
        }
      }).pipe(lock.withPermits(1), Effect.uninterruptible),
    signInWithToken: (input) =>
      Effect.gen(function* () {
        const host = yield* resolveRequestedHost(input.host, "signInWithToken");
        const token = input.token.trim();
        if (token.length === 0 || CONTROL_CHAR_PATTERN.test(token)) {
          return yield* authError(
            "signInWithToken",
            "Enter a valid personal access token without line breaks.",
          );
        }
        const envBlock = envOverrideForHost(environment(), host);
        if (envBlock !== null) {
          return yield* authError("signInWithToken", envBlock);
        }
        if (!commandAvailable("gh")) {
          return yield* authError("signInWithToken", "Install GitHub CLI before signing in.");
        }
        const current = yield* Ref.get(state);
        if (current.status === "running" && (current.host ?? DEFAULT_GITHUB_HOST) === host) {
          return yield* authError(
            "signInWithToken",
            `Cancel the in-progress browser sign-in for ${host} before signing in with a token.`,
          );
        }

        const loginResult = yield* runCommand(
          ["auth", "login", "--hostname", host, "--with-token"],
          {
            stdin: `${token}\n`,
          },
        ).pipe(
          Effect.scoped,
          Effect.timeout("30 seconds"),
          Effect.mapError(() =>
            authError(
              "signInWithToken",
              `Could not sign in to ${host} with that token. Check the hostname, token, and connection, then try again.`,
            ),
          ),
        );
        if (loginResult.exitCode !== 0) {
          return yield* authError(
            "signInWithToken",
            `GitHub CLI rejected the token for ${host}. Check that the token is valid and has repo and read:org scopes.`,
          );
        }

        // `gh auth login --with-token` already updated local credentials on exit 0.
        yield* notifyAuthChanged;

        const verified = yield* fetchVerifiedLogin(host).pipe(
          Effect.mapError(() =>
            authError(
              "signInWithToken",
              `Could not verify the signed-in account on ${host}. Check your connection and try again.`,
            ),
          ),
        );
        if (!verified.ok) {
          return yield* authError(
            "signInWithToken",
            `GitHub CLI saved the token for ${host}, but verifying the account failed. Check the token scopes and try again.`,
          );
        }

        const hostLabel = host === DEFAULT_GITHUB_HOST ? "GitHub" : host;
        let message = verified.login
          ? `Signed in to ${hostLabel} as ${verified.login}.`
          : `Signed in to ${hostLabel}.`;
        if (commandAvailable("git")) {
          const configured = yield* setupGitForHost(host).pipe(Effect.result);
          if (configured._tag === "Failure") {
            message = `${message} Run \`gh auth setup-git --hostname ${host}\` to enable Git access.`;
          }
        }
        return {
          provider: "github",
          host,
          account: verified.login,
          message,
        } satisfies SourceControlHostAuthResult;
      }).pipe(lock.withPermits(1)),
    signOut: (input) =>
      Effect.gen(function* () {
        const host = yield* resolveRequestedHost(input.host, "signOut");
        const requestedAccount = input.account?.trim();
        if (
          requestedAccount !== undefined &&
          requestedAccount.length > 0 &&
          !isValidSourceControlAccountLogin(requestedAccount)
        ) {
          return yield* authError("signOut", "Invalid GitHub account name.");
        }
        const envBlock = envOverrideForHost(environment(), host);
        if (envBlock !== null) {
          return yield* authError("signOut", envBlock);
        }
        if (!commandAvailable("gh")) {
          return yield* authError("signOut", "GitHub CLI is not installed on this server.");
        }

        const hostAccounts = yield* inspectAccountsForHost("signOut", host);
        if (hostAccounts.length === 0) {
          return yield* authError("signOut", `No GitHub CLI account is configured for ${host}.`);
        }

        const matchedAccount =
          requestedAccount !== undefined && requestedAccount.length > 0
            ? hostAccounts.find(
                (entry) => entry.account.toLowerCase() === requestedAccount.toLowerCase(),
              )
            : hostAccounts.length === 1
              ? hostAccounts[0]
              : undefined;

        if (!matchedAccount) {
          return yield* authError(
            "signOut",
            requestedAccount
              ? `GitHub account "${requestedAccount}" is not configured for ${host}.`
              : `Multiple GitHub accounts are configured for ${host}. Choose the account to sign out.`,
          );
        }
        if (matchedAccount.source === "env") {
          return yield* authError(
            "signOut",
            `GitHub credentials for ${host} are provided by server environment variables and cannot be signed out from Threadlines.`,
          );
        }
        if (!isValidSourceControlAccountLogin(matchedAccount.account)) {
          return yield* authError(
            "signOut",
            `Could not safely pass account name for ${host} to GitHub CLI.`,
          );
        }

        const baseLogoutArgs = [
          "auth",
          "logout",
          "--hostname",
          host,
          "--user",
          matchedAccount.account,
        ];
        // Local-only logout removes credentials on this computer without revoking
        // OAuth tokens that may be shared elsewhere, and succeeds even offline.
        let logoutResult = yield* runCommand([...baseLogoutArgs, "--no-revoke"], {
          captureStderrLimit: AUTH_OUTPUT_LIMIT,
        }).pipe(
          Effect.scoped,
          Effect.timeout("30 seconds"),
          Effect.mapError(() => authError("signOut", `Could not sign out of ${host}.`)),
        );
        if (
          logoutResult.exitCode !== 0 &&
          /unknown flag:\s*--no-revoke/iu.test(logoutResult.stderr)
        ) {
          logoutResult = yield* runCommand(baseLogoutArgs, {
            captureStderrLimit: AUTH_OUTPUT_LIMIT,
          }).pipe(
            Effect.scoped,
            Effect.timeout("30 seconds"),
            Effect.mapError(() => authError("signOut", `Could not sign out of ${host}.`)),
          );
        }
        if (logoutResult.exitCode !== 0) {
          return yield* authError(
            "signOut",
            `GitHub CLI could not sign out ${matchedAccount.account} from ${host}.`,
          );
        }

        yield* notifyAuthChanged;
        return {
          provider: "github",
          host,
          account: matchedAccount.account,
          message: `Signed out ${matchedAccount.account} from ${host}.`,
        } satisfies SourceControlHostAuthResult;
      }).pipe(lock.withPermits(1)),
    switchAccount: (input) =>
      Effect.gen(function* () {
        const host = yield* resolveRequestedHost(input.host, "switchAccount");
        const requestedAccount = input.account.trim();
        if (requestedAccount.length === 0 || !isValidSourceControlAccountLogin(requestedAccount)) {
          return yield* authError("switchAccount", "Invalid GitHub account name.");
        }
        const envBlock = envOverrideForHost(environment(), host);
        if (envBlock !== null) {
          return yield* authError("switchAccount", envBlock);
        }
        if (!commandAvailable("gh")) {
          return yield* authError("switchAccount", "GitHub CLI is not installed on this server.");
        }
        const current = yield* Ref.get(state);
        if (
          current.status === "running" &&
          hostMatches(current.host ?? DEFAULT_GITHUB_HOST, host)
        ) {
          return yield* authError(
            "switchAccount",
            `Cancel the in-progress browser sign-in for ${host} before switching accounts.`,
          );
        }

        const hostAccounts = yield* inspectAccountsForHost("switchAccount", host);
        if (hostAccounts.length === 0) {
          return yield* authError(
            "switchAccount",
            `No GitHub CLI account is configured for ${host}.`,
          );
        }
        if (hostAccounts.some((entry) => entry.source === "env")) {
          return yield* authError(
            "switchAccount",
            `GitHub credentials for ${host} are provided by server environment variables, so switching CLI accounts would not take effect.`,
          );
        }

        const matchedAccount = hostAccounts.find(
          (entry) => entry.account.toLowerCase() === requestedAccount.toLowerCase(),
        );
        if (!matchedAccount) {
          return yield* authError(
            "switchAccount",
            `GitHub account "${requestedAccount}" is not configured for ${host}.`,
          );
        }
        if (!matchedAccount.authenticated) {
          return yield* authError(
            "switchAccount",
            `GitHub account "${matchedAccount.account}" on ${host} needs to be signed in again before switching to it.`,
          );
        }
        if (!isValidSourceControlAccountLogin(matchedAccount.account)) {
          return yield* authError(
            "switchAccount",
            `Could not safely pass account name for ${host} to GitHub CLI.`,
          );
        }
        if (matchedAccount.active) {
          return {
            provider: "github",
            host,
            account: matchedAccount.account,
            message: `Already using ${matchedAccount.account} on ${host}.`,
          } satisfies SourceControlHostAuthResult;
        }

        const switchResult = yield* runCommand(
          ["auth", "switch", "--hostname", host, "--user", matchedAccount.account],
          {
            captureStderrLimit: AUTH_OUTPUT_LIMIT,
          },
        ).pipe(
          Effect.scoped,
          Effect.timeout("30 seconds"),
          Effect.mapError(() =>
            authError(
              "switchAccount",
              `Could not switch GitHub CLI to ${matchedAccount.account} on ${host}.`,
            ),
          ),
        );
        if (switchResult.exitCode !== 0) {
          if (/unknown command\s+"?switch"?/iu.test(switchResult.stderr)) {
            return yield* authError(
              "switchAccount",
              "Your installed GitHub CLI does not support account switching. Update GitHub CLI (v2.81.0 or newer) and try again.",
            );
          }
          return yield* authError(
            "switchAccount",
            `GitHub CLI could not switch to ${matchedAccount.account} on ${host}.`,
          );
        }

        yield* notifyAuthChanged;
        if (commandAvailable("git")) {
          yield* setupGitForHost(host).pipe(Effect.catch(() => Effect.void));
        }

        return {
          provider: "github",
          host,
          account: matchedAccount.account,
          message: `Switched ${host} to ${matchedAccount.account}.`,
        } satisfies SourceControlHostAuthResult;
      }).pipe(lock.withPermits(1)),
  });
});

export const layer = Layer.effect(GitHubAuth, make());
