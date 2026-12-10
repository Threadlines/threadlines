import {
  SourceControlProviderError,
  TrimmedNonEmptyString,
  type SourceControlHostAuthResult,
} from "@threadlines/contracts";
import { hideWindowsConsole } from "@threadlines/shared/childProcess";
import { isCommandAvailable } from "@threadlines/shared/shell";
import { normalizeSourceControlAuthHost } from "@threadlines/shared/sourceControl";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { planCliSpawn } from "../cliSpawn.ts";

const DEFAULT_GITLAB_HOST = "gitlab.com";
const CONTROL_CHAR_PATTERN = /[\r\n\0]/u;
const NO_REDIRECT_FETCH_INIT: globalThis.RequestInit = { redirect: "manual" };

const GitLabUserSchema = Schema.Struct({
  username: TrimmedNonEmptyString,
});

export interface GitLabAuthShape {
  readonly signInWithToken: (input: {
    readonly host?: string;
    readonly token: string;
  }) => Effect.Effect<SourceControlHostAuthResult, SourceControlProviderError>;
  readonly signOut: (input: {
    readonly host: string;
  }) => Effect.Effect<SourceControlHostAuthResult, SourceControlProviderError>;
}

export class GitLabAuth extends Context.Service<GitLabAuth, GitLabAuthShape>()(
  "threadlines/source-control/GitLabAuth",
) {}

interface GitLabAuthOptions {
  readonly commandAvailable?: (command: string) => boolean;
  readonly environment?: () => NodeJS.ProcessEnv;
  readonly onAuthChanged?: Effect.Effect<void>;
}

const authError = (operation: string, detail: string) =>
  new SourceControlProviderError({ provider: "gitlab", operation, detail });

function envOverrideForHost(env: NodeJS.ProcessEnv, host: string): string | null {
  const hasEnvToken = Boolean(
    env.GITLAB_TOKEN || env.GLAB_TOKEN || env.OAUTH_TOKEN || env.GITLAB_ACCESS_TOKEN,
  );
  if (!hasEnvToken) {
    return null;
  }
  const envHost = env.GITLAB_HOST ? normalizeSourceControlAuthHost(env.GITLAB_HOST) : null;
  if (envHost === null || envHost === host) {
    return `GitLab credentials for ${host} are set through server environment variables (GITLAB_TOKEN / GLAB_TOKEN). Update or remove the override and restart Threadlines before managing sign-in here.`;
  }
  return null;
}

function resolveRequestedHost(
  rawHost: string | undefined,
  operation: string,
): Effect.Effect<string, SourceControlProviderError> {
  if (rawHost === undefined || rawHost.trim().length === 0) {
    return Effect.succeed(DEFAULT_GITLAB_HOST);
  }
  const normalized = normalizeSourceControlAuthHost(rawHost);
  if (normalized === null) {
    return Effect.fail(
      authError(
        operation,
        "Enter a valid GitLab hostname (for example gitlab.com or gitlab.company.internal).",
      ),
    );
  }
  return Effect.succeed(normalized);
}

