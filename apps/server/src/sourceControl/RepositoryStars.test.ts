import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";

import type * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  AnalyticsService,
  type AnalyticsServiceShape,
} from "../telemetry/Services/AnalyticsService.ts";
import * as GitHubCli from "./GitHubCli.ts";
import * as RepositoryStars from "./RepositoryStars.ts";

const output = (stdout: string): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const ghFailure = (detail: string) =>
  new GitHubCli.GitHubCliError({ operation: "execute", detail });

interface AccountRecord {
  readonly login: string;
  readonly token: string;
  starred: boolean;
  sponsoring?: boolean;
}

function fakeGitHub(options: {
  accounts: Record<string, AccountRecord>;
  activeAccount: string | null;
  onPut?: (
    account: AccountRecord,
    switchActive: (next: string | null) => void,
  ) => Effect.Effect<VcsProcess.VcsProcessOutput, GitHubCli.GitHubCliError>;
  onGraphQl?: (
    account: AccountRecord,
  ) => Effect.Effect<VcsProcess.VcsProcessOutput, GitHubCli.GitHubCliError>;
  noCli?: boolean;
  analyticsEnabled?: () => boolean;
}) {
  let active = options.activeAccount;
  const calls: Array<{ readonly args: ReadonlyArray<string>; readonly token?: string }> = [];
  const analyticsEvents: Array<{
    readonly event: string;
    readonly properties: Readonly<Record<string, unknown>> | undefined;
  }> = [];

  const analyticsLayer = Layer.succeed(AnalyticsService, {
    record: (event, properties) =>
      Effect.sync(() => {
        analyticsEvents.push({ event, properties });
      }),
    flush: Effect.void,
    ...(options.analyticsEnabled !== undefined
      ? {
          consent: {
            isEnabledSync: options.analyticsEnabled,
            onDisabled: () => () => undefined,
          },
        }
      : {}),
  } satisfies AnalyticsServiceShape);

  const findByToken = (token: string | undefined): AccountRecord | undefined =>
    Object.values(options.accounts).find((entry) => entry.token === token);

  const execute: GitHubCli.GitHubCliShape["execute"] = (input) => {
    calls.push({
      args: input.args,
      ...(input.token !== undefined ? { token: input.token } : {}),
    });
    if (options.noCli) {
      return Effect.fail(ghFailure("GitHub CLI (`gh`) is required but not available on PATH."));
    }
    if (input.args[0] === "auth" && input.args[1] === "token") {
      const userIdx = input.args.indexOf("--user");
      const requestedUser = userIdx >= 0 ? input.args[userIdx + 1] : undefined;
      if (requestedUser !== undefined) {
        const account = options.accounts[requestedUser.toLowerCase()];
        return account
          ? Effect.succeed(output(`${account.token}\n`))
          : Effect.fail(ghFailure("no oauth token"));
      }
      const current = active ? options.accounts[active.toLowerCase()] : undefined;
      return current
        ? Effect.succeed(output(`${current.token}\n`))
        : Effect.fail(ghFailure("GitHub CLI is not authenticated. Run `gh auth login` and retry."));
    }
    assert.deepStrictEqual(input.args.slice(0, 3), ["api", "--hostname", "github.com"]);
    const account = findByToken(input.token);
    if (!account) {
      return Effect.fail(ghFailure("gh: Bad credentials (HTTP 401)"));
    }
    if (input.args[3] === "graphql") {
      if (options.onGraphQl) {
        return options.onGraphQl(account);
      }
      return Effect.succeed(
        output(
          JSON.stringify({
            data: {
              viewer: { login: account.login },
              repository: { viewerHasStarred: account.starred },
              organization: { viewerIsSponsoring: account.sponsoring === true },
            },
          }),
        ),
      );
    }
    if (input.args[3] === "user") {
      return Effect.succeed(output(`${account.login}\n`));
    }
    if (input.args[3] === "user/starred/Threadlines/threadlines") {
      return account.starred
        ? Effect.succeed(output(""))
        : Effect.fail(ghFailure("gh: Not Found (HTTP 404)"));
    }
    if (
      input.args[3] === "--method" &&
      input.args[4] === "PUT" &&
      input.args[5] === "user/starred/Threadlines/threadlines"
    ) {
      if (options.onPut) {
        return options.onPut(account, (next) => {
          active = next;
        });
      }
      account.starred = true;
      return Effect.succeed(output(""));
    }
    return Effect.die(new Error(`unexpected gh call: ${input.args.join(" ")}`));
  };

  return {
    calls,
    analyticsEvents,
    setActive(next: string | null) {
      active = next;
    },
    service: RepositoryStars.make().pipe(
      Effect.provide(Layer.mergeAll(Layer.mock(GitHubCli.GitHubCli)({ execute }), analyticsLayer)),
    ),
  };
}

