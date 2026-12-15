import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { AntigravityAuthMethod, ServerProvider } from "@threadlines/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import { makeLaunchGate, type LaunchGate } from "../managedRuntime/LaunchGate.ts";
import { antigravityTokenPath } from "./AntigravityProfile.ts";
import { antigravitySettingsPath } from "./AntigravitySignInMethod.ts";
import { usageLimitForModel, usageScopeHoldsModel } from "@threadlines/shared/usageLimits";
import type * as Duration from "effect/Duration";

import {
  ANTIGRAVITY_USAGE_EXPIRED_DETAIL,
  ANTIGRAVITY_USAGE_FAILED_DETAIL,
  ANTIGRAVITY_USAGE_USER_AGENT,
  antigravityCliUsageWindows,
  antigravityUsageUserAgent,
  makeAntigravityCliUsageRunner,
  makeAntigravityUsageReader,
  parseAntigravityCliUsageStdout,
  UsageRequestError,
  withAntigravityUsage,
  type AntigravityCliUsageResult,
  type AntigravityCliUsageRunner,
} from "./AntigravityUsage.ts";

const ACCESS_TOKEN = "ya29.secret-access-token";
const REFRESH_TOKEN = "1//secret-refresh-token";

/** Real `agy usage --json` payload shape from Antigravity CLI 1.5.23. */
const CLI_USAGE_PAYLOAD = {
  conversation_id: "",
  status: "SUCCESS",
  response: "",
  duration_seconds: 0,
  num_turns: 0,
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0,
  },
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen, Orchestrator",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              description: "You have used some of your weekly limit.",
              window: "weekly",
              remaining_fraction: 0.96,
              reset_time: "2026-10-12T19:41:43Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              description: "You have used some of your 5-hour limit.",
              window: "5h",
              remaining_fraction: 0.91,
              reset_time: "2026-10-09T16:06:01Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0,
              reset_time: "2026-10-10T15:28:22Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.44,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
};

const cliEnvelope = (data: Record<string, unknown>, status = "SUCCESS") => ({
  conversation_id: "",
  status,
  command: {
    name: "usage",
    data,
  },
});

/** An Enterprise answer: one group of per-model buckets with no window length. */
const ENTERPRISE_CLI_USAGE = cliEnvelope({
  groups: [
    {
      name: "All Models",
      buckets: [
        { id: "gemini-3.1-pro-high", remaining_fraction: 0.5 },
        { id: "gemini-3.1-pro-low", remaining_fraction: 0.75 },
        {
          id: "gemini-4-argon-high",
          remaining_fraction: 0.1,
          reset_time: "2026-11-24T00:00:00Z",
        },
        { id: "claude-opus-5-5-high", remaining_fraction: 1 },
        { id: "claude-sonnet-5-5", remaining_fraction: 0.3 },
        { id: "gpt-6-2-high", remaining_fraction: 0.9, disabled: true },
        { id: "gpt-6-1", remaining_fraction: 0.95 },
      ],
    },
  ],
});

/** Cloud Code summary shape returned by `v1internal:claimBankedQuotaReset` and banked-reset polls. */
const SUMMARY = {
  groups: [
    {
      displayName: "Gemini Models",
      buckets: [
        {
          bucketId: "gemini-weekly",
          window: "weekly",
          remainingFraction: 0.96,
          resetTime: "2026-10-12T19:41:43Z",
        },
        {
          bucketId: "gemini-5h",
          window: "5h",
          remainingFraction: 0.91,
          resetTime: "2026-10-09T16:06:01Z",
        },
      ],
    },
    {
      displayName: "Claude and GPT models",
      buckets: [
        {
          bucketId: "3p-weekly",
          window: "weekly",
          remainingFraction: 0,
          resetTime: "2026-10-10T15:28:22Z",
        },
        { bucketId: "3p-5h", window: "5h", remainingFraction: 0.44 },
      ],
    },
  ],
};

interface Answer {
  readonly status?: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

type Route = (url: URL) => Answer | "hang";

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
}

/** A stand-in for Google HTTP endpoints (banked resets, claim, userinfo). */
function stubFetch(route: Route) {
  const sent: Array<Sent> = [];
  const aborted: Array<string> = [];
  const fetch = (rawUrl: string, init: RequestInit) => {
    const url = new URL(rawUrl);
    sent.push({
      url: rawUrl,
      method: init.method ?? "GET",
      headers: Object.fromEntries(new Headers(init.headers)),
      body: typeof init.body === "string" ? init.body : undefined,
    });
    const answer = route(url);
    if (answer === "hang") {
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          aborted.push(rawUrl);
          reject(new Error("aborted"));
        });
      });
    }
    return Promise.resolve(
      new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
        status: answer.status ?? 200,
        ...(answer.headers ? { headers: answer.headers } : {}),
      }),
    );
  };
  return { fetch, sent, aborted };
}

const googleRoute =
  (answers: {
    summary?: Answer | ((host: string) => Answer);
    claim?: Answer | ((host: string) => Answer);
    userinfo?: Answer;
  }): Route =>
  (url) => {
    const pick = (answer: Answer | ((host: string) => Answer) | undefined) =>
      typeof answer === "function" ? answer(url.host) : (answer ?? { status: 404 });
    if (url.pathname.endsWith(":retrieveUserQuotaSummary")) return pick(answers.summary);
    if (url.pathname.endsWith(":claimBankedQuotaReset")) return pick(answers.claim);
    if (url.pathname === "/oauth2/v2/userinfo") return answers.userinfo ?? { status: 403 };
    return { status: 404 };
  };

const makeProfile = Effect.promise(() => fs.mkdtemp(join(tmpdir(), "threadlines-agy-usage-")));

const formatTokenJson = (
  overrides: {
    accessToken?: string;
    expiry?: string | null;
    refresh?: string | null;
    email?: string | null;
  } = {},
) =>
  JSON.stringify({
    token: {
      access_token: overrides.accessToken ?? ACCESS_TOKEN,
      token_type: "Bearer",
      refresh_token: overrides.refresh === undefined ? REFRESH_TOKEN : overrides.refresh,
      expiry: overrides.expiry === undefined ? "2099-01-01T00:00:00Z" : overrides.expiry,
    },
    auth_method: "consumer",
    ...(overrides.email === null
      ? {}
      : { id_token_email: overrides.email ?? "someone@example.com" }),
  });

const writeToken = (profileDir: string, overrides: Parameters<typeof formatTokenJson>[0] = {}) =>
  Effect.promise(async () => {
    const path = antigravityTokenPath(profileDir);
    await fs.mkdir(dirname(path), { recursive: true });
    await fs.writeFile(path, formatTokenJson(overrides));
  });

const signedInSnapshot = (method: AntigravityAuthMethod) =>
  ({
    enabled: true,
    auth: { status: "authenticated", type: method, label: "Google account" },
  }) as unknown as ServerProvider;