/** Manages GitLab CLI (`glab`) token sign-in and per-host sign-out. */
export const make = Effect.fn("makeGitLabAuth")(function* (options: GitLabAuthOptions = {}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const lock = yield* Semaphore.make(1);
  const commandAvailable = options.commandAvailable ?? isCommandAvailable;
  const environment = options.environment ?? (() => process.env);
  const onAuthChanged = options.onAuthChanged ?? Effect.void;

  const notifyAuthChanged = onAuthChanged.pipe(Effect.catch(() => Effect.void));

  const runGlab = Effect.fn("GitLabAuth.runGlab")(function* (
    args: ReadonlyArray<string>,
    stdin?: string,
  ) {
    const env = {
      ...environment(),
      NO_PROMPT: "1",
      NO_COLOR: "1",
      GLAB_CHECK_UPDATE: "false",
    };
    const plan = planCliSpawn("glab", args, env);
    const child = yield* spawner.spawn(
      ChildProcess.make(
        plan.command,
        [...plan.args],
        hideWindowsConsole({
          ...plan.options,
          env,
          extendEnv: false,
          stdin: stdin !== undefined ? "pipe" : "ignore",
          forceKillAfter: "5 seconds",
        }),
      ),
    );
    yield* Effect.addFinalizer(() =>
      child
        .kill({ forceKillAfter: "5 seconds" })
        .pipe(Effect.timeoutOption("7 seconds"), Effect.ignore),
    );

    const writeStdin =
      stdin === undefined
        ? Effect.void
        : Stream.run(Stream.encodeText(Stream.make(stdin)), child.stdin);

    const [, , , exitCode] = yield* Effect.all(
      [writeStdin, Stream.runDrain(child.stdout), Stream.runDrain(child.stderr), child.exitCode],
      { concurrency: "unbounded" },
    );
    return Number(exitCode);
  });

  // Verify the candidate token against the GitLab REST API before invoking
  // `glab auth login --stdin`, because `glab` writes stdin tokens without
  // validating them and would otherwise clobber a working credential.
  const verifyTokenBeforeLogin = (host: string, token: string) =>
    httpClient
      .execute(
        HttpClientRequest.get(`https://${host}/api/v4/user`).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.setHeader("PRIVATE-TOKEN", token),
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT_FETCH_INIT),
        Effect.timeout("15 seconds"),
        Effect.mapError(() =>
          authError(
            "signInWithToken",
            `Could not reach ${host} to verify this token. Check the hostname and your connection, then try again.`,
          ),
        ),
        Effect.flatMap((response) => {
          if (response.status >= 200 && response.status < 300) {
            return HttpClientResponse.schemaBodyJson(GitLabUserSchema)(response).pipe(
              Effect.map((user) => user.username),
              Effect.mapError(() =>
                authError(
                  "signInWithToken",
                  `${host} did not return a valid GitLab user response. Check the hostname and sign-in requirements.`,
                ),
              ),
            );
          }
          if (response.status >= 300 && response.status < 400) {
            return Effect.fail(
              authError(
                "signInWithToken",
                `GitLab redirected the verification request for ${host}. Check that you entered the canonical GitLab hostname.`,
              ),
            );
          }
          if (response.status === 401 || response.status === 403) {
            return Effect.fail(
              authError(
                "signInWithToken",
                `GitLab rejected this token for ${host}. Check that it is valid and includes the api or read_api scope.`,
              ),
            );
          }
          return Effect.fail(
            authError(
              "signInWithToken",
              `Could not verify this token with ${host} (HTTP ${response.status}). Check the hostname and try again.`,
            ),
          );
        }),
      );

  return GitLabAuth.of({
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
        if (!commandAvailable("glab")) {
          return yield* authError(
            "signInWithToken",
            "Install GitLab CLI (`glab`) before signing in.",
          );
        }

        const verifiedUsername = yield* verifyTokenBeforeLogin(host, token);

        const exitCode = yield* runGlab(
          ["auth", "login", "--hostname", host, "--stdin"],
          `${token}\n`,
        ).pipe(
          Effect.scoped,
          Effect.timeout("30 seconds"),
          Effect.mapError(() =>
            authError(
              "signInWithToken",
              `GitLab CLI could not store credentials for ${host}. Check that glab is installed and try again.`,
            ),
          ),
        );
        if (exitCode !== 0) {
          return yield* authError(
            "signInWithToken",
            `GitLab CLI could not complete sign-in for ${host}.`,
          );
        }

        yield* notifyAuthChanged;
        const hostLabel = host === DEFAULT_GITLAB_HOST ? "GitLab" : host;
        return {
          provider: "gitlab",
          host,
          account: verifiedUsername,
          message: `Signed in to ${hostLabel} as ${verifiedUsername}.`,
        } satisfies SourceControlHostAuthResult;
      }).pipe(lock.withPermits(1)),
    signOut: (input) =>
      Effect.gen(function* () {
        const host = yield* resolveRequestedHost(input.host, "signOut");
        const envBlock = envOverrideForHost(environment(), host);
        if (envBlock !== null) {
          return yield* authError("signOut", envBlock);
        }
        if (!commandAvailable("glab")) {
          return yield* authError(
            "signOut",
            "GitLab CLI (`glab`) is not installed on this server.",
          );
        }

        const exitCode = yield* runGlab(["auth", "logout", "--hostname", host]).pipe(
          Effect.scoped,
          Effect.timeout("30 seconds"),
          Effect.mapError(() => authError("signOut", `Could not sign out of ${host}.`)),
        );
        if (exitCode !== 0) {
          return yield* authError("signOut", `GitLab CLI could not sign out of ${host}.`);
        }

        yield* notifyAuthChanged;
        return {
          provider: "gitlab",
          host,
          account: null,
          message: `Signed out of ${host}.`,
        } satisfies SourceControlHostAuthResult;
      }).pipe(lock.withPermits(1)),
  });
});

export const layer = Layer.effect(GitLabAuth, make());