it.effect("checks starred and sponsoring status and stars with a pinned credential", () =>
  Effect.gen(function* () {
    const github = fakeGitHub({
      accounts: {
        octocat: { login: "octocat", token: "tok-octocat", starred: false, sponsoring: true },
        workbot: { login: "workbot", token: "tok-workbot", starred: true, sponsoring: false },
      },
      activeAccount: "octocat",
    });
    const stars = yield* github.service;

    assert.deepStrictEqual(yield* stars.getStatus, {
      status: "signedIn",
      login: "octocat",
      starred: false,
      sponsoring: true,
    });

    const result = yield* stars.star({ login: "octocat" });
    assert.deepStrictEqual(result, { status: "starred", login: "octocat" });
    assert.deepStrictEqual(yield* stars.getStatus, {
      status: "signedIn",
      login: "octocat",
      starred: true,
      sponsoring: true,
    });
    assert.strictEqual(
      github.calls.filter((call) => call.token === "tok-octocat").length >= 4,
      true,
    );
  }),
);

it.effect("falls back to REST star check when GraphQL is rejected for a restricted token", () =>
  Effect.gen(function* () {
    const github = fakeGitHub({
      accounts: {
        octocat: { login: "octocat", token: "tok-octocat", starred: true },
      },
      activeAccount: "octocat",
      onGraphQl: () =>
        Effect.fail(ghFailure("gh: Resource not accessible by personal access token (HTTP 403)")),
    });
    const stars = yield* github.service;

    assert.deepStrictEqual(yield* stars.getStatus, {
      status: "signedIn",
      login: "octocat",
      starred: true,
    });
  }),
);

it.effect("refuses to star when the pinned credential resolves to a different account", () =>
  Effect.gen(function* () {
    const github = fakeGitHub({
      accounts: {
        workbot: { login: "workbot", token: "tok-workbot", starred: false },
      },
      activeAccount: "workbot",
    });
    const stars = yield* github.service;

    const result = yield* stars.star({ login: "octocat" });
    assert.deepStrictEqual(result, { status: "accountMismatch", activeLogin: "workbot" });
    assert.strictEqual(
      github.calls.some((call) => call.args.includes("PUT")),
      false,
    );
  }),
);

it.effect(
  "confirms a dropped PUT response against the same pinned credential even if active gh switches",
  () =>
    Effect.gen(function* () {
      const github = fakeGitHub({
        accounts: {
          octocat: { login: "octocat", token: "tok-octocat", starred: false },
          workbot: { login: "workbot", token: "tok-workbot", starred: true },
        },
        activeAccount: "octocat",
        onPut: (account, switchActive) => {
          // Active account switches mid-call while PUT times out without starring.
          switchActive("workbot");
          assert.strictEqual(account.login, "octocat");
          return Effect.fail(ghFailure("error connecting to api.github.com: timeout"));
        },
      });
      const stars = yield* github.service;

      const result = yield* stars.star({ login: "octocat" });
      // Recovery GET used tok-octocat (not workbot), so it must report uncertain, not starred.
      assert.strictEqual(result.status, "uncertain");
    }),
);

it.effect("confirms a timed-out PUT as starred when the same pinned credential shows 204", () =>
  Effect.gen(function* () {
    const github = fakeGitHub({
      accounts: {
        octocat: { login: "octocat", token: "tok-octocat", starred: false },
      },
      activeAccount: "octocat",
      onPut: (account) => {
        account.starred = true;
        return Effect.fail(ghFailure("error connecting to api.github.com: EOF"));
      },
    });
    const stars = yield* github.service;

    const result = yield* stars.star({ login: "octocat" });
    assert.deepStrictEqual(result, { status: "starred", login: "octocat" });
  }),
);

it.effect("classifies 403 scope errors as permissionDenied and 429 as unavailable", () =>
  Effect.gen(function* () {
    const denied = fakeGitHub({
      accounts: { octocat: { login: "octocat", token: "tok-octocat", starred: false } },
      activeAccount: "octocat",
      onPut: () =>
        Effect.fail(ghFailure("gh: Resource not accessible by personal access token (HTTP 403)")),
    });
    const deniedResult = yield* (yield* denied.service).star({ login: "octocat" });
    assert.strictEqual(deniedResult.status, "permissionDenied");

    const limited = fakeGitHub({
      accounts: { octocat: { login: "octocat", token: "tok-octocat", starred: false } },
      activeAccount: "octocat",
      onPut: () => Effect.fail(ghFailure("gh: API rate limit exceeded (HTTP 403)")),
    });
    const limitedResult = yield* (yield* limited.service).star({ login: "octocat" });
    assert.strictEqual(limitedResult.status, "unavailable");
  }),
);