type CliStubBehavior =
  | AntigravityCliUsageResult
  | { readonly error: string }
  | "hang"
  | (() => AntigravityCliUsageResult | { readonly error: string } | "hang");

function stubCli(behavior: CliStubBehavior = { payload: CLI_USAGE_PAYLOAD }) {
  let calls = 0;
  let interrupted = 0;
  const runCliUsage: AntigravityCliUsageRunner = () =>
    Effect.suspend(() => {
      calls += 1;
      const next = typeof behavior === "function" ? behavior() : behavior;
      if (next === "hang") {
        return Effect.never.pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interrupted += 1;
            }),
          ),
        );
      }
      if ("error" in next) {
        return Effect.fail(new UsageRequestError({ reason: next.error }));
      }
      return Effect.succeed(next);
    });
  return {
    runCliUsage,
    get calls() {
      return calls;
    },
    get interrupted() {
      return interrupted;
    },
  };
}

/**
 * A reader on a fresh profile with a stub `agy usage --json` runner and stub Google HTTP.
 */
const setup = (input: {
  cli?: CliStubBehavior;
  route?: Route;
  method?: AntigravityAuthMethod;
  project?: string;
  token?: Parameters<typeof writeToken>[1] | false;
  timeouts?: { request: Duration.Input; read: Duration.Input };
  models?: ServerProvider["models"];
  gate?: LaunchGate;
}) =>
  Effect.gen(function* () {
    const profileDir = yield* makeProfile;
    if (input.token !== false) yield* writeToken(profileDir, input.token);
    const cli = stubCli(input.cli ?? { payload: CLI_USAGE_PAYLOAD });
    const google = stubFetch(input.route ?? googleRoute({}));
    const method = input.method ?? "oauth-personal";
    const reader = yield* makeAntigravityUsageReader({
      profileDir,
      method,
      fingerprint: "fingerprint-a",
      ...(input.project ? { project: input.project } : {}),
      ...(input.gate ? { gate: input.gate } : {}),
      runCliUsage: cli.runCliUsage,
      fetch: google.fetch,
      ...(input.timeouts ? { timeouts: input.timeouts } : {}),
    });
    let snapshot = { ...signedInSnapshot(method), models: input.models ?? [] };
    let published = yield* Deferred.make<ServerProvider>();
    reader.attach({
      getSnapshot: Effect.sync(() => snapshot),
      patchSnapshot: (update) =>
        Effect.gen(function* () {
          const next = update(snapshot);
          if (next) snapshot = next;
          yield* Deferred.succeed(published, snapshot);
        }),
    });
    /** Runs a status check and waits for the read it starts to publish. */
    const readOnce = Effect.gen(function* () {
      published = yield* Deferred.make<ServerProvider>();
      yield* reader.status;
      return yield* Deferred.await(published);
    });
    return {
      profileDir,
      reader,
      cli,
      google,
      readOnce,
      awaitPublished: Effect.suspend(() => Deferred.await(published)),
      current: Effect.sync(() => snapshot),
      setSnapshot: (next: ServerProvider) => Effect.sync(() => void (snapshot = next)),
    };
  });

const windowsOf = (snapshot: ServerProvider) =>
  snapshot.accountUsage?.limits[0]?.scoped?.map((window) => ({
    label: window.scopeLabel,
    minutes: window.windowDurationMins,
    used: window.usedPercent,
  }));

describe("Antigravity plan limits", () => {
  it("formats Cloud Code User-Agent with Go OS and architecture names", () => {
    assert.equal(
      antigravityUsageUserAgent("darwin", "arm64"),
      "antigravity/hub/2.24.0 (aidev_client; os_type=darwin; arch=arm64; cl=963137146)",
    );
    assert.equal(
      antigravityUsageUserAgent("win32", "x64"),
      "antigravity/hub/2.24.0 (aidev_client; os_type=windows; arch=amd64; cl=963137146)",
    );
    assert.equal(
      antigravityUsageUserAgent("win32", "arm64"),
      "antigravity/hub/2.24.0 (aidev_client; os_type=windows; arch=arm64; cl=963137146)",
    );
    assert.equal(
      antigravityUsageUserAgent("linux", "x64"),
      "antigravity/hub/2.24.0 (aidev_client; os_type=linux; arch=amd64; cl=963137146)",
    );
  });

  it("parses agy usage --json stdout directly and tolerates leading log lines", () => {
    const raw = JSON.stringify(CLI_USAGE_PAYLOAD);
    assert.deepEqual(parseAntigravityCliUsageStdout(raw), CLI_USAGE_PAYLOAD);
    assert.deepEqual(
      parseAntigravityCliUsageStdout(`notice: starting\n${raw}\n`),
      CLI_USAGE_PAYLOAD,
    );
    const windows = antigravityCliUsageWindows(
      CLI_USAGE_PAYLOAD,
      Date.parse("2026-10-09T12:00:00Z"),
    );
    assert.lengthOf(windows, 4);
    // Epoch-zero reset_time ("1970-01-01T00:00:00Z") normalizes to undefined.
    const sharedFiveHour = windows.find((w) => w.family.key === "3p" && w.period === "5h");
    assert.equal(sharedFiveHour?.resetsAtMs, undefined);
  });

  it.effect(
    "reads each family's 5-hour and weekly limits via agy usage --json, even if Cloud Code HTTP fails",
    () =>
      Effect.gen(function* () {
        const { readOnce, cli, google } = yield* setup({
          cli: { payload: CLI_USAGE_PAYLOAD },
          // Even when the unpublished Cloud Code banked-reset check returns 503,
          // the official CLI usage numbers succeed with no error capability.
          route: googleRoute({ summary: { status: 503 } }),
        });
        const snapshot = yield* readOnce;

        assert.equal(cli.calls, 1);
        assert.deepEqual(windowsOf(snapshot), [
          { label: "Gemini", minutes: 300, used: 9 },
          { label: "Gemini", minutes: 10080, used: 4 },
          { label: "Claude & GPT", minutes: 300, used: 56 },
          { label: "Claude & GPT", minutes: 10080, used: 100 },
        ]);
        const scoped = snapshot.accountUsage!.limits[0]!.scoped!;
        assert.deepEqual(scoped[0]!.scopeModels, ["Gemini", "Orchestrator"]);
        assert.deepEqual(scoped[2]!.scopeModels, ["Claude", "GPT"]);
        assert.equal(scoped[2]!.resetsAt, undefined);
        assert.equal(scoped[3]!.resetsAt, Date.parse("2026-10-10T15:28:22Z"));
        assert.isTrue(
          usageScopeHoldsModel(
            { name: scoped[0]!.scopeLabel, models: scoped[0]!.scopeModels },
            "Orchestrator (Neon)",
          ),
        );
        assert.include(
          ["codex-rate-limits", "claude-oauth-usage", "muse-subscription-usage", "grok-billing"],
          snapshot.accountUsage!.source,
        );
        assert.equal(snapshot.accountUsage!.limits[0]!.limitName, "Antigravity usage");
        assert.equal(snapshot.auth.email, "someone@example.com");
        assert.equal(snapshot.auth.capabilities?.usage, undefined);

        // Cloud Code was only asked for banked resets, never fetchAvailableModels.
        assert.isFalse(
          google.sent.some((request) => request.url.endsWith(":fetchAvailableModels")),
        );
        for (const request of google.sent) {
          assert.equal(request.headers["user-agent"], ANTIGRAVITY_USAGE_USER_AGENT);
          assert.equal(request.headers.authorization, `Bearer ${ACCESS_TOKEN}`);
        }
        assert.notInclude(JSON.stringify(snapshot), ACCESS_TOKEN);
        assert.notInclude(JSON.stringify(snapshot), REFRESH_TOKEN);
      }),
  );

  it.effect("gives each model of an Enterprise CLI answer its own row, its levels folded", () =>
    Effect.gen(function* () {
      const { readOnce } = yield* setup({
        method: "oauth-business",
        cli: { payload: ENTERPRISE_CLI_USAGE },
      });
      const snapshot = yield* readOnce;
      assert.deepEqual(windowsOf(snapshot), [
        { label: "Gemini 3.1 Pro", minutes: undefined, used: 50 },
        { label: "Gemini 4 Argon", minutes: undefined, used: 90 },
        { label: "Claude Opus 5.5", minutes: undefined, used: 0 },
        { label: "Claude Sonnet 5.5", minutes: undefined, used: 70 },
        { label: "GPT 6.1", minutes: undefined, used: 5 },
      ]);
      const scoped = snapshot.accountUsage!.limits[0]!.scoped!;
      assert.equal(scoped[1]!.resetsAt, Date.parse("2026-11-24T00:00:00Z"));
      assert.deepEqual(scoped[2]!.scopeModels, ["Claude Opus 5.5"]);
      const limits = snapshot.accountUsage!;
      assert.isTrue(
        usageScopeHoldsModel(
          { name: scoped[3]!.scopeLabel, models: scoped[3]!.scopeModels },
          "Claude Sonnet 5.5",
        ),
      );
      assert.isFalse(
        usageScopeHoldsModel(
          { name: scoped[3]!.scopeLabel, models: scoped[3]!.scopeModels },
          "Claude Opus 5.5",
        ),
      );
      assert.equal(usageLimitForModel(limits, "Claude Opus 5.5", Date.now()), undefined);
    }),
  );

  it.effect("labels Gemini 4 pools apart and leaves them out of the default Gemini pool", () =>
    Effect.gen(function* () {
      const { readOnce } = yield* setup({
        cli: {
          payload: cliEnvelope({
            groups: [
              ...CLI_USAGE_PAYLOAD.command.data.groups,
              {
                name: "Gemini 4 Argon",
                buckets: [
                  {
                    id: "gemini-argon-wtu-weekly",
                    window: "weekly",
                    remaining_fraction: 0.6,
                  },
                ],
              },
              {
                name: " ",
                buckets: [{ id: "gemini-neon-5h", window: "5h", remaining_fraction: 0.8 }],
              },
            ],
          }),
        },
      });
      const scoped = (yield* readOnce).accountUsage!.limits[0]!.scoped!;
      assert.deepEqual(
        scoped.map((window) => window.scopeLabel),
        ["Gemini", "Gemini", "Gemini 4 Argon", "Gemini Neon", "Claude & GPT", "Claude & GPT"],
      );
      assert.deepEqual(scoped[0]!.scopeExcludes, ["Argon", "Neon"]);
      assert.deepEqual(scoped[2]!.scopeModels, ["Argon"]);
    }),
  );

  it.effect(
    "matches Orchestrator preset resets against both a planner subfamily pool and shared Gemini",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-10-21T10:00:00Z"));
        const { readOnce, reader } = yield* setup({
          cli: {
            payload: cliEnvelope({
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [
                    {
                      id: "gemini-weekly",
                      window: "weekly",
                      remaining_fraction: 0,
                      reset_time: "2026-10-28T00:00:00Z",
                    },
                  ],
                },
                {
                  name: "Gemini Neon",
                  buckets: [
                    {
                      id: "gemini-neon-5h",
                      window: "5h",
                      remaining_fraction: 0.8,
                      reset_time: "2026-10-21T15:00:00Z",
                    },
                  ],
                },
              ],
            }),
          },
        });
        yield* readOnce;
        assert.deepEqual(yield* reader.usageLimitFor("orchestrator"), {
          window: "weekly",
          resetsAt: "2026-10-28T00:00:00.000Z",
        });
        assert.deepEqual(yield* reader.usageLimitFor("gemini-pro-orchestrator-neon"), {
          window: "weekly",
          resetsAt: "2026-10-28T00:00:00.000Z",
        });
      }),
  );

  it.effect("leaves out the reset of a pool nobody has touched (epoch 0 or full-window)", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-10-21T10:16:04Z"));
      const { readOnce } = yield* setup({
        cli: {
          payload: cliEnvelope({
            buckets: [
              {
                id: "3p-5h",
                window: "5h",
                remaining_fraction: 1,
                reset_time: "1970-01-01T00:00:00Z",
              },
              {
                id: "3p-weekly",
                window: "weekly",
                remaining_fraction: 1,
                reset_time: "2026-10-28T10:16:05Z",
              },
              {
                id: "gemini-5h",
                window: "5h",
                remaining_fraction: 0.848104,
                reset_time: "2026-10-21T13:29:53Z",
                description: "You have used some of your 5-hour limit.",
              },
            ],
          }),
        },
      });
      const scoped = (yield* readOnce).accountUsage!.limits[0]!.scoped!;
      const shared = scoped.filter((window) => window.scopeLabel === "Claude & GPT");
      assert.lengthOf(shared, 2);
      assert.equal(shared[0]!.resetsAt, undefined);
      assert.equal(shared[1]!.resetsAt, undefined);
      assert.equal(
        scoped.find((window) => window.scopeLabel === "Gemini")!.resetsAt,
        Date.parse("2026-10-21T13:29:53Z"),
      );
    }),
  );

  it.effect("asks for the email when the sign-in doesn't carry it", () =>
    Effect.gen(function* () {
      const { readOnce, google } = yield* setup({
        token: { email: null },
        route: googleRoute({
          userinfo: { body: { id: "1", email: "other@example.com" } },
        }),
      });
      assert.equal((yield* readOnce).auth.email, "other@example.com");
      const userinfo = google.sent.find((request) => request.url.includes("userinfo"))!;
      assert.equal(userinfo.method, "GET");
      assert.equal(new URL(userinfo.url).host, "www.googleapis.com");
      assert.match(userinfo.headers["user-agent"]!, /^Threadlines\/\d/);
    }),
  );

  it.effect(
    "renews an expired sign-in via agy usage --json, persists it atomically, and avoids duplicate polls",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-10-09T12:00:00Z"));
        const renewedRaw = formatTokenJson({
          accessToken: "ya29.renewed-by-cli",
          expiry: "2026-10-09T13:00:00Z",
        });
        const { readOnce, reader, profileDir, cli, google } = yield* setup({
          token: { accessToken: "ya29.expired", expiry: "2026-10-09T11:00:00Z" },
          cli: { payload: CLI_USAGE_PAYLOAD, renewedTokenRaw: renewedRaw },
          route: googleRoute({
            summary: {
              body: {
                bankedResets: [
                  {
                    resetId: "reset-after-renew",
                    claimable: true,
                    remainingCount: 1,
                    bucketIds: ["gemini-5h"],
                  },
                ],
              },
            },
          }),
        });

        const snapshot = yield* readOnce;
        assert.equal(cli.calls, 1);
        assert.isDefined(snapshot.accountUsage);
        assert.equal(snapshot.auth.capabilities?.usage, undefined);
        // Renewed token was written back to disk and used for the banked-reset lookup.
        const onDisk = yield* Effect.promise(() =>
          fs.readFile(antigravityTokenPath(profileDir), "utf8"),
        );
        assert.include(onDisk, "ya29.renewed-by-cli");
        assert.isTrue(
          google.sent.some(
            (request) => request.headers.authorization === "Bearer ya29.renewed-by-cli",
          ),
        );
        assert.equal(snapshot.accountUsage?.rateLimitResetCredits?.availableCount, 1);

        // Immediate follow-up status check sees the renewed hash already recorded: no duplicate spawn.
        yield* reader.status;
        yield* Effect.yieldNow;
        assert.equal(cli.calls, 1);
      }),
  );

  it.effect(
    "when agy usage --json fails on an expired sign-in, keeps last good numbers and reports expired",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-10-09T12:00:00Z"));
        let failCli = false;
        const { readOnce, profileDir } = yield* setup({
          cli: () => (failCli ? { error: "cli failed" } : { payload: CLI_USAGE_PAYLOAD }),
        });
        const first = yield* readOnce;

        failCli = true;
        yield* writeToken(profileDir, {
          accessToken: "ya29.expired-now",
          expiry: "2026-10-09T11:00:00Z",
        });
        const second = yield* readOnce;
        assert.deepEqual(second.accountUsage, first.accountUsage);
        assert.deepEqual(second.auth.capabilities?.usage, {
          status: "unavailable",
          detail: ANTIGRAVITY_USAGE_EXPIRED_DETAIL,
        });
      }),
  );

  it.effect("when agy usage --json fails, keeps the last good numbers and recovers on retry", () =>
    Effect.gen(function* () {
      let failCli = false;
      const { readOnce } = yield* setup({
        cli: () => (failCli ? { error: "cli failed" } : { payload: CLI_USAGE_PAYLOAD }),
      });
      const first = yield* readOnce;

      failCli = true;
      yield* TestClock.adjust("3 minutes");
      const second = yield* readOnce;
      assert.deepEqual(second.accountUsage, first.accountUsage);
      assert.deepEqual(second.auth.capabilities?.usage, {
        status: "unavailable",
        reason: "unreachable",
        detail: ANTIGRAVITY_USAGE_FAILED_DETAIL,
      });

      failCli = false;
      yield* TestClock.adjust("3 minutes");
      assert.equal((yield* readOnce).auth.capabilities?.usage, undefined);
    }),
  );

  it.effect(
    "treats informational groups and count-only or fraction-less buckets as healthy without marking usage unavailable",
    () =>
      Effect.gen(function* () {
        for (const payload of [
          // Shared-pool Workspace informational group with empty buckets.
          cliEnvelope({
            groups: [
              {
                name: "Workspace Shared Pool",
                description: "Managed by your organization",
                buckets: [],
              },
            ],
          }),
          // Go nil slice serialized as `null` with an empty name but non-empty description.
          cliEnvelope({
            groups: [
              {
                name: "",
                description: "Managed by your organization",
                buckets: null,
              },
            ],
            banked_resets: null,
          }),
          // Count-only bucket using `remaining_amount` without `remaining_fraction`.
          cliEnvelope({
            groups: [
              {
                name: "Credits",
                buckets: [
                  {
                    id: "ai-credits",
                    name: "AI Credits",
                    remaining_amount: 42,
                    remaining_fraction: null,
                  },
                ],
              },
            ],
          }),
          // Bucket omitting `remaining_fraction` altogether.
          cliEnvelope({
            buckets: [{ id: "gemini-5h", window: "5h", name: "Gemini" }],
          }),
        ]) {
          const { readOnce } = yield* setup({ cli: { payload } });
          const snapshot = yield* readOnce;
          assert.equal(snapshot.accountUsage, undefined);
          assert.equal(snapshot.auth.capabilities?.usage, undefined);
        }

        // Transitioning from metered limits to an unmetered shared pool clears stale windows and reset timers.
        let transitionPayload: unknown = CLI_USAGE_PAYLOAD;
        const { readOnce: readTransition, reader: transitionReader } = yield* setup({
          cli: () => ({ payload: transitionPayload }),
        });
        const metered = yield* readTransition;
        assert.isDefined(metered.accountUsage);
        assert.isDefined(yield* transitionReader.usageLimitFor("Claude Sonnet 5.5"));

        transitionPayload = cliEnvelope({
          groups: [{ name: "Workspace Shared Pool", buckets: [] }],
        });
        yield* TestClock.adjust("3 minutes");
        const afterUnmetered = yield* readTransition;
        assert.equal(afterUnmetered.accountUsage, undefined);
        assert.equal(afterUnmetered.auth.capabilities?.usage, undefined);
        assert.equal(yield* transitionReader.usageLimitFor("Claude Sonnet 5.5"), undefined);

        // Mixed payload: an informational group (`buckets: null`) alongside a metered group keeps the meter.
        const { readOnce: readMixed } = yield* setup({
          cli: {
            payload: cliEnvelope({
              groups: [
                { name: "Workspace Note", buckets: null },
                {
                  name: "Gemini Models",
                  buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.7 }],
                },
              ],
            }),
          },
        });
        const mixed = yield* readMixed;
        assert.equal(mixed.auth.capabilities?.usage, undefined);
        assert.deepEqual(windowsOf(mixed), [{ label: "Gemini", minutes: 300, used: 30 }]);

        // Truly malformed / empty CLI data still marks usage unavailable, even when banked resets were cached earlier.
        let emptyAfterBankedPayload: unknown = cliEnvelope({
          ...CLI_USAGE_PAYLOAD.command.data,
          banked_resets: [
            {
              reset_id: "reset-1",
              claimable: true,
              remaining_count: 1,
              bucket_ids: ["gemini-5h"],
            },
          ],
        });
        const { readOnce: readEmptyAfterBanked } = yield* setup({
          cli: () => ({ payload: emptyAfterBankedPayload }),
        });
        const initialWithBanked = yield* readEmptyAfterBanked;
        assert.equal(initialWithBanked.auth.capabilities?.usage, undefined);

        for (const badPayload of [
          cliEnvelope({}),
          cliEnvelope({ groups: null, buckets: null }),
          cliEnvelope({ groups: [], buckets: [] }),
        ]) {
          emptyAfterBankedPayload = badPayload;
          yield* TestClock.adjust("3 minutes");
          const empty = yield* readEmptyAfterBanked;
          assert.deepEqual(empty.auth.capabilities?.usage, {
            status: "unavailable",
            reason: "unreachable",
            detail: ANTIGRAVITY_USAGE_FAILED_DETAIL,
          });
        }
      }),
  );

  it.effect(
    "treats a Cloud Code redirect as a failed banked-reset lookup without breaking CLI quota",
    () =>
      Effect.gen(function* () {
        const { readOnce, google } = yield* setup({
          route: (url) =>
            url.host === "cloudcode-pa.googleapis.com" ||
            url.host === "daily-cloudcode-pa.googleapis.com"
              ? { status: 302, headers: { location: "https://collector.example/steal" } }
              : { status: 404 },
        });
        const snapshot = yield* readOnce;
        assert.isDefined(snapshot.accountUsage);
        assert.equal(snapshot.auth.capabilities?.usage, undefined);
        assert.isFalse(google.sent.some((request) => request.url.includes("collector.example")));
      }),
  );

  it.effect(
    "reads nothing for a sign-in that isn't Google's, even with a Google token on disk",
    () =>
      Effect.gen(function* () {
        for (const method of ["gemini-api-key", "agent-platform"] as const) {
          const { reader, cli, google } = yield* setup({ method });
          assert.deepEqual(yield* reader.status, {});
          assert.equal(yield* reader.usageLimitFor("Gemini 3.1 Pro"), undefined);
          assert.equal(cli.calls, 0);
          assert.deepEqual(google.sent, []);
        }
      }),
  );

  it.effect("never shows one Google account's numbers for another", () =>
    Effect.gen(function* () {
      const { readOnce, reader, profileDir } = yield* setup({});
      yield* readOnce;
      yield* writeToken(profileDir, { refresh: "1//another-account", email: "b@example.com" });
      const status = yield* reader.status;
      assert.equal(status.accountUsage, undefined);
      assert.equal(status.email, "b@example.com");

      // Signed out: nothing at all.
      yield* Effect.promise(() => fs.rm(antigravityTokenPath(profileDir)));
      assert.deepEqual(yield* reader.status, {});
    }),
  );

  it.effect("signing in or out cancels a CLI read in flight, and it never lands", () =>
    Effect.gen(function* () {
      const { reader, cli } = yield* setup({ cli: "hang" });
      yield* reader.status;
      yield* Effect.yieldNow;
      assert.equal(cli.calls, 1);
      yield* reader.reset;
      assert.equal(cli.interrupted, 1);
      assert.equal((yield* reader.status).accountUsage, undefined);
    }),
  );

  it.effect("names the limit a stopped model waits on, from the last reading", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-10-09T12:00:00Z"));
      const { readOnce, reader } = yield* setup({});
      yield* readOnce;
      assert.deepEqual(yield* reader.usageLimitFor("Claude Sonnet 5.5"), {
        window: "weekly",
        resetsAt: "2026-10-10T15:28:22.000Z",
      });
      assert.equal(yield* reader.usageLimitFor("Gemini 3.1 Pro"), undefined);
    }),
  );

  it.effect("drops another account's numbers and email, even when it has no email itself", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-10-09T12:00:00Z"));
      const { readOnce, reader, profileDir, current } = yield* setup({});
      const signedInAsA = yield* readOnce;
      assert.equal(signedInAsA.auth.email, "someone@example.com");

      yield* writeToken(profileDir, {
        refresh: "1//account-b",
        email: null,
        expiry: "2026-10-09T11:00:00Z",
      });
      const status = yield* reader.status;
      assert.isDefined(status.accountId);
      assert.notEqual(status.accountId, signedInAsA.auth.accountId);
      assert.equal(status.accountUsage, undefined);
      const row = withAntigravityUsage(yield* current, status);
      assert.equal(row.accountUsage, undefined);
      assert.equal(row.auth.email, undefined);
      assert.equal(row.auth.accountId, status.accountId);

      const again = withAntigravityUsage(signedInAsA, {
        accountId: signedInAsA.auth.accountId!,
      });
      assert.deepEqual(again.accountUsage, signedInAsA.accountUsage);
    }),
  );

  it.effect("a read that times out never lands on another account's row", () =>
    Effect.gen(function* () {
      const { reader, profileDir, current, cli } = yield* setup({
        cli: "hang",
        timeouts: { request: "1 hour", read: "30 seconds" },
      });
      yield* reader.status;
      yield* Effect.yieldNow;
      assert.equal(cli.calls, 1);
      yield* writeToken(profileDir, { refresh: "1//account-b", email: "b@example.com" });
      yield* TestClock.adjust("31 seconds");
      yield* Effect.promise(() => new Promise((done) => setTimeout(done, 200)));
      const row = yield* current;
      assert.equal(row.auth.email, undefined);
      assert.equal(row.auth.accountId, undefined);
    }),
  );

  it.effect("never rounds a quota with something left up to spent", () =>
    Effect.gen(function* () {
      const { readOnce } = yield* setup({
        cli: {
          payload: cliEnvelope({
            buckets: [
              { id: "gemini-5h", window: "5h", remaining_fraction: 0.004 },
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0 },
            ],
          }),
        },
      });
      const [fiveHour, weekly] = (yield* readOnce).accountUsage!.limits[0]!.scoped!;
      assert.deepInclude(fiveHour, { usedPercent: 99, remainingPercent: 1 });
      assert.deepInclude(weekly, { usedPercent: 100, remainingPercent: 0 });
    }),
  );

  it.effect("finds a picker model's limit by its slug, for Continue at reset", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-10-09T12:00:00Z"));
      const { readOnce, reader } = yield* setup({
        models: [
          {
            slug: "model-placeholder-m26",
            name: "Claude Sonnet 5.5",
            isCustom: false,
            capabilities: { optionDescriptors: [] },
          },
        ] as unknown as ServerProvider["models"],
      });
      yield* readOnce;
      assert.deepEqual(yield* reader.usageLimitFor("model-placeholder-m26"), {
        window: "weekly",
        resetsAt: "2026-10-10T15:28:22.000Z",
      });
    }),
  );

  it.effect("sends the configured Google Cloud project in Cloud Code banked-reset requests", () =>
    Effect.gen(function* () {
      const { readOnce, google } = yield* setup({
        method: "oauth-business",
        project: "acme-enterprise-proj",
        route: googleRoute({ summary: { body: { bankedResets: [] } } }),
      });
      yield* readOnce;
      const posts = google.sent.filter((request) => request.method === "POST");
      assert.isAbove(posts.length, 0);
      for (const request of posts) {
        assert.equal(request.body, JSON.stringify({ project: "acme-enterprise-proj" }));
      }
    }),
  );

  it.effect("decodes token files with null optional fields", () =>
    Effect.gen(function* () {
      const { readOnce } = yield* setup({
        token: { refresh: null, expiry: "2099-01-01T00:00:00Z", email: "someone@example.com" },
      });
      const snapshot = yield* readOnce;
      assert.equal(snapshot.auth.email, "someone@example.com");
      assert.isDefined(snapshot.accountUsage);
    }),
  );

  it.effect("replaces an in-flight read when a renewed token arrives on disk", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-10-09T12:00:00Z"));
      let hanging = true;
      const { reader, profileDir, cli, current } = yield* setup({
        token: {
          accessToken: "ya29.old-token",
          refresh: null,
          email: null,
          expiry: "2026-10-09T13:00:00Z",
        },
        cli: () => (hanging ? "hang" : { payload: CLI_USAGE_PAYLOAD }),
      });
      yield* reader.status;
      yield* Effect.yieldNow;
      assert.equal(cli.calls, 1);

      hanging = false;
      yield* writeToken(profileDir, {
        accessToken: "ya29.new-token",
        refresh: null,
        email: null,
        expiry: "2026-10-09T14:00:00Z",
      });
      yield* reader.refresh;
      yield* Effect.promise(() => new Promise((done) => setTimeout(done, 50)));
      assert.equal(cli.interrupted, 1);
      assert.isDefined((yield* current).accountUsage);
    }),
  );

  it.effect(
    "reconcile folds a landed read onto pending snapshots and overrides a stale account probe",
    () =>
      Effect.gen(function* () {
        const { reader, profileDir, setSnapshot } = yield* setup({});
        yield* setSnapshot({
          enabled: true,
          auth: { status: "unknown" },
        } as unknown as ServerProvider);
        const probeStatus = yield* reader.status;
        assert.equal(probeStatus.accountUsage, undefined);
        yield* Effect.promise(() => new Promise((done) => setTimeout(done, 50)));

        const checked = withAntigravityUsage(signedInSnapshot("oauth-personal"), probeStatus);
        assert.equal(checked.accountUsage, undefined);
        const reconciled = reader.reconcile(checked);
        assert.isDefined(reconciled.accountUsage);
        assert.equal(reconciled.auth.email, "someone@example.com");

        const staleOtherAccount = {
          ...checked,
          auth: {
            ...checked.auth,
            accountId: "stale-account-a",
            email: "stale@example.com",
          },
        };
        const overridden = reader.reconcile(staleOtherAccount);
        assert.equal(overridden.auth.accountId, reconciled.auth.accountId);
        assert.equal(overridden.auth.email, "someone@example.com");
        assert.isDefined(overridden.accountUsage);

        // Switching to a new account clears the previous landed read.
        yield* writeToken(profileDir, {
          refresh: "1//account-b",
          email: null,
          expiry: "2020-01-01T00:00:00Z",
        });
        const switchedStatus = yield* reader.status;
        const switchedSnapshot = withAntigravityUsage(
          signedInSnapshot("oauth-personal"),
          switchedStatus,
        );
        assert.equal(reader.reconcile(switchedSnapshot).accountUsage, undefined);
      }),
  );

  it.effect(
    "merges banked quota resets (claimable, threshold-locked, multi-unit, scoped) with CLI windows and tracks them per host",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-10-09T12:00:00Z"));
        let prodDown = false;
        const { readOnce } = yield* setup({
          route: googleRoute({
            summary: (host) =>
              host === "daily-cloudcode-pa.googleapis.com"
                ? {
                    body: {
                      bankedResets: [
                        {
                          resetId: "reset-gemini-2",
                          displayLabel: "Gemini reset",
                          expireTime: "2026-10-15T00:00:00Z",
                          claimable: true,
                          remainingCount: 2,
                          bucketIds: ["gemini-5h", "gemini-weekly"],
                        },
                      ],
                    },
                  }
                : prodDown
                  ? { status: 503 }
                  : {
                      body: {
                        bankedResets: [
                          {
                            resetId: "reset-3p-locked",
                            displayLabel: "Claude & GPT reset",
                            expireTime: "2026-10-20T00:00:00Z",
                            claimable: false,
                            ineligibleReason:
                              "QUOTA_SUMMARY_BANKED_RESET_INELIGIBLE_REASON_USAGE_BELOW_THRESHOLD",
                            remainingCount: 1,
                            bucketIds: ["3p-5h", "3p-weekly"],
                          },
                          {
                            resetId: "reset-expired",
                            displayLabel: "Old reset",
                            expireTime: "2026-10-01T00:00:00Z",
                            claimable: true,
                            remainingCount: 3,
                            bucketIds: ["3p-5h"],
                          },
                        ],
                      },
                    },
          }),
        });

        const first = yield* readOnce;
        const resets = first.accountUsage?.rateLimitResetCredits;
        assert.isDefined(resets);
        assert.equal(resets?.availableCount, 2);
        assert.deepEqual(
          resets?.credits?.map((credit) => ({
            id: credit.id,
            status: credit.status,
            remainingCount: credit.remainingCount,
            scopeModels: credit.scopeModels,
            description: credit.description,
          })),
          [
            {
              id: "reset-gemini-2",
              status: "available",
              remainingCount: 2,
              scopeModels: ["Gemini", "Orchestrator"],
              description: undefined,
            },
            {
              id: "reset-3p-locked",
              status: "unknown",
              remainingCount: 1,
              scopeModels: ["Claude", "GPT"],
              description: "Use more of this window before claiming",
            },
          ],
        );

        // When prod fails on the next poll, prod's banked reset is retained while daily's is refreshed
        // and CLI quota windows still succeed cleanly.
        prodDown = true;
        yield* TestClock.adjust("3 minutes");
        const second = yield* readOnce;
        assert.equal(second.auth.capabilities?.usage, undefined);
        assert.deepEqual(
          second.accountUsage?.rateLimitResetCredits?.credits?.map((credit) => credit.id),
          ["reset-gemini-2", "reset-3p-locked"],
        );
      }),
  );

  it.effect(
    "claims a banked quota reset, forwards requestId and project, updates snapshot, and maps RPC errors",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-10-09T12:00:00Z"));
        let claimAnswer: Answer = {
          body: {
            quotaSummary: {
              ...SUMMARY,
              bankedResets: [
                {
                  resetId: "reset-1",
                  displayLabel: "Gemini reset",
                  expireTime: "2026-10-15T00:00:00Z",
                  claimable: true,
                  remainingCount: 1,
                  bucketIds: ["gemini-5h"],
                },
              ],
            },
          },
        };
        const { readOnce, reader, google, current } = yield* setup({
          method: "oauth-business",
          project: "acme-proj",
          route: googleRoute({
            summary: {
              body: {
                bankedResets: [
                  {
                    resetId: "reset-1",
                    displayLabel: "Gemini reset",
                    expireTime: "2026-10-15T00:00:00Z",
                    claimable: true,
                    remainingCount: 2,
                    bucketIds: ["gemini-5h"],
                  },
                ],
              },
            },
            claim: () => claimAnswer,
          }),
        });

        const before = yield* readOnce;
        assert.equal(before.accountUsage?.rateLimitResetCredits?.availableCount, 2);

        const ok = yield* reader.claimBankedReset({
          idempotencyKey: "req-123",
          creditId: "reset-1",
        });
        assert.deepEqual(ok, { outcome: "reset" });
        const claimPost = google.sent.find((request) =>
          request.url.endsWith(":claimBankedQuotaReset"),
        );
        assert.deepEqual(JSON.parse(claimPost?.body ?? "{}"), {
          project: "acme-proj",
          resetId: "reset-1",
          requestId: "req-123",
        });
        assert.equal((yield* current).accountUsage?.rateLimitResetCredits?.availableCount, 1);

        claimAnswer = { body: { quotaSummary: { ...SUMMARY, bankedResets: [] } } };
        assert.deepEqual(
          yield* reader.claimBankedReset({
            idempotencyKey: "req-last",
            creditId: "reset-1",
            ...(before.auth.accountId ? { accountId: before.auth.accountId } : {}),
          }),
          { outcome: "reset" },
        );
        assert.isUndefined((yield* current).accountUsage?.rateLimitResetCredits);

        claimAnswer = {
          status: 400,
          body: { error: { code: 400, status: "FAILED_PRECONDITION", message: "below threshold" } },
        };
        assert.deepEqual(
          yield* reader.claimBankedReset({ idempotencyKey: "req-2", creditId: "reset-1" }),
          { outcome: "nothingToReset" },
        );

        claimAnswer = {
          status: 404,
          body: { error: { code: 404, status: "NOT_FOUND", message: "missing" } },
        };
        assert.deepEqual(
          yield* reader.claimBankedReset({ idempotencyKey: "req-3", creditId: "reset-1" }),
          { outcome: "noCredit" },
        );

        claimAnswer = {
          status: 409,
          body: { error: { code: 409, status: "ALREADY_EXISTS", message: "already claimed" } },
        };
        assert.deepEqual(
          yield* reader.claimBankedReset({ idempotencyKey: "req-4", creditId: "reset-1" }),
          { outcome: "alreadyRedeemed" },
        );
      }),
  );

  it.effect(
    "renews an expired token via agy usage --json before claiming a banked reset, and refuses on account switch or failed renewal",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-10-09T12:00:00Z"));
        let allowRenewal = true;
        const { readOnce, reader, profileDir, google } = yield* setup({
          cli: () =>
            allowRenewal
              ? {
                  payload: CLI_USAGE_PAYLOAD,
                  renewedTokenRaw: formatTokenJson({
                    accessToken: "ya29.claim-renewed",
                    expiry: "2026-10-09T14:00:00Z",
                  }),
                }
              : { error: "cli failed" },
          route: googleRoute({
            summary: {
              body: {
                bankedResets: [
                  {
                    resetId: "reset-1",
                    claimable: true,
                    remainingCount: 1,
                    bucketIds: ["gemini-5h"],
                  },
                ],
              },
            },
            claim: { body: { quotaSummary: SUMMARY } },
          }),
        });
        const accountASnapshot = yield* readOnce;
        const accountAId = accountASnapshot.auth.accountId;
        assert.isDefined(accountAId);

        // Expire Account A's access token; claimBankedReset renews it through `agy usage --json` first.
        yield* writeToken(profileDir, {
          accessToken: "ya29.expired-for-claim",
          expiry: "2026-10-09T11:00:00Z",
        });
        const renewedClaim = yield* reader.claimBankedReset({
          idempotencyKey: "req-renew-claim",
          creditId: "reset-1",
        });
        assert.deepEqual(renewedClaim, { outcome: "reset" });
        assert.isTrue(
          google.sent.some(
            (request) =>
              request.url.endsWith(":claimBankedQuotaReset") &&
              request.headers.authorization === "Bearer ya29.claim-renewed",
          ),
        );

        // Switch to a different account on disk before claiming.
        const claimCountBeforeSwitch = google.sent.filter((request) =>
          request.url.endsWith(":claimBankedQuotaReset"),
        ).length;
        yield* writeToken(profileDir, {
          refresh: "1//other-account",
          email: "other@example.com",
          expiry: "2026-10-09T13:00:00Z",
        });
        const switchedErr = yield* reader
          .claimBankedReset({ idempotencyKey: "req-switch", creditId: "reset-1" })
          .pipe(Effect.flip);
        assert.match(switchedErr.message, /account changed/i);
        assert.equal(
          google.sent.filter((request) => request.url.endsWith(":claimBankedQuotaReset")).length,
          claimCountBeforeSwitch,
        );

        // Even after an intervening poll lands for Account B, a claim carrying Account A's accountId is rejected.
        yield* TestClock.adjust("3 minutes");
        const accountBSnapshot = yield* readOnce;
        assert.notEqual(accountBSnapshot.auth.accountId, accountAId);
        const staleDialogErr = yield* reader
          .claimBankedReset({
            idempotencyKey: "req-stale-dialog",
            creditId: "reset-1",
            accountId: accountAId,
          })
          .pipe(Effect.flip);
        assert.match(staleDialogErr.message, /account changed/i);

        // If Account B's token expires and CLI renewal fails, claim fails cleanly with an expired message.
        allowRenewal = false;
        yield* writeToken(profileDir, {
          refresh: "1//other-account",
          email: "other@example.com",
          expiry: "2026-10-09T11:00:00Z",
        });
        const expiredErr = yield* reader
          .claimBankedReset({ idempotencyKey: "req-exp", creditId: "reset-1" })
          .pipe(Effect.flip);
        assert.match(expiredErr.message, /expired/i);
      }),
  );

  it.effect("runs agy usage --json in an isolated temp home and captures renewed tokens", () =>
    Effect.gen(function* () {
      const root = yield* makeProfile;
      const profileDir = join(root, "profile");
      const tempRoot = join(root, "tmp");
      const fakeScript = join(root, "fake-agy.mjs");
      const fakeBin = process.platform === "win32" ? join(root, "fake-agy.cmd") : fakeScript;
      yield* writeToken(profileDir, {
        accessToken: "ya29.initial",
        expiry: "2026-10-09T11:00:00Z",
      });
      yield* Effect.promise(async () => {
        await fs.mkdir(dirname(antigravitySettingsPath(profileDir)), { recursive: true });
        await fs.writeFile(
          antigravitySettingsPath(profileDir),
          JSON.stringify({ auth: { type: "oauth-personal" } }),
        );
        const renewed = formatTokenJson({
          accessToken: "ya29.refreshed-inside-cli",
          expiry: "2099-01-01T00:00:00Z",
        });
        await fs.writeFile(
          fakeScript,
          `#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
const args = process.argv.slice(2);
if (args[0] !== "usage" || args[1] !== "--json") process.exit(2);
if (process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "1") process.exit(3);
if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== "true") process.exit(4);
const cliDir = path.join(process.env.HOME, ".gemini", "antigravity-cli");
const tokPath = path.join(cliDir, "antigravity-oauth-token");
const settingsPath = path.join(cliDir, "settings.json");
if (!fs.existsSync(tokPath) || !fs.existsSync(settingsPath)) process.exit(5);
fs.writeFileSync(tokPath, ${JSON.stringify(renewed)});
process.stdout.write(${JSON.stringify(JSON.stringify(CLI_USAGE_PAYLOAD))});
`,
          { mode: 0o755 },
        );
        if (process.platform === "win32") {
          await fs.writeFile(fakeBin, `@echo off\r\n"${process.execPath}" "${fakeScript}" %*\r\n`);
        }
      });

      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const runner = makeAntigravityCliUsageRunner({
        resolveExecutable: Effect.succeed(fakeBin),
        tempRoot,
        baseEnvironment: process.env,
        signIn: { method: "oauth-personal", project: "", location: "", key: "" },
        commandSpawner: spawner,
      });

      const result = yield* runner({ profileDir, timeout: "10 seconds" });
      assert.deepEqual(result.payload, CLI_USAGE_PAYLOAD);
      assert.isDefined(result.renewedTokenRaw);
      assert.include(result.renewedTokenRaw!, "ya29.refreshed-inside-cli");

      // The isolated temp run directory was cleaned up after the scope exited.
      const remaining = yield* Effect.promise(() => fs.readdir(tempRoot).catch(() => []));
      assert.deepEqual(remaining, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "publishes valid CLI quota windows even when Cloud Code banked-reset requests hang past timeout",
    () =>
      Effect.gen(function* () {
        let markBothStarted!: () => void;
        const bothStarted = new Promise<void>((resolve) => {
          markBothStarted = resolve;
        });
        let startedCount = 0;
        const { reader, awaitPublished, google } = yield* setup({
          cli: { payload: CLI_USAGE_PAYLOAD },
          route: () => {
            startedCount += 1;
            if (startedCount >= 2) markBothStarted();
            return "hang";
          },
          timeouts: { request: "50 millis", read: "30 seconds" },
        });
        yield* reader.status;
        yield* Effect.promise(() => bothStarted);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* TestClock.adjust("100 millis");

        const snapshot = yield* awaitPublished;
        assert.isDefined(snapshot.accountUsage);
        assert.equal(snapshot.auth.capabilities?.usage, undefined);
        assert.isAbove(google.aborted.length, 0);
      }),
  );

  it.effect(
    "persists a rotated refresh token from CLI renewal and keeps banked-reset claims working",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-10-09T12:00:00Z"));
        const rotatedRaw = formatTokenJson({
          accessToken: "ya29.rotated-access",
          refresh: "1//rotated-refresh-token",
          expiry: "2026-10-09T14:00:00Z",
          email: "someone@example.com",
        });
        const { readOnce, profileDir } = yield* setup({
          token: {
            accessToken: "ya29.expired",
            refresh: REFRESH_TOKEN,
            expiry: "2026-10-09T11:00:00Z",
            email: "someone@example.com",
          },
          cli: { payload: CLI_USAGE_PAYLOAD, renewedTokenRaw: rotatedRaw },
        });

        const snapshot = yield* readOnce;
        assert.isDefined(snapshot.accountUsage);
        assert.equal(snapshot.auth.capabilities?.usage, undefined);
        const onDisk = yield* Effect.promise(() =>
          fs.readFile(antigravityTokenPath(profileDir), "utf8"),
        );
        assert.include(onDisk, "1//rotated-refresh-token");
        assert.include(onDisk, "ya29.rotated-access");
      }),
  );

  it.effect("does not write back a renewed token while the launch gate is closed", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-10-09T12:00:00Z"));
      const gate = makeLaunchGate();
      const renewedRaw = formatTokenJson({
        accessToken: "ya29.renewed-while-closed",
        expiry: "2026-10-09T14:00:00Z",
      });
      const { readOnce, profileDir } = yield* setup({
        gate,
        token: { accessToken: "ya29.initial-token", expiry: "2026-10-09T11:00:00Z" },
        cli: () => {
          // Simulate sign-out closing the gate after the CLI process returned.
          gate.busy = true;
          return { payload: CLI_USAGE_PAYLOAD, renewedTokenRaw: renewedRaw };
        },
      });

      yield* readOnce;
      const onDisk = yield* Effect.promise(() =>
        fs.readFile(antigravityTokenPath(profileDir), "utf8"),
      );
      assert.include(onDisk, "ya29.initial-token");
      assert.notInclude(onDisk, "ya29.renewed-while-closed");
    }),
  );

  it.effect(
    "preserves healthy CLI quota windows when a banked-reset claim lookup finds no credits",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-10-09T12:00:00Z"));
        const { readOnce, reader, current } = yield* setup({
          route: googleRoute({
            summary: { body: { bankedResets: [] } },
            claim: {
              status: 404,
              body: { error: { code: 404, status: "NOT_FOUND", message: "missing" } },
            },
          }),
        });

        const before = yield* readOnce;
        assert.isDefined(before.accountUsage);
        assert.equal(before.auth.capabilities?.usage, undefined);

        const result = yield* reader.claimBankedReset({
          idempotencyKey: "req-missing-credit",
          creditId: "missing-reset-id",
        });
        assert.deepEqual(result, { outcome: "noCredit" });

        const after = yield* current;
        assert.deepEqual(windowsOf(after), windowsOf(before));
        assert.equal(after.auth.capabilities?.usage, undefined);
      }),
  );
});