it.effect("reports noGitHubCli and signedOut cleanly", () =>
  Effect.gen(function* () {
    const noCli = fakeGitHub({ accounts: {}, activeAccount: null, noCli: true });
    assert.deepStrictEqual(yield* (yield* noCli.service).getStatus, { status: "noGitHubCli" });

    const signedOut = fakeGitHub({ accounts: {}, activeAccount: null });
    assert.deepStrictEqual(yield* (yield* signedOut.service).getStatus, { status: "signedOut" });
  }),
);

it.effect(
  "records anonymous star status once per change without leaking logins or sponsorship",
  () =>
    Effect.gen(function* () {
      let enabled = false;
      const github = fakeGitHub({
        accounts: {
          octocat: { login: "octocat", token: "tok-octocat", starred: false, sponsoring: true },
        },
        activeAccount: "octocat",
        analyticsEnabled: () => enabled,
      });
      const stars = yield* github.service;

      // While opted out, status checks emit nothing and do not lock the dedup key.
      yield* stars.getStatus;
      assert.deepStrictEqual(github.analyticsEvents, []);

      enabled = true;
      yield* stars.getStatus;
      yield* stars.getStatus;
      assert.deepStrictEqual(github.analyticsEvents, [
        {
          event: "github_star.status",
          properties: { ghStatus: "signed_in", starred: false },
        },
      ]);

      // Starring emits github_star.attempted; the next getStatus reports the status change.
      yield* stars.star({ login: "octocat", placement: "popup" });
      yield* stars.getStatus;
      yield* stars.getStatus;
      assert.deepStrictEqual(github.analyticsEvents, [
        {
          event: "github_star.status",
          properties: { ghStatus: "signed_in", starred: false },
        },
        {
          event: "github_star.attempted",
          properties: { placement: "popup", outcome: "starred", retry: false },
        },
        {
          event: "github_star.status",
          properties: { ghStatus: "signed_in", starred: true },
        },
      ]);

      // Signing out changes the status, so a new github_star.status event is emitted.
      github.setActive(null);
      yield* stars.getStatus;
      assert.deepStrictEqual(github.analyticsEvents[3], {
        event: "github_star.status",
        properties: { ghStatus: "signed_out" },
      });
    }),
);

it.effect("records categorized attempt outcomes and client telemetry events without PII", () =>
  Effect.gen(function* () {
    const github = fakeGitHub({
      accounts: {
        octocat: { login: "octocat", token: "tok-octocat", starred: false },
      },
      activeAccount: "octocat",
      onPut: () => Effect.fail(ghFailure("gh: API rate limit exceeded (HTTP 403)")),
    });
    const stars = yield* github.service;

    yield* stars.star({ login: "octocat", placement: "settings", retry: true });
    yield* stars.star({ login: "bad login!" });
    yield* stars.recordEvent({ kind: "prompt_eligible" });
    yield* stars.recordEvent({ kind: "prompt_skipped_already_starred" });
    yield* stars.recordEvent({ kind: "prompt_shown", mode: "one_click" });
    yield* stars.recordEvent({
      kind: "prompt_shown",
      mode: "external_link",
      ghStatus: "no_github_cli",
      repeat: true,
    });
    yield* stars.recordEvent({ kind: "prompt_dismissed" });
    yield* stars.recordEvent({
      kind: "link_clicked",
      placement: "popup",
      target: "star",
      fallback: true,
    });
    yield* stars.recordEvent({
      kind: "link_clicked",
      placement: "empty_state",
      target: "sponsor",
    });

    assert.deepStrictEqual(github.analyticsEvents, [
      {
        event: "github_star.attempted",
        properties: {
          placement: "settings",
          outcome: "unavailable",
          retry: true,
          unavailableReason: "rate_limited",
        },
      },
      {
        event: "github_star.attempted",
        properties: {
          placement: "unknown",
          outcome: "unavailable",
          retry: false,
          unavailableReason: "invalid_login",
        },
      },
      { event: "github_star.prompt.eligible", properties: {} },
      { event: "github_star.prompt.skipped", properties: { reason: "already_starred" } },
      {
        event: "github_star.prompt.shown",
        properties: { mode: "one_click", ghStatus: "signed_in", repeat: false },
      },
      {
        event: "github_star.prompt.shown",
        properties: { mode: "external_link", ghStatus: "no_github_cli", repeat: true },
      },
      { event: "github_star.prompt.dismissed", properties: {} },
      {
        event: "github_star.link.clicked",
        properties: { placement: "popup", target: "star", fallback: true },
      },
      {
        event: "github_star.link.clicked",
        properties: { placement: "empty_state", target: "sponsor" },
      },
    ]);
  }),
);
