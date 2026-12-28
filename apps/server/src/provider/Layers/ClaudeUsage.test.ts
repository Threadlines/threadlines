import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import { isExtraUsageOpen } from "@threadlines/shared/usageAccountSelection";
import { describe, expect, it } from "vite-plus/test";

import {
  applyClaudeRateLimitInfoToAccountUsage,
  CLAUDE_CODE_OAUTH_TOKEN_ENV,
  CLAUDE_MACOS_KEYCHAIN_SERVICE,
  claudeSignInEndsWindow,
  claudeUsageCheckFromGetUsage,
  type ClaudeGetUsageAnswer,
  extractClaudeOAuthCredential,
  keepEarlierScopedWindows,
  normalizeClaudeAccountUsage,
  normalizeClaudeExtraUsage,
  normalizeClaudeScopedUsageWindow,
  normalizeClaudeUsageResetsAt,
  normalizeClaudeUsageWindow,
  carryClaudeAccountUsageForward,
  claudeKeychainServiceName,
  isClaudeSignInRenewalDue,
  preferNewerClaudeUsageReadings,
  readClaudeStoredSignIn,
} from "./ClaudeUsage.ts";

const encoder = new TextEncoder();

function mockHandle(result: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
}) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.code ?? 0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(result.stdout ?? "")),
    stderr: Stream.make(encoder.encode(result.stderr ?? "")),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function mockSpawnerLayer(
  handler: (args: ReadonlyArray<string>) => {
    readonly stdout?: string;
    readonly stderr?: string;
    readonly code?: number;
  },
) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const cmd = command as unknown as { readonly args: ReadonlyArray<string> };
      const args = Array.isArray(cmd.args) ? cmd.args : [];
      return Effect.succeed(mockHandle(handler(args)));
    }),
  );
}

describe("normalizeClaudeUsageResetsAt", () => {
  it("parses ISO 8601 strings to epoch milliseconds", () => {
    expect(normalizeClaudeUsageResetsAt("2026-06-10T12:00:00.000Z")).toBe(
      Date.parse("2026-06-10T12:00:00.000Z"),
    );
  });

  it("passes finite positive numbers through rounded", () => {
    expect(normalizeClaudeUsageResetsAt(1_781_179_200.4)).toBe(1_781_179_200);
  });

  it("returns undefined for null, missing, and unparseable values", () => {
    expect(normalizeClaudeUsageResetsAt(null)).toBeUndefined();
    expect(normalizeClaudeUsageResetsAt(undefined)).toBeUndefined();
    expect(normalizeClaudeUsageResetsAt("not-a-date")).toBeUndefined();
    expect(normalizeClaudeUsageResetsAt(0)).toBeUndefined();
    expect(normalizeClaudeUsageResetsAt(-5)).toBeUndefined();
  });
});

describe("extractClaudeOAuthCredential", () => {
  it("keeps only when the sign-in expires and whether it can renew, never its tokens", () => {
    expect(
      extractClaudeOAuthCredential({
        claudeAiOauth: { accessToken: " token ", refreshToken: "refresh", expiresAt: 1 },
      }),
    ).toEqual({ expiresAt: 1, renewable: true });
    expect(extractClaudeOAuthCredential({ claudeAiOauth: { accessToken: "token" } })).toEqual({
      renewable: false,
    });
  });

  it("reads when the sign-in ends, as Claude Code reads it", () => {
    const end = Date.parse("2026-11-20T00:00:00.000Z");
    const read = (claudeAiOauth: Record<string, unknown>) =>
      extractClaudeOAuthCredential({ claudeAiOauth: { accessToken: "token", ...claudeAiOauth } })
        ?.signInEndsAt;
    expect(read({ refreshToken: "refresh", refreshTokenExpiresAt: end })).toBe(end);
    // No refresh token: nothing renews, so there is no sign-in end to speak of.
    expect(read({ refreshTokenExpiresAt: end })).toBeUndefined();
    // The access token runs more than 3 days past it: an end an older login
    // left behind, which Claude Code ignores too.
    expect(
      read({
        refreshToken: "refresh",
        refreshTokenExpiresAt: end,
        expiresAt: end + 4 * 24 * 60 * 60 * 1000,
      }),
    ).toBeUndefined();
    expect(read({ refreshToken: "refresh", refreshTokenExpiresAt: null })).toBeUndefined();
  });

  it("gives the window a stored sign-in ends in, and knows a failed read from none", () => {
    const end = Date.parse("2026-11-20T00:00:00.000Z");
    const now = Date.parse("2026-11-12T00:00:00.000Z");
    const present = (signInEndsAt?: number) => ({
      _tag: "Present" as const,
      credential: {
        renewable: true,
        ...(signInEndsAt !== undefined ? { signInEndsAt } : {}),
      },
    });
    expect(claudeSignInEndsWindow(present(end), now)).toEqual({
      earliest: "2026-11-17T00:00:00.000Z",
      latest: "2026-11-20T00:00:00.000Z",
    });
    expect(claudeSignInEndsWindow(present(), now)).toBeUndefined();
    expect(claudeSignInEndsWindow({ _tag: "Absent" }, now)).toBeUndefined();
    expect(claudeSignInEndsWindow({ _tag: "Unreadable", transient: true }, now)).toBe("unknown");
    // More than ten years out is bad data.
    expect(claudeSignInEndsWindow(present(now + 3_651 * 24 * 60 * 60 * 1000), now)).toBeUndefined();
  });

  it("returns undefined when the token is missing", () => {
    expect(extractClaudeOAuthCredential({ claudeAiOauth: { accessToken: " " } })).toBeUndefined();
    expect(extractClaudeOAuthCredential(undefined)).toBeUndefined();
  });
});

describe("readClaudeStoredSignIn", () => {
  it("does not use the provider long-lived OAuth token for usage credentials", async () => {
    const previousToken = process.env[CLAUDE_CODE_OAUTH_TOKEN_ENV];
    process.env[CLAUDE_CODE_OAUTH_TOKEN_ENV] = "env-token";
    try {
      const credential = await Effect.runPromise(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const homePath = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "threadlines-claude-usage-",
          });
          return yield* readClaudeStoredSignIn(
            { homePath, accountFolder: "" },
            { platform: "linux" },
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              mockSpawnerLayer(() => {
                throw new Error("keychain should not be queried");
              }),
            ),
          ),
        ),
      );
      expect(credential).toEqual({ _tag: "Absent" });
    } finally {
      if (previousToken === undefined) {
        delete process.env[CLAUDE_CODE_OAUTH_TOKEN_ENV];
      } else {
        process.env[CLAUDE_CODE_OAUTH_TOKEN_ENV] = previousToken;
      }
    }
  });

  it("reads the config folder's file when the keychain has no item", async () => {
    const credential = await Effect.runPromise(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homePath = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "threadlines-claude-usage-",
        });
        yield* fileSystem.makeDirectory(path.join(homePath, ".claude"));
        yield* fileSystem.writeFileString(
          path.join(homePath, ".claude", ".credentials.json"),
          '{"claudeAiOauth":{"accessToken":"file-token","expiresAt":1},"account":{"email":"file@example.com"},"organizationUuid":"file-org"}',
        );

        return yield* readClaudeStoredSignIn(
          { homePath, accountFolder: "" },
          { platform: "darwin" },
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            // Like the CLI, the keychain is asked first; it has nothing here.
            mockSpawnerLayer(() => ({ code: 44 })),
          ),
        ),
      ),
    );

    expect(credential).toEqual({
      _tag: "Present",
      credential: { expiresAt: 1, renewable: false },
    });
  });

  it("reads the Claude Code keychain item on macOS", async () => {
    const credential = await Effect.runPromise(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const homePath = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "threadlines-claude-usage-",
        });
        return yield* readClaudeStoredSignIn(
          { homePath, accountFolder: "" },
          { platform: "darwin" },
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            mockSpawnerLayer((args) => {
              expect(args).toEqual([
                "find-generic-password",
                "-a",
                expect.any(String),
                "-w",
                "-s",
                CLAUDE_MACOS_KEYCHAIN_SERVICE,
              ]);
              return {
                stdout:
                  '{"claudeAiOauth":{"accessToken":"keychain-token","expiresAt":1},"organizationUuid":"keychain-org"}',
              };
            }),
          ),
        ),
      ),
    );

    expect(credential).toEqual({
      _tag: "Present",
      credential: { expiresAt: 1, renewable: false },
    });
  });

  it("retries the macOS keychain lookup without account scoping", async () => {
    const seenArgs: Array<ReadonlyArray<string>> = [];
    const credential = await Effect.runPromise(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const homePath = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "threadlines-claude-usage-",
        });
        return yield* readClaudeStoredSignIn(
          { homePath, accountFolder: "" },
          { platform: "darwin" },
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            mockSpawnerLayer((args) => {
              seenArgs.push(args);
              if (seenArgs.length === 1) return { code: 44 };
              return {
                stdout:
                  '{"claudeAiOauth":{"accessToken":"service-token"},"organizationUuid":"service-org"}',
              };
            }),
          ),
        ),
      ),
    );

    expect(seenArgs).toEqual([
      [
        "find-generic-password",
        "-a",
        expect.any(String),
        "-w",
        "-s",
        CLAUDE_MACOS_KEYCHAIN_SERVICE,
      ],
      ["find-generic-password", "-w", "-s", CLAUDE_MACOS_KEYCHAIN_SERVICE],
    ]);
    expect(credential).toEqual({
      _tag: "Present",
      credential: { renewable: false },
    });
  });

  it("does not query keychain on non-macOS platforms", async () => {
    const credential = await Effect.runPromise(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const homePath = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "threadlines-claude-usage-",
        });
        return yield* readClaudeStoredSignIn(
          { homePath, accountFolder: "" },
          { platform: "linux" },
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            mockSpawnerLayer(() => {
              throw new Error("keychain should not be queried");
            }),
          ),
        ),
      ),
    );

    expect(credential).toEqual({ _tag: "Absent" });
  });
});

describe("normalizeClaudeUsageWindow", () => {
  it("rounds and clamps utilization and derives remaining percent", () => {
    expect(
      normalizeClaudeUsageWindow({ utilization: 30.6, resets_at: "2026-06-10T12:00:00.000Z" }, 300),
    ).toEqual({
      usedPercent: 31,
      remainingPercent: 69,
      resetsAt: Date.parse("2026-06-10T12:00:00.000Z"),
      windowDurationMins: 300,
    });
  });

  it("clamps utilization above 100", () => {
    expect(normalizeClaudeUsageWindow({ utilization: 130 }, 300)).toEqual({
      usedPercent: 100,
      remainingPercent: 0,
      windowDurationMins: 300,
    });
  });

  it("returns undefined when utilization is missing", () => {
    expect(normalizeClaudeUsageWindow(undefined, 300)).toBeUndefined();
    expect(normalizeClaudeUsageWindow(null, 300)).toBeUndefined();
    expect(
      normalizeClaudeUsageWindow({ resets_at: "2026-06-10T12:00:00.000Z" }, 300),
    ).toBeUndefined();
    expect(normalizeClaudeUsageWindow({ utilization: null }, 300)).toBeUndefined();
  });
});

describe("normalizeClaudeScopedUsageWindow", () => {
  it("maps model-scoped weekly limits with severity", () => {
    expect(
      normalizeClaudeScopedUsageWindow({
        kind: "weekly_scoped",
        group: "weekly",
        percent: 78.4,
        severity: "warning",
        resets_at: "2026-07-10T03:00:00.000Z",
        scope: { model: { display_name: "Fable" }, surface: null },
      }),
    ).toEqual({
      scopeLabel: "Fable",
      usedPercent: 78,
      remainingPercent: 22,
      resetsAt: Date.parse("2026-07-10T03:00:00.000Z"),
      windowDurationMins: 10_080,
      severity: "warning",
    });
  });

  it("falls back to the surface scope label", () => {
    expect(
      normalizeClaudeScopedUsageWindow({
        group: "weekly",
        percent: 12,
        scope: { model: null, surface: "cowork" },
      }),
    ).toEqual({
      scopeLabel: "cowork",
      usedPercent: 12,
      remainingPercent: 88,
      windowDurationMins: 10_080,
    });
  });

  it("skips unscoped entries and entries missing a percent or scope label", () => {
    expect(
      normalizeClaudeScopedUsageWindow({
        kind: "session",
        group: "session",
        percent: 35,
        scope: null,
      }),
    ).toBeUndefined();
    expect(
      normalizeClaudeScopedUsageWindow({
        kind: "weekly_scoped",
        group: "weekly",
        scope: { model: { display_name: "Fable" } },
      }),
    ).toBeUndefined();
    expect(
      normalizeClaudeScopedUsageWindow({
        kind: "weekly_scoped",
        group: "weekly",
        percent: 10,
        scope: { model: { display_name: "  " }, surface: null },
      }),
    ).toBeUndefined();
  });
});

describe("normalizeClaudeAccountUsage", () => {
  const checkedAt = "2026-06-10T00:00:00.000Z";

  it("maps five_hour and seven_day windows onto one claude limit", () => {
    expect(
      normalizeClaudeAccountUsage(
        {
          five_hour: { utilization: 31, resets_at: "2026-06-10T02:32:00.000Z" },
          seven_day: { utilization: 69, resets_at: "2026-06-10T20:48:00.000Z" },
        },
        checkedAt,
      ),
    ).toEqual({
      source: "claude-oauth-usage",
      checkedAt,
      primaryLimitId: "claude",
      limits: [
        {
          limitId: "claude",
          primary: {
            usedPercent: 31,
            remainingPercent: 69,
            resetsAt: Date.parse("2026-06-10T02:32:00.000Z"),
            windowDurationMins: 300,
            checkedAt,
          },
          secondary: {
            usedPercent: 69,
            remainingPercent: 31,
            resetsAt: Date.parse("2026-06-10T20:48:00.000Z"),
            windowDurationMins: 10_080,
            checkedAt,
          },
        },
      ],
    });
  });

  it("keeps the weekly window when the 5h window is absent", () => {
    expect(
      normalizeClaudeAccountUsage(
        {
          five_hour: null,
          seven_day: { utilization: 12 },
        },
        checkedAt,
      ),
    ).toEqual({
      source: "claude-oauth-usage",
      checkedAt,
      primaryLimitId: "claude",
      limits: [
        {
          limitId: "claude",
          secondary: {
            usedPercent: 12,
            remainingPercent: 88,
            windowDurationMins: 10_080,
            checkedAt,
          },
        },
      ],
    });
  });

  it("keeps a zero-percent Sonnet week alongside a capped session and extra usage", () => {
    expect(
      normalizeClaudeAccountUsage(
        {
          five_hour: { utilization: 100, resets_at: "2026-06-10T18:30:00.000Z" },
          seven_day: { utilization: 9, resets_at: "2026-06-12T03:00:00.000Z" },
          seven_day_sonnet: { utilization: 0, resets_at: "2026-06-12T03:00:00.000Z" },
          extra_usage: {
            is_enabled: true,
            monthly_limit: null,
            used_credits: 9202,
          },
        },
        checkedAt,
      ),
    ).toEqual({
      source: "claude-oauth-usage",
      checkedAt,
      primaryLimitId: "claude",
      limits: [
        {
          limitId: "claude",
          primary: {
            usedPercent: 100,
            remainingPercent: 0,
            resetsAt: Date.parse("2026-06-10T18:30:00.000Z"),
            windowDurationMins: 300,
            checkedAt,
          },
          secondary: {
            usedPercent: 9,
            remainingPercent: 91,
            resetsAt: Date.parse("2026-06-12T03:00:00.000Z"),
            windowDurationMins: 10_080,
            checkedAt,
          },
          scoped: [
            {
              scopeLabel: "Sonnet",
              usedPercent: 0,
              remainingPercent: 100,
              resetsAt: Date.parse("2026-06-12T03:00:00.000Z"),
              windowDurationMins: 10_080,
              checkedAt,
            },
          ],
          extraUsage: {
            limit: "unlimited",
            used: "$92.02",
            remainingPercent: 100,
            unlimited: true,
            checkedAt,
          },
        },
      ],
    });
  });

  it("appends scoped limits from the generic limits array", () => {
    expect(
      normalizeClaudeAccountUsage(
        {
          five_hour: { utilization: 35, resets_at: "2026-07-04T05:30:00.000Z" },
          seven_day: { utilization: 39, resets_at: "2026-07-10T03:00:00.000Z" },
          limits: [
            {
              kind: "session",
              group: "session",
              percent: 35,
              severity: "normal",
              resets_at: "2026-07-04T05:30:00.000Z",
              scope: null,
            },
            {
              kind: "weekly_all",
              group: "weekly",
              percent: 39,
              severity: "normal",
              resets_at: "2026-07-10T03:00:00.000Z",
              scope: null,
            },
            {
              kind: "weekly_scoped",
              group: "weekly",
              percent: 78,
              severity: "warning",
              resets_at: "2026-07-10T03:00:00.000Z",
              scope: { model: { display_name: "Fable" }, surface: null },
            },
          ],
        },
        checkedAt,
      ),
    ).toEqual({
      source: "claude-oauth-usage",
      checkedAt,
      primaryLimitId: "claude",
      limits: [
        {
          limitId: "claude",
          primary: {
            usedPercent: 35,
            remainingPercent: 65,
            resetsAt: Date.parse("2026-07-04T05:30:00.000Z"),
            windowDurationMins: 300,
            checkedAt,
          },
          secondary: {
            usedPercent: 39,
            remainingPercent: 61,
            resetsAt: Date.parse("2026-07-10T03:00:00.000Z"),
            windowDurationMins: 10_080,
            checkedAt,
          },
          scoped: [
            {
              scopeLabel: "Fable",
              usedPercent: 78,
              remainingPercent: 22,
              resetsAt: Date.parse("2026-07-10T03:00:00.000Z"),
              windowDurationMins: 10_080,
              checkedAt,
              severity: "warning",
            },
          ],
        },
      ],
    });
  });

  it("keeps scoped limits when the top-level windows are absent", () => {
    expect(
      normalizeClaudeAccountUsage(
        {
          five_hour: null,
          seven_day: null,
          limits: [
            {
              kind: "weekly_scoped",
              group: "weekly",
              percent: 78,
              scope: { model: { display_name: "Fable" }, surface: null },
            },
          ],
        },
        checkedAt,
      ),
    ).toEqual({
      source: "claude-oauth-usage",
      checkedAt,
      primaryLimitId: "claude",
      limits: [
        {
          limitId: "claude",
          scoped: [
            {
              scopeLabel: "Fable",
              usedPercent: 78,
              remainingPercent: 22,
              windowDurationMins: 10_080,
              checkedAt,
            },
          ],
        },
      ],
    });
  });

  it("returns undefined when no window carries utilization data", () => {
    expect(normalizeClaudeAccountUsage({}, checkedAt)).toBeUndefined();
    expect(
      normalizeClaudeAccountUsage({ five_hour: null, seven_day: null }, checkedAt),
    ).toBeUndefined();
    expect(
      normalizeClaudeAccountUsage({ five_hour: null, seven_day: null, limits: [] }, checkedAt),
    ).toBeUndefined();
  });
});

describe("applyClaudeRateLimitInfoToAccountUsage", () => {
  const checkedAt = "2026-07-09T00:00:00.000Z";
  const baseUsage = normalizeClaudeAccountUsage(
    {
      five_hour: { utilization: 31, resets_at: "2026-07-09T02:32:00.000Z" },
      seven_day: { utilization: 69, resets_at: "2026-07-10T20:48:00.000Z" },
      limits: [
        {
          kind: "weekly_scoped",
          group: "weekly",
          percent: 40,
          resets_at: "2026-07-10T03:00:00.000Z",
          scope: { model: { display_name: "Opus" }, surface: null },
        },
      ],
    },
    "2026-07-08T23:00:00.000Z",
  )!;

  it("creates a fresh snapshot from a five_hour event when no usage exists", () => {
    expect(
      applyClaudeRateLimitInfoToAccountUsage(
        undefined,
        { rateLimitType: "five_hour", utilization: 0.424, resetsAt: 1_783_000_000 },
        checkedAt,
      ),
    ).toEqual({
      source: "claude-oauth-usage",
      checkedAt,
      primaryLimitId: "claude",
      pendingPlanRead: true,
      limits: [
        {
          limitId: "claude",
          primary: {
            usedPercent: 42,
            remainingPercent: 58,
            resetsAt: 1_783_000_000,
            windowDurationMins: 300,
            checkedAt,
          },
        },
      ],
    });
  });

  it("patches the 5h window and preserves the weekly and scoped windows", () => {
    const next = applyClaudeRateLimitInfoToAccountUsage(
      baseUsage,
      { rateLimitType: "five_hour", utilization: 0.55, resetsAt: 1_783_111_111 },
      checkedAt,
    );
    expect(next).toEqual({
      ...baseUsage,
      checkedAt,
      limits: [
        {
          ...baseUsage.limits[0]!,
          primary: {
            usedPercent: 55,
            remainingPercent: 45,
            resetsAt: 1_783_111_111,
            windowDurationMins: 300,
            checkedAt,
          },
        },
      ],
    });
    expect(next?.limits[0]?.secondary).toEqual(baseUsage.limits[0]?.secondary);
    expect(next?.limits[0]?.scoped).toEqual(baseUsage.limits[0]?.scoped);
  });

  it("reads the event's 0-1 utilization as a percent when patching the weekly window", () => {
    const next = applyClaudeRateLimitInfoToAccountUsage(
      baseUsage,
      { rateLimitType: "seven_day", utilization: 0.79 },
      checkedAt,
    );
    expect(next?.limits[0]?.secondary).toEqual({
      usedPercent: 79,
      remainingPercent: 21,
      windowDurationMins: 10_080,
      checkedAt,
    });
    expect(next?.limits[0]?.primary).toEqual(baseUsage.limits[0]?.primary);
  });

  it("patches every window in unifiedWindows, even below the warning threshold", () => {
    const next = applyClaudeRateLimitInfoToAccountUsage(
      baseUsage,
      {
        rateLimitType: "five_hour",
        resetsAt: 1_783_111_111,
        unifiedWindows: {
          five_hour: { utilization: 0.13, resetsAt: 1_783_111_111 },
          seven_day: { utilization: 0.72, resetsAt: 1_783_222_222 },
          seven_day_overage_included: { utilization: 0.9, resetsAt: 1_783_222_222 },
        },
      },
      checkedAt,
    );
    expect(next).toEqual({
      ...baseUsage,
      checkedAt,
      limits: [
        {
          ...baseUsage.limits[0]!,
          primary: {
            usedPercent: 13,
            remainingPercent: 87,
            resetsAt: 1_783_111_111,
            windowDurationMins: 300,
            checkedAt,
          },
          secondary: {
            usedPercent: 72,
            remainingPercent: 28,
            resetsAt: 1_783_222_222,
            windowDurationMins: 10_080,
            checkedAt,
          },
        },
      ],
    });
  });

  it("patches a matching scoped window from a per-model event", () => {
    const next = applyClaudeRateLimitInfoToAccountUsage(
      baseUsage,
      { rateLimitType: "seven_day_opus", utilization: 0.62, resetsAt: 1_783_222_222 },
      checkedAt,
    );
    expect(next?.limits[0]?.scoped).toEqual([
      {
        scopeLabel: "Opus",
        usedPercent: 62,
        remainingPercent: 38,
        resetsAt: 1_783_222_222,
        windowDurationMins: 10_080,
        checkedAt,
      },
    ]);
    expect(next?.limits[0]?.primary).toEqual(baseUsage.limits[0]?.primary);
  });

  describe("weekly model events", () => {
    const readAt = "2026-07-08T23:59:00.000Z";
    const event = { rateLimitType: "seven_day_opus", utilization: 0.8 };
    const week = (display_name: string) => ({
      scope: { model: { display_name } },
      group: "weekly",
      percent: 40,
      resets_at: "2026-07-09T12:00:00.000Z",
    });
    const session = {
      ...week("Opus"),
      group: "session",
      percent: 95,
      resets_at: "2026-07-09T01:00:00.000Z",
    };

    it.each(["session", "weekly"])(
      "protects a capped Opus session with the %s row first",
      (first) => {
        const sessionFirst = first === "session";
        const current = normalizeClaudeAccountUsage(
          {
            seven_day: { utilization: 25, resets_at: "2026-07-10T00:00:00.000Z" },
            limits: sessionFirst ? [session, week("Opus")] : [week("Opus"), session],
          },
          readAt,
        );
        const next = applyClaudeRateLimitInfoToAccountUsage(current, event, checkedAt);
        const rows = next?.limits[0]?.scoped;
        expect(rows?.[sessionFirst ? 0 : 1]).toEqual({
          scopeLabel: "Opus",
          windowDurationMins: 300,
          usedPercent: 95,
          remainingPercent: 5,
          resetsAt: Date.parse(session.resets_at),
          checkedAt: readAt,
        });
        expect(rows?.[sessionFirst ? 1 : 0]).toEqual({
          scopeLabel: "Opus",
          windowDurationMins: 10_080,
          usedPercent: 80,
          remainingPercent: 20,
          resetsAt: Date.parse(week("Opus").resets_at),
          checkedAt,
        });
        expect(next?.limits[0]?.secondary).toEqual(current?.limits[0]?.secondary);
      },
    );

    it("recognizes a Claude-prefixed Sonnet label regardless of case", () => {
      const current = normalizeClaudeAccountUsage({ limits: [week("Claude SONNET")] }, readAt);
      const next = applyClaudeRateLimitInfoToAccountUsage(
        current,
        { rateLimitType: "seven_day_sonnet", utilization: 0.8 },
        checkedAt,
      );
      expect(next?.limits[0]?.scoped).toMatchObject([
        { scopeLabel: "Claude SONNET", usedPercent: 80, checkedAt },
      ]);
    });

    it.each([
      { reason: "a session alone", limits: [session] },
      { reason: "an unknown period", limits: [{ ...week("Opus"), group: "unknown" }] },
      { reason: "a partial word", limits: [week("Octopus")] },
      { reason: "a combined pool", limits: [week("Opus and Sonnet")] },
      { reason: "two matching weeks", limits: [week("Opus"), week("Claude Opus")] },
    ])("does not patch $reason", ({ limits }) => {
      const current = normalizeClaudeAccountUsage({ limits }, readAt);
      expect(applyClaudeRateLimitInfoToAccountUsage(current, event, checkedAt)).toBeUndefined();
    });
  });

  describe("a weekly limit some models have to themselves", () => {
    const readAt = "2026-12-27T20:39:50.000Z";
    const refusedAt = "2026-12-27T20:47:07.000Z";
    const resetsAt = 1_799_002_800;
    const weekRow = (display_name: string, percent: number) => ({
      kind: "weekly_scoped",
      group: "weekly",
      percent,
      resets_at: "2027-01-03T19:00:00.708Z",
      scope: { model: { display_name }, surface: null },
    });
    const usageWith = (...limits: ReadonlyArray<ReturnType<typeof weekRow>>) =>
      normalizeClaudeAccountUsage(
        { seven_day: { utilization: 56, resets_at: "2027-01-03T19:00:00.708Z" }, limits },
        readAt,
      )!;
    const scope = (utilization: number, at_limit: boolean, resets_at = resetsAt) => ({
      usage_scope: "264d05e766ec",
      utilization,
      resets_at,
      at_limit,
    });
    const usedPercents = (usage: ReturnType<typeof usageWith> | undefined) =>
      usage?.limits[0]?.scoped?.map((row) => `${row.scopeLabel} ${row.usedPercent}%`);
    /** A refusal whose error note names the model. */
    const refusedFable = {
      status: "rejected",
      resetsAt,
      rateLimitType: "seven_day_overage_included",
      limitModel: "Fable",
    };

    /** A refusal held since the week before, beside the new week's figure. */
    const heldRefusal = {
      ...refusedFable,
      resetsAt: 1_798_398_000,
      unifiedWindows: { seven_day_overage_included: { utilization: 0.98, resetsAt } },
    };

    it("marks Fable spent from a refused reply, beside a week with room", () => {
      const next = applyClaudeRateLimitInfoToAccountUsage(
        usageWith(weekRow("Fable", 83)),
        {
          status: "rejected",
          resetsAt,
          rateLimitType: "seven_day_overage_included",
          unifiedWindows: {
            seven_day: { utilization: 0.56, resetsAt, status: "allowed" },
            seven_day_overage_included: { utilization: 1, resetsAt, status: "rejected" },
          },
          usageScopes: { claimed: scope(1, true), others: {} },
        },
        refusedAt,
      );
      expect(next?.limits[0]?.scoped).toEqual([
        {
          scopeLabel: "Fable",
          usedPercent: 100,
          remainingPercent: 0,
          resetsAt,
          windowDurationMins: 10_080,
          checkedAt: refusedAt,
        },
      ]);
      expect(next?.limits[0]?.secondary?.usedPercent).toBe(56);
    });

    // The top-level reading can be an earlier reply's: here 86% when Fable was spent.
    it("reads Fable from another model's reply and not from its held warning", () => {
      const next = applyClaudeRateLimitInfoToAccountUsage(
        usageWith(weekRow("Fable", 83)),
        {
          status: "allowed_warning",
          resetsAt,
          rateLimitType: "seven_day_overage_included",
          utilization: 0.86,
          unifiedWindows: { seven_day: { utilization: 0.56, resetsAt, status: "allowed" } },
          usageScopes: { others: { "264d05e766ec": scope(1.04, true) } },
        },
        refusedAt,
      );
      expect(usedPercents(next)).toEqual(["Fable 100%"]);
    });

    it.each([
      {
        name: "follows a limit with room",
        rows: [weekRow("Fable", 83)],
        info: { usageScopes: { claimed: scope(0.91, false), others: {} } },
        expected: ["Fable 91%"],
      },
      {
        name: "counts a limit with no room for a request as spent",
        rows: [weekRow("Fable", 83)],
        info: { usageScopes: { claimed: scope(0.99, true), others: {} } },
        expected: ["Fable 100%"],
      },
      {
        name: "reads the model week from a reply without scopes",
        rows: [weekRow("Fable", 83)],
        info: {
          unifiedWindows: { seven_day_overage_included: { utilization: 0.9, resetsAt } },
        },
        expected: ["Fable 90%"],
      },
      {
        name: "marks the model a refusal names, though it gives no figure",
        rows: [weekRow("Fable", 83), weekRow("Mythos", 12)],
        info: refusedFable,
        expected: ["Fable 100%", "Mythos 12%"],
      },
      {
        name: "marks the model a refusal names among several scopes",
        rows: [weekRow("Fable", 83), weekRow("Mythos", 12)],
        info: {
          ...refusedFable,
          usageScopes: { claimed: scope(1, true), others: { b: scope(0.12, false) } },
        },
        expected: ["Fable 100%", "Mythos 12%"],
      },
      {
        name: "keeps each window beside a refusal to its own model",
        rows: [weekRow("Fable", 83), weekRow("Opus", 12)],
        info: {
          ...refusedFable,
          unifiedWindows: {
            seven_day_opus: { utilization: 0.4, resetsAt },
            overage: { utilization: 0.3, resetsAt },
          },
        },
        expected: ["Fable 100%", "Opus 40%"],
      },
      {
        name: "reads an unnamed limit beside a family with an event of its own",
        rows: [weekRow("Fable", 80), weekRow("Opus", 100)],
        info: { usageScopes: { claimed: scope(1, true), others: {} } },
        expected: ["Fable 100%", "Opus 100%"],
      },
      {
        name: "doesn't round a limit with room up to spent",
        rows: [weekRow("Fable", 83)],
        info: { usageScopes: { claimed: scope(0.996, false), others: {} } },
        expected: ["Fable 99%"],
      },
      {
        name: "doesn't keep a check's 99.6% as spent",
        rows: [weekRow("Fable", 99.6)],
        info: { usageScopes: { claimed: scope(0.996, false), others: {} } },
        expected: ["Fable 99%"],
      },
      {
        name: "keeps a refusal beside a figure with no verdict of its own",
        rows: [weekRow("Fable", 83)],
        info: {
          ...refusedFable,
          unifiedWindows: { seven_day_overage_included: { utilization: 0.99, resetsAt } },
        },
        expected: ["Fable 100%"],
      },
      {
        name: "keeps a refusal whose scopes are all from before the reset",
        rows: [weekRow("Fable", 83)],
        info: {
          unifiedWindows: {
            seven_day_overage_included: { utilization: 1, resetsAt, status: "rejected" },
          },
          usageScopes: { others: { a: scope(1, true, 1_798_398_000) } },
        },
        expected: ["Fable 100%"],
      },
      {
        name: "doesn't put a refusal from before the reset on the new week",
        rows: [weekRow("Fable", 2)],
        info: heldRefusal,
        expected: ["Fable 98%"],
      },
      {
        name: "reopens a spent limit that was raised",
        rows: [weekRow("Fable", 100)],
        info: { usageScopes: { claimed: scope(0.5, false), others: {} } },
        expected: ["Fable 50%"],
      },
    ])("$name", ({ rows, info, expected }) => {
      const next = applyClaudeRateLimitInfoToAccountUsage(usageWith(...rows), info, refusedAt);
      expect(usedPercents(next)).toEqual(expected);
    });

    it.each([
      {
        name: "two model weeks that an unnamed limit could be",
        rows: [weekRow("Fable", 83), weekRow("Mythos", 12)],
        info: { usageScopes: { claimed: scope(1, true), others: {} } },
      },
      {
        name: "a family with an event of its own",
        rows: [weekRow("Opus", 40)],
        info: { usageScopes: { claimed: scope(1, true), others: {} } },
      },
      {
        name: "several scopes",
        rows: [weekRow("Fable", 83)],
        info: { usageScopes: { claimed: scope(1, true), others: { b: scope(0.1, false) } } },
      },
      {
        name: "a scope from before its reset",
        rows: [weekRow("Fable", 2)],
        info: { usageScopes: { others: { a: scope(1, true, 1_798_398_000) } } },
      },
      {
        name: "a spent limit that reads 99%",
        rows: [weekRow("Fable", 100)],
        info: { usageScopes: { claimed: scope(0.99, false), others: {} } },
      },
      {
        name: "a warning held since before the reset",
        rows: [weekRow("Fable", 2)],
        info: {
          status: "allowed_warning",
          rateLimitType: "seven_day_overage_included",
          utilization: 0.86,
          resetsAt: 1_798_398_000,
        },
      },
      {
        name: "a figure from before the reset",
        rows: [weekRow("Fable", 2)],
        info: {
          unifiedWindows: {
            seven_day_overage_included: { utilization: 0.86, resetsAt: 1_798_398_000 },
          },
        },
      },
      {
        name: "a refusal of extra usage that names a model",
        rows: [weekRow("Fable", 83)],
        info: { ...refusedFable, rateLimitType: "overage" },
      },
      {
        name: "a refusal by the team's shared pool",
        rows: [weekRow("Fable", 83)],
        info: {
          status: "rejected",
          limitScope: "group_pool",
          rateLimitType: "seven_day_overage_included",
        },
      },
    ])("leaves the reading alone for $name", ({ rows, info }) => {
      expect(
        applyClaudeRateLimitInfoToAccountUsage(usageWith(...rows), info, refusedAt),
      ).toBeUndefined();
    });

    const lateReply = { usageScopes: { claimed: scope(0.98, false), others: {} } };

    /** Fable's row after a refusal at each of these times. */
    const refusedOn = (...times: ReadonlyArray<string>) =>
      times.reduce(
        (usage, at) =>
          applyClaudeRateLimitInfoToAccountUsage(usage, refusedFable, `2026-12-27T${at}.000Z`) ??
          usage,
        usageWith(weekRow("Fable", 83)),
      );

    it.each([
      { name: "a reply from just before a refusal", refusals: ["20:47:07"], at: "20:47:09" },
      {
        name: "a reply from just before a repeated refusal",
        refusals: ["20:47:07", "20:50:07"],
        at: "20:50:09",
      },
      {
        name: "a reply from just before a refusal that names no reset",
        refusals: ["20:47:07"],
        at: "20:47:09",
        reply: { rateLimitType: "seven_day_overage_included", utilization: 0.98 },
      },
    ])("ignores $name", ({ refusals, at, reply = lateReply }) => {
      expect(
        applyClaudeRateLimitInfoToAccountUsage(
          refusedOn(...refusals),
          reply,
          `2026-12-27T${at}.000Z`,
        ),
      ).toBeUndefined();
    });

    it.each(["Fable", "Claude Fable"])(
      "keeps a repeated refusal over a check asked just before it that says %s",
      (label) => {
        const check = normalizeClaudeAccountUsage(
          { limits: [weekRow(label, 98)] },
          "2026-12-27T20:50:05.000Z",
        );
        const published = preferNewerClaudeUsageReadings(refusedOn("20:47:07", "20:50:07"), check);
        expect(usedPercents(published)).toEqual(["Fable 100%"]);
      },
    );

    it.each([
      { model: "Fable", info: refusedFable },
      { model: "Opus", info: { status: "rejected", rateLimitType: "seven_day_opus", resetsAt } },
      // Automatic switching must not move a chat here to spend extra usage.
      { model: "Fable", by: "extra usage", info: { ...refusedFable, overageInUse: true } },
      // An account whose first check hasn't answered, with and without its local token counts.
      { model: "Fable", by: "no reading", usage: undefined, info: refusedFable },
      {
        model: "Fable",
        by: "token counts",
        usage: { source: "claude-oauth-usage" as const, checkedAt: readAt, limits: [] },
        info: refusedFable,
      },
    ])("records $model as spent when the reading doesn't list it: $by", (refusal) => {
      const { model, info } = refusal;
      const usage = "usage" in refusal ? refusal.usage : usageWith();
      const refused = applyClaudeRateLimitInfoToAccountUsage(usage, info, refusedAt);
      expect(usedPercents(refused)).toEqual([`${model} 100%`]);

      const afterCheck = (at: string) =>
        usedPercents(
          preferNewerClaudeUsageReadings(
            refused,
            normalizeClaudeAccountUsage({ seven_day: { utilization: 56 }, limits: [] }, at),
          ),
        );
      expect(afterCheck("2026-12-27T20:47:05.000Z")).toEqual([`${model} 100%`]);
      expect(afterCheck("2026-12-27T20:55:00.000Z")).toBeUndefined();
    });

    it("doesn't list a refused model whose reset is unknown", () => {
      const info = { status: "rejected", rateLimitType: "seven_day_opus" };
      expect(applyClaudeRateLimitInfoToAccountUsage(usageWith(), info, refusedAt)).toBeUndefined();
    });

    it("knows extra usage pays for a refused model until a request is refused", () => {
      const allowedAt = (usage: ReturnType<typeof usageWith> | undefined) =>
        usage?.limits[0]?.extraUsageAllowedAt;
      const paid = applyClaudeRateLimitInfoToAccountUsage(
        usageWith(weekRow("Fable", 83)),
        { ...refusedFable, overageStatus: "allowed", overageInUse: true },
        refusedAt,
      );
      expect(allowedAt(paid)).toBe(refusedAt);

      // The endpoint has the last word on a balance it read later.
      const check = (at: string) =>
        normalizeClaudeAccountUsage({ limits: [weekRow("Fable", 100)] }, at);
      expect(
        allowedAt(preferNewerClaudeUsageReadings(paid, check("2026-12-27T20:47:05.000Z"))),
      ).toBe(refusedAt);
      expect(
        allowedAt(preferNewerClaudeUsageReadings(paid, check("2026-12-27T20:55:00.000Z"))),
      ).toBeUndefined();

      const refused = applyClaudeRateLimitInfoToAccountUsage(
        paid,
        { ...refusedFable, overageStatus: "rejected" },
        "2026-12-27T20:48:00.000Z",
      );
      expect(refused).toBeDefined();
      expect(allowedAt(refused)).toBeUndefined();
    });

    it("closes extra usage with a balance once a request is refused, until it pays again", () => {
      const paid = { ...refusedFable, overageInUse: true };
      const usage = normalizeClaudeAccountUsage(
        {
          limits: [weekRow("Fable", 100)],
          extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 500 },
        },
        readAt,
      );
      const at = (minute: number) => `2026-12-27T20:${minute}:00.000Z`;
      const refused = applyClaudeRateLimitInfoToAccountUsage(
        applyClaudeRateLimitInfoToAccountUsage(usage, paid, at(47)),
        refusedFable,
        at(48),
      );
      expect(isExtraUsageOpen(refused)).toBe(false);
      const paying = applyClaudeRateLimitInfoToAccountUsage(refused, paid, at(49));
      expect(isExtraUsageOpen(paying)).toBe(true);
      expect(paying?.limits[0]?.extraUsage?.reached).toBeUndefined();
      // Claude can repeat the refusal of the week before beside the new week's figure.
      const repeated = applyClaudeRateLimitInfoToAccountUsage(usage, heldRefusal, at(50));
      expect(isExtraUsageOpen(repeated)).toBe(true);
    });

    it("doesn't date the new week again when a refusal of the week before is repeated", () => {
      const current = applyClaudeRateLimitInfoToAccountUsage(
        usageWith(weekRow("Fable", 2)),
        heldRefusal,
        refusedAt,
      );
      expect(
        applyClaudeRateLimitInfoToAccountUsage(current, heldRefusal, "2026-12-27T20:50:07.000Z"),
      ).toBeUndefined();
    });

    it.each(["allowed", "rejected"])(
      "doesn't date the spent limit again when an event for the plan's week is %s",
      (status) => {
        const event = {
          status,
          rateLimitType: "seven_day",
          usageScopes: { others: { "264d05e766ec": scope(1, true) } },
        };
        const spent = refusedOn("20:47:07");
        const next = applyClaudeRateLimitInfoToAccountUsage(
          spent,
          event,
          "2026-12-27T20:50:07.000Z",
        );
        expect((next ?? spent).limits[0]?.scoped?.[0]?.checkedAt).toBe(refusedAt);
      },
    );

    it.each([
      { checked: 99, expected: ["Fable 100%"] },
      { checked: 83, expected: ["Fable 83%"] },
    ])("reads $expected when the check after a refusal says $checked%", ({ checked, expected }) => {
      const spent = applyClaudeRateLimitInfoToAccountUsage(
        usageWith(weekRow("Fable", 99)),
        refusedFable,
        refusedAt,
      );
      const check = normalizeClaudeAccountUsage(
        { limits: [weekRow("Fable", checked)] },
        "2026-12-27T20:55:00.000Z",
      );
      expect(usedPercents(preferNewerClaudeUsageReadings(spent, check))).toEqual(expected);
    });

    it("lowers a spent limit once its next period starts", () => {
      const next = applyClaudeRateLimitInfoToAccountUsage(
        usageWith(weekRow("Fable", 100)),
        { usageScopes: { claimed: scope(0.01, false, resetsAt + 604_800), others: {} } },
        "2027-01-03T19:05:00.000Z",
      );
      expect(usedPercents(next)).toEqual(["Fable 1%"]);
    });
  });

  it.each([
    { name: "a refusal with no figure", rateLimitType: "five_hour", field: "primary" as const },
    { name: "a refused week", rateLimitType: "seven_day", field: "secondary" as const },
  ])("marks a plan window spent from $name", ({ rateLimitType, field }) => {
    const next = applyClaudeRateLimitInfoToAccountUsage(
      baseUsage,
      { status: "rejected", rateLimitType, resetsAt: 1_783_222_222 },
      checkedAt,
    );
    expect(next?.limits[0]?.[field]).toMatchObject({ usedPercent: 100, remainingPercent: 0 });
  });

  it("keeps the known reset of a window refused without one", () => {
    const next = applyClaudeRateLimitInfoToAccountUsage(
      baseUsage,
      { status: "rejected", rateLimitType: "seven_day" },
      checkedAt,
    );
    expect(next?.limits[0]?.secondary).toMatchObject({
      usedPercent: 100,
      resetsAt: baseUsage.limits[0]!.secondary!.resetsAt,
    });
  });

  describe.each([
    { rateLimitType: "five_hour", field: "primary" as const },
    { rateLimitType: "seven_day", field: "secondary" as const },
  ])("a plan limit refused twice within five minutes ($rateLimitType)", (plan) => {
    const { rateLimitType, field } = plan;
    const at = (seconds: number) => new Date(Date.parse(checkedAt) + seconds * 1000).toISOString();
    const resetsAt = Date.parse(at(7_200)) / 1000;
    const refuse = { status: "rejected", rateLimitType, resetsAt };
    const refusedTwice = [0, 180].reduce(
      (usage, seconds) =>
        applyClaudeRateLimitInfoToAccountUsage(usage, refuse, at(seconds)) ?? usage,
      baseUsage,
    );

    it("stays spent when a late reply says less", () => {
      const reply = { status: "allowed_warning", rateLimitType, utilization: 0.98, resetsAt };
      expect(applyClaudeRateLimitInfoToAccountUsage(refusedTwice, reply, at(182))).toBeUndefined();
    });

    it("stays spent when a check asked just before the second one says less", () => {
      const reading = { utilization: 98, resets_at: at(7_200) };
      const check = normalizeClaudeAccountUsage(
        { five_hour: reading, seven_day: reading },
        at(178),
      );
      expect(
        preferNewerClaudeUsageReadings(refusedTwice, check)?.limits[0]?.[field]?.usedPercent,
      ).toBe(100);
    });
  });

  it("keeps extra usage refused over a check asked just before the last refusal", () => {
    const extra_usage = { is_enabled: true, monthly_limit: 5000, used_credits: 500 };
    const current = normalizeClaudeAccountUsage({ extra_usage }, checkedAt);
    const at = (seconds: number) => new Date(Date.parse(checkedAt) + seconds * 1000).toISOString();
    const refuse = { status: "rejected", rateLimitType: "seven_day", overageStatus: "rejected" };
    const refusedTwice = [0, 180].reduce(
      (usage, seconds) =>
        applyClaudeRateLimitInfoToAccountUsage(usage, refuse, at(seconds)) ?? usage,
      current,
    );
    const check = normalizeClaudeAccountUsage({ extra_usage }, at(178));
    expect(
      preferNewerClaudeUsageReadings(refusedTwice, check)?.limits[0]?.extraUsage?.reached,
    ).toBe(true);
  });

  it("doesn't date extra usage again for a refusal that only names its reset", () => {
    const at = (seconds: number) => new Date(Date.parse(checkedAt) + seconds * 1000).toISOString();
    const refuse = {
      status: "rejected",
      rateLimitType: "seven_day",
      overageResetsAt: Date.parse(at(7_200)) / 1000,
    };
    const extra_usage = { is_enabled: true, monthly_limit: 5000, used_credits: 500 };
    const extraUsage = [0, 180].reduce(
      (usage, seconds) =>
        applyClaudeRateLimitInfoToAccountUsage(usage, refuse, at(seconds)) ?? usage,
      normalizeClaudeAccountUsage({ extra_usage }, checkedAt),
    )?.limits[0]?.extraUsage;
    expect(extraUsage?.checkedAt).toBe(checkedAt);
  });

  it("keeps a refusal beside a figure from the same period, one just reset too", () => {
    const resetsAt = Date.parse(checkedAt) / 1000 - 1;
    const refuse = {
      status: "rejected",
      rateLimitType: "seven_day",
      resetsAt,
      unifiedWindows: { seven_day: { utilization: 0.99, resetsAt } },
    };
    const next = applyClaudeRateLimitInfoToAccountUsage(baseUsage, refuse, checkedAt);
    expect(next?.limits[0]?.secondary?.usedPercent).toBe(100);
  });

  it.each([{ overageStatus: "allowed" }, { isUsingOverage: true }, { overageInUse: true }])(
    "doesn't publish again for a reply that extra usage paid for (%o)",
    (covered) => {
      const resetsAt = Date.parse(checkedAt) / 1000 + 7_200;
      const paid = { status: "rejected", rateLimitType: "seven_day", resetsAt, ...covered };
      const spent = applyClaudeRateLimitInfoToAccountUsage(baseUsage, paid, checkedAt);
      const later = new Date(Date.parse(checkedAt) + 180_000).toISOString();
      expect(applyClaudeRateLimitInfoToAccountUsage(spent, paid, later)).toBeUndefined();
    },
  );

  it("skips per-model events without a matching scoped window", () => {
    expect(
      applyClaudeRateLimitInfoToAccountUsage(
        baseUsage,
        { rateLimitType: "seven_day_sonnet", utilization: 0.62 },
        checkedAt,
      ),
    ).toBeUndefined();
    expect(
      applyClaudeRateLimitInfoToAccountUsage(
        undefined,
        { rateLimitType: "seven_day_opus", utilization: 0.62 },
        checkedAt,
      ),
    ).toBeUndefined();
  });

  it("skips unknown window types and events without utilization", () => {
    expect(
      applyClaudeRateLimitInfoToAccountUsage(
        baseUsage,
        { rateLimitType: "overage", utilization: 0.1 },
        checkedAt,
      ),
    ).toBeUndefined();
    expect(
      applyClaudeRateLimitInfoToAccountUsage(baseUsage, { rateLimitType: "five_hour" }, checkedAt),
    ).toBeUndefined();
    expect(applyClaudeRateLimitInfoToAccountUsage(baseUsage, {}, checkedAt)).toBeUndefined();
  });

  it("skips events that repeat a recent reading, and confirms an old one", () => {
    const sameReading = {
      rateLimitType: "five_hour",
      utilization: 0.31,
      resetsAt: Date.parse("2026-07-09T02:32:00.000Z"),
    };
    // Read at 23:00: a minute later there is nothing new to publish.
    expect(
      applyClaudeRateLimitInfoToAccountUsage(baseUsage, sameReading, "2026-07-08T23:01:00.000Z"),
    ).toBeUndefined();
    // An hour later the same numbers still say the reading is current.
    expect(
      applyClaudeRateLimitInfoToAccountUsage(baseUsage, sameReading, checkedAt)?.limits[0]?.primary
        ?.checkedAt,
    ).toBe(checkedAt);
  });
});

describe("claudeUsageCheckFromGetUsage", () => {
  const checkedAt = "2026-11-06T04:15:00.000Z";
  const weeklyResetsAt = "2026-11-13T03:00:00.708073+00:00";
  // Claude Code passes the usage endpoint's body on as `rate_limits`; the SDK
  // types only part of it.
  const answer = (rateLimits: Record<string, unknown> | null, available = true) =>
    ({
      rate_limits_available: available,
      rate_limits: rateLimits,
    }) as unknown as ClaudeGetUsageAnswer;

  it("reads the server's own rows that Claude Code passes on", () => {
    expect(
      claudeUsageCheckFromGetUsage(
        answer({
          five_hour: null,
          seven_day: { utilization: 4, resets_at: weeklyResetsAt },
          seven_day_opus: { utilization: 100, resets_at: weeklyResetsAt },
          limits: [
            {
              kind: "weekly_all",
              group: "weekly",
              percent: 4,
              severity: "normal",
              resets_at: weeklyResetsAt,
              scope: null,
            },
            {
              kind: "weekly_scoped",
              group: "weekly",
              percent: 81,
              severity: "warning",
              resets_at: weeklyResetsAt,
              scope: { model: { id: null, display_name: "Fable" }, surface: null },
            },
          ],
          // Claude Code's own summary of the same rows loses the severity.
          model_scoped: [{ display_name: "Fable", utilization: 81, resets_at: weeklyResetsAt }],
        }),
        checkedAt,
      ),
    ).toEqual({
      _tag: "Fresh",
      usage: {
        source: "claude-oauth-usage",
        checkedAt,
        primaryLimitId: "claude",
        limits: [
          {
            limitId: "claude",
            secondary: {
              usedPercent: 4,
              remainingPercent: 96,
              resetsAt: Date.parse(weeklyResetsAt),
              windowDurationMins: 10_080,
              checkedAt,
            },
            scoped: [
              {
                scopeLabel: "Fable",
                usedPercent: 81,
                remainingPercent: 19,
                resetsAt: Date.parse(weeklyResetsAt),
                windowDurationMins: 10_080,
                severity: "warning",
                checkedAt,
              },
            ],
          },
        ],
      },
    });
  });

  it("falls back to Claude Code's per-model summary when the rows are left out", () => {
    const check = claudeUsageCheckFromGetUsage(
      answer({
        seven_day: { utilization: 4, resets_at: weeklyResetsAt },
        seven_day_opus: { utilization: 100, resets_at: weeklyResetsAt },
        model_scoped: [{ display_name: "Fable", utilization: 12, resets_at: weeklyResetsAt }],
      }),
      checkedAt,
    );
    expect(check._tag === "Fresh" ? check.usage.limits[0]?.scoped : undefined).toEqual([
      {
        scopeLabel: "Fable",
        usedPercent: 12,
        remainingPercent: 88,
        resetsAt: Date.parse(weeklyResetsAt),
        windowDurationMins: 10_080,
        checkedAt,
      },
    ]);
  });

  it("uses the SDK's named weeks when both lists are absent, without filling in a missing reset", () => {
    const check = claudeUsageCheckFromGetUsage(
      {
        rate_limits_available: true,
        rate_limits: {
          seven_day: { utilization: 4, resets_at: weeklyResetsAt },
          seven_day_opus: {
            utilization: 100,
            utilization_precise: 99.9,
            resets_at: weeklyResetsAt,
          },
          seven_day_sonnet: { utilization: 24, resets_at: null },
        },
      },
      checkedAt,
    );
    expect(check).toMatchObject({ _tag: "Fresh", scopedUnknown: true });
    if (check._tag !== "Fresh") throw new Error("expected a fresh reading");
    expect(check.usage.limits[0]?.scoped).toEqual([
      {
        scopeLabel: "Opus",
        usedPercent: 100,
        remainingPercent: 0,
        resetsAt: Date.parse(weeklyResetsAt),
        windowDurationMins: 10_080,
        checkedAt,
      },
      {
        scopeLabel: "Sonnet",
        usedPercent: 24,
        remainingPercent: 76,
        windowDurationMins: 10_080,
        checkedAt,
      },
    ]);
  });

  it("replaces only a reported model week and keeps other readings at their original age", () => {
    const check = claudeUsageCheckFromGetUsage(
      {
        rate_limits_available: true,
        rate_limits: {
          seven_day_opus: { utilization: 100, resets_at: weeklyResetsAt },
          seven_day_sonnet: { utilization: null, resets_at: weeklyResetsAt },
        },
      },
      checkedAt,
    );
    if (check._tag !== "Fresh") throw new Error("expected a fresh reading");
    const old = {
      scopeLabel: "OPUS",
      usedPercent: 12,
      remainingPercent: 88,
      windowDurationMins: 10_080,
      checkedAt: "2026-11-06T04:10:00.000Z",
    };
    const sonnet = { ...old, scopeLabel: "Sonnet" };
    const fable = { ...old, scopeLabel: "Fable" };
    const session = { ...old, scopeLabel: "Opus", windowDurationMins: 300 };
    const merged = keepEarlierScopedWindows(check.usage, [old, sonnet, fable, session]);
    expect(merged.limits[0]?.scoped).toEqual([
      expect.objectContaining({ scopeLabel: "Opus", usedPercent: 100, checkedAt }),
      sonnet,
      fable,
      session,
    ]);

    // A later weekly event must not replace the carried Opus session.
    const updated = applyClaudeRateLimitInfoToAccountUsage(
      merged,
      { rateLimitType: "seven_day_opus", utilization: 0.8 },
      "2026-11-06T04:20:02.000Z",
    );
    expect(preferNewerClaudeUsageReadings(updated, merged)?.limits[0]?.scoped).toEqual([
      expect.objectContaining({ scopeLabel: "Opus", usedPercent: 80 }),
      sonnet,
      fable,
      session,
    ]);
  });

  it.each(["limits", "model_scoped"])("honors an explicit empty %s over named weeks", (list) => {
    const check = claudeUsageCheckFromGetUsage(
      answer({
        seven_day: { utilization: 4, resets_at: weeklyResetsAt },
        seven_day_opus: { utilization: 100, resets_at: weeklyResetsAt },
        [list]: [],
      }),
      checkedAt,
    );
    expect(check._tag).toBe("Fresh");
    expect(check).not.toHaveProperty("scopedUnknown");
    expect(check).not.toHaveProperty("usage.limits.0.scoped");
  });

  it("keeps the last per-model windows when a reading does not say which exist", () => {
    const silent = claudeUsageCheckFromGetUsage(
      answer({ seven_day: { utilization: 4, resets_at: weeklyResetsAt } }),
      checkedAt,
    );
    expect(silent).toMatchObject({ _tag: "Fresh", scopedUnknown: true });
    const earlier = [
      {
        scopeLabel: "Fable",
        usedPercent: 12,
        remainingPercent: 88,
        windowDurationMins: 10_080,
        checkedAt: "2026-11-06T04:10:00.000Z",
      },
    ];
    if (silent._tag !== "Fresh") throw new Error("expected a fresh reading");
    expect(keepEarlierScopedWindows(silent.usage, earlier).limits[0]?.scoped).toEqual(earlier);

    // An empty list says there are none: nothing is kept.
    const none = claudeUsageCheckFromGetUsage(
      answer({ seven_day: { utilization: 4, resets_at: weeklyResetsAt }, limits: [] }),
      checkedAt,
    );
    expect(none).toMatchObject({ _tag: "Fresh" });
    expect(none).not.toHaveProperty("scopedUnknown");
  });

  it("keeps the last reading when Claude Code has no numbers", () => {
    const unreachable = { _tag: "Unavailable", reason: "unreachable" };
    // No answer in time, or a CLI that does not know the request.
    expect(claudeUsageCheckFromGetUsage(undefined, checkedAt)).toEqual(unreachable);
    // No plan limits for this sign-in.
    expect(claudeUsageCheckFromGetUsage(answer(null, false), checkedAt)).toEqual(unreachable);
    // A body without any window.
    expect(
      claudeUsageCheckFromGetUsage(answer({ five_hour: null, seven_day: null }), checkedAt),
    ).toEqual(unreachable);
  });
});

describe("carryClaudeAccountUsageForward", () => {
  it("starts a window over once its reset time has passed and keeps the rest as read", () => {
    const readAt = "2026-07-09T00:00:00.000Z";
    const usage = normalizeClaudeAccountUsage(
      {
        five_hour: { utilization: 80, resets_at: "2026-07-09T02:00:00.000Z" },
        seven_day: { utilization: 40, resets_at: "2026-07-12T00:00:00.000Z" },
        limits: [
          {
            group: "weekly",
            percent: 90,
            severity: "warning",
            resets_at: "2026-07-09T01:00:00.000Z",
            scope: { model: { display_name: "Fable" }, surface: null },
          },
        ],
      },
      readAt,
    )!;

    const carried = carryClaudeAccountUsageForward(usage, Date.parse("2026-07-09T03:00:00.000Z"));

    expect(carried?.limits[0]).toEqual({
      limitId: "claude",
      // The 5h window ended an hour ago: nothing used yet, next reset unknown.
      primary: {
        usedPercent: 0,
        remainingPercent: 100,
        windowDurationMins: 300,
        checkedAt: readAt,
      },
      secondary: usage.limits[0]?.secondary,
      scoped: [
        {
          scopeLabel: "Fable",
          usedPercent: 0,
          remainingPercent: 100,
          windowDurationMins: 10_080,
          checkedAt: readAt,
        },
      ],
    });
    // An event's reset time is in seconds; it rolls over the same way.
    const fromEvent = applyClaudeRateLimitInfoToAccountUsage(
      undefined,
      { rateLimitType: "five_hour", utilization: 0.5, resetsAt: Date.parse(readAt) / 1000 + 60 },
      readAt,
    );
    expect(
      carryClaudeAccountUsageForward(fromEvent, Date.parse(readAt) + 120_000)?.limits[0]?.primary
        ?.usedPercent,
    ).toBe(0);
    expect(carryClaudeAccountUsageForward(undefined, 0)).toBeUndefined();
  });

  it("dates a reading saved before windows recorded their own time", () => {
    const savedAt = "2026-07-09T00:00:00.000Z";
    const carried = carryClaudeAccountUsageForward(
      {
        source: "claude-oauth-usage",
        checkedAt: savedAt,
        limits: [{ limitId: "claude", primary: { usedPercent: 12, remainingPercent: 88 } }],
      },
      Date.parse("2026-07-09T05:00:00.000Z"),
    );

    // Without this it would be shown as a current reading for as long as checks fail.
    expect(carried?.limits[0]?.primary?.checkedAt).toBe(savedAt);
  });
});

describe("preferNewerClaudeUsageReadings", () => {
  it("does not restore an older token balance after a check lost proof of ownership", () => {
    const probe = (at: string, utilization: number) => ({
      ...normalizeClaudeAccountUsage(
        { seven_day: { utilization, resets_at: "2026-07-10T00:00:00Z" }, model_scoped: [] },
        at,
      )!,
      matchesChatAccount: true as const,
    });
    const cached = probe("2026-07-09T00:00:00.000Z", 25);
    const exhausted = applyClaudeRateLimitInfoToAccountUsage(
      cached,
      {
        rateLimitType: "seven_day",
        utilization: 1,
        resetsAt: Date.parse("2026-07-10T00:00:00Z") / 1000,
      },
      "2026-07-09T00:00:20.000Z",
    )!;
    // A probe already in flight may publish its old time with a newer window.
    for (const previous of [exhausted, preferNewerClaudeUsageReadings(exhausted, cached)]) {
      const display = carryClaudeAccountUsageForward(previous, Date.parse("2026-07-09T00:00:50Z"));
      const retry = preferNewerClaudeUsageReadings(display, cached);
      expect(retry?.limits[0]?.secondary?.usedPercent).toBe(100);
      expect(retry?.matchesChatAccount).toBeUndefined();
      expect(preferNewerClaudeUsageReadings(retry, cached)).toEqual(retry);
      // The local token calendar is read separately, even if the probe is cached.
      const tokenUsage = { checkedAt: "2026-07-09T00:01:00Z", dailyBuckets: [], summary: {} };
      const updated = preferNewerClaudeUsageReadings(retry, { ...cached, tokenUsage });
      expect(updated).toEqual({ ...retry, tokenUsage });
      expect(
        preferNewerClaudeUsageReadings(updated, {
          ...cached,
          tokenUsage: { ...tokenUsage, checkedAt: cached.checkedAt },
        }),
      ).toEqual(updated);
      const confirmed = probe("2026-07-09T00:04:00.000Z", 100);
      expect(preferNewerClaudeUsageReadings(retry, confirmed)).toEqual(confirmed);
    }
  });

  it("keeps a reading a chat reply published while the check was running", () => {
    const checkRead = normalizeClaudeAccountUsage(
      {
        five_hour: { utilization: 10 },
        seven_day: { utilization: 40 },
      },
      "2026-07-09T00:00:00.000Z",
    )!;
    // The reply landed two seconds after the check read the endpoint.
    const afterReply = applyClaudeRateLimitInfoToAccountUsage(
      checkRead,
      { rateLimitType: "five_hour", utilization: 0.2 },
      "2026-07-09T00:00:02.000Z",
    )!;

    const published = preferNewerClaudeUsageReadings(afterReply, checkRead);

    expect(published?.limits[0]?.primary?.usedPercent).toBe(20);
    expect(published?.limits[0]?.secondary).toEqual(checkRead.limits[0]?.secondary);
    // Nothing newer than the check: its reading stands untouched.
    expect(preferNewerClaudeUsageReadings(checkRead, checkRead)).toBe(checkRead);
    expect(preferNewerClaudeUsageReadings(undefined, checkRead)).toBe(checkRead);
  });
});

describe("isClaudeSignInRenewalDue", () => {
  const nowMs = Date.parse("2026-07-09T00:00:00.000Z");
  const present = (expiresInMs: number | undefined, renewable = true) =>
    ({
      _tag: "Present",
      credential: {
        accessToken: "token",
        renewable,
        ...(expiresInMs === undefined ? {} : { expiresAt: nowMs + expiresInMs }),
      },
    }) as const;
  const due = (
    stored: Parameters<typeof isClaudeSignInRenewalDue>[0]["stored"],
    environment: NodeJS.ProcessEnv = {},
  ) => isClaudeSignInRenewalDue({ stored, environment, nowMs });

  it("is due once a starting CLI would renew the stored sign-in", () => {
    expect(due(present(-60_000))).toBe(true);
    expect(due(present(4 * 60_000))).toBe(true);
    expect(due(present(2 * 60 * 60_000))).toBe(false);
    // Nothing the CLI could renew, or would: no expiry, no refresh token, no sign-in.
    expect(due(present(undefined))).toBe(false);
    expect(due(present(-60_000, false))).toBe(false);
    expect(due({ _tag: "Absent" })).toBe(false);
    // A read that timed out proves nothing; one the keychain refused does.
    expect(due({ _tag: "Unreadable", transient: true })).toBe(true);
    expect(due({ _tag: "Unreadable", transient: false })).toBe(false);
  });

  it("only a chat-only token keeps the CLI off the stored sign-in", () => {
    expect(due(present(-60_000), { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x" })).toBe(false);
    expect(due(present(-60_000), { ANTHROPIC_API_KEY: "sk-ant-api03-x" })).toBe(true);
  });
});

describe("Claude keychain item per account", () => {
  it("names the item the way Claude Code does for each config folder", () => {
    expect(claudeKeychainServiceName({})).toBe("Claude Code-credentials");
    expect(claudeKeychainServiceName({ CLAUDE_CONFIG_DIR: "/tmp/work" })).toBe(
      "Claude Code-credentials-f9be197a",
    );
    // Verbatim apart from NFC: a trailing slash is a different item.
    expect(claudeKeychainServiceName({ CLAUDE_CONFIG_DIR: "/tmp/work/" })).toBe(
      "Claude Code-credentials-1370e28d",
    );
    // The secure-storage override wins; set but empty, it is the default item.
    expect(
      claudeKeychainServiceName({
        CLAUDE_CONFIG_DIR: "/tmp/work",
        CLAUDE_SECURESTORAGE_CONFIG_DIR: "",
      }),
    ).toBe("Claude Code-credentials");
  });

  it("reads an account's own item and never falls back to the terminal's", async () => {
    const services: string[] = [];
    const credential = await Effect.runPromise(
      readClaudeStoredSignIn(
        { homePath: "", accountFolder: "/tmp/work" },
        {
          platform: "darwin",
          environment: { USER: "me", CLAUDE_SECURESTORAGE_CONFIG_DIR: "" },
        },
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            mockSpawnerLayer((args) => {
              services.push(args[args.indexOf("-s") + 1] ?? "");
              return { code: 44 };
            }),
          ),
        ),
      ),
    );

    expect(credential).toEqual({ _tag: "Absent" });
    // Only the account folder's item. The folder is resolved on this machine,
    // so on Windows it gains a drive letter and the item's name changes with it.
    expect(new Set(services)).toEqual(
      new Set([claudeKeychainServiceName({ CLAUDE_CONFIG_DIR: NodePath.resolve("/tmp/work") })]),
    );
  });
});

describe("Claude extra_usage, surface object scope, and overage events", () => {
  const checkedAt = "2026-07-09T00:00:00.000Z";

  it("normalizes extra_usage minor currency units, unlimited caps, and disabled states", () => {
    expect(
      normalizeClaudeExtraUsage(
        {
          is_enabled: false,
          monthly_limit: 5000,
          used_credits: 1250,
          utilization: 25,
          currency: "usd",
        },
        checkedAt,
      ),
    ).toBeUndefined();

    expect(
      normalizeClaudeExtraUsage(
        {
          is_enabled: true,
          monthly_limit: 5000,
          used_credits: 1250,
          utilization: 25,
          currency: "usd",
        },
        checkedAt,
      ),
    ).toEqual({
      limit: "$50.00",
      used: "$12.50",
      remainingPercent: 75,
      checkedAt,
    });

    expect(
      normalizeClaudeExtraUsage(
        {
          is_enabled: true,
          monthly_limit: null,
          used_credits: 1850,
          utilization: null,
          currency: "USD",
        },
        checkedAt,
      ),
    ).toEqual({
      limit: "unlimited",
      used: "$18.50",
      remainingPercent: 100,
      unlimited: true,
      checkedAt,
    });

    // Zero-decimal currency (JPY) divides by 1 instead of 100.
    expect(
      normalizeClaudeExtraUsage(
        {
          is_enabled: true,
          monthly_limit: 10000,
          used_credits: 2500,
          utilization: null,
          currency: "JPY",
        },
        checkedAt,
      ),
    ).toEqual({
      limit: "¥10,000",
      used: "¥2,500",
      remainingPercent: 75,
      checkedAt,
    });
  });

  it("accepts object-shaped scope.surface in limits[] and carries extra_usage through get_usage", () => {
    expect(
      normalizeClaudeScopedUsageWindow({
        group: "weekly",
        percent: 45,
        scope: { surface: { display_name: "Claude Code" } },
      }),
    ).toEqual({
      scopeLabel: "Claude Code",
      usedPercent: 45,
      remainingPercent: 55,
      windowDurationMins: 10_080,
    });

    const check = claudeUsageCheckFromGetUsage(
      {
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 100, resets_at: "2026-07-09T05:00:00.000Z" },
          model_scoped: [{ display_name: "Sonnet", utilization: null, resets_at: null }],
          extra_usage: {
            is_enabled: true,
            monthly_limit: 10000,
            used_credits: 2400,
            utilization: 24,
            currency: "USD",
          },
        },
      } as ClaudeGetUsageAnswer,
      checkedAt,
    );
    expect(check._tag).toBe("Fresh");
    if (check._tag !== "Fresh") return;
    expect(check.usage.pendingPlanRead).toBeUndefined();
    expect(check.usage.limits[0]?.extraUsage).toEqual({
      limit: "$100.00",
      used: "$24.00",
      remainingPercent: 76,
      checkedAt,
    });
  });

  it("toggles extraUsage reached on live overage events without clobbering remainingPercent, and ignores group_pool", () => {
    const initial = normalizeClaudeAccountUsage(
      {
        five_hour: { utilization: 100, resets_at: "2026-07-09T05:00:00.000Z" },
        extra_usage: {
          is_enabled: true,
          monthly_limit: 5000,
          used_credits: 1200,
          utilization: 24,
          currency: "USD",
        },
      },
      checkedAt,
    )!;

    // A pooled team denial leaves the member's own extra usage untouched.
    expect(
      applyClaudeRateLimitInfoToAccountUsage(
        initial,
        {
          overageStatus: "rejected",
          overageResetsAt: 1_783_600_000,
          limitScope: "group_pool",
        },
        "2026-07-09T00:01:00.000Z",
      ),
    ).toBeUndefined();

    // A member overage rejection marks reached: true while preserving remainingPercent: 76.
    const rejected = applyClaudeRateLimitInfoToAccountUsage(
      initial,
      {
        overageStatus: "rejected",
        overageResetsAt: 1_783_600_000,
      },
      "2026-07-09T00:02:00.000Z",
    )!;
    expect(rejected.limits[0]?.extraUsage).toEqual({
      limit: "$50.00",
      used: "$12.00",
      remainingPercent: 76,
      resetsAt: 1_783_600_000,
      reached: true,
      checkedAt: "2026-07-09T00:02:00.000Z",
    });

    // Recovery (even with no overageResetsAt) clears reached and restores the preserved 76%.
    const recovered = applyClaudeRateLimitInfoToAccountUsage(
      rejected,
      { overageStatus: "allowed" },
      "2026-07-09T00:03:00.000Z",
    )!;
    expect(recovered.limits[0]?.extraUsage).toEqual({
      limit: "$50.00",
      used: "$12.00",
      remainingPercent: 76,
      resetsAt: 1_783_600_000,
      checkedAt: "2026-07-09T00:03:00.000Z",
    });

    // Carrying forward past reset clears reached and resets remainingPercent; preferNewer keeps newer extraUsage.
    const carried = carryClaudeAccountUsageForward(rejected, 1_783_600_001 * 1000)!;
    expect(carried.limits[0]?.extraUsage).toEqual({
      limit: "$50.00",
      used: "$12.00",
      remainingPercent: 100,
      checkedAt: "2026-07-09T00:02:00.000Z",
    });
    const merged = preferNewerClaudeUsageReadings(recovered, initial);
    expect(merged?.limits[0]?.extraUsage?.checkedAt).toBe("2026-07-09T00:03:00.000Z");

    // Probe with updated dollar amount started before a live rejection keeps
    // the fresh dollar balance while preserving live reached + resetsAt.
    const fresherAmounts = normalizeClaudeAccountUsage(
      {
        five_hour: { utilization: 100, resets_at: "2026-07-09T05:00:00.000Z" },
        extra_usage: {
          is_enabled: true,
          monthly_limit: 5000,
          used_credits: 1500,
          utilization: 30,
          currency: "USD",
        },
      },
      "2026-07-09T00:01:00.000Z",
    )!;
    const probeAfterLiveReject = preferNewerClaudeUsageReadings(rejected, fresherAmounts);
    expect(probeAfterLiveReject?.limits[0]?.extraUsage).toEqual({
      limit: "$50.00",
      used: "$15.00",
      remainingPercent: 70,
      resetsAt: 1_783_600_000,
      reached: true,
      checkedAt: "2026-07-09T00:02:00.000Z",
    });

    // Later get_usage with the exact same balance before reset retains live
    // reached + resetsAt instead of silently clearing the rejection.
    const laterUnchangedProbe = normalizeClaudeAccountUsage(
      {
        five_hour: { utilization: 100, resets_at: "2026-07-09T05:00:00.000Z" },
        extra_usage: {
          is_enabled: true,
          monthly_limit: 5000,
          used_credits: 1200,
          utilization: 24,
          currency: "USD",
        },
      },
      "2026-07-09T00:05:00.000Z",
    )!;
    const preservedReject = preferNewerClaudeUsageReadings(rejected, laterUnchangedProbe);
    expect(preservedReject?.limits[0]?.extraUsage).toEqual({
      limit: "$50.00",
      used: "$12.00",
      remainingPercent: 76,
      resetsAt: 1_783_600_000,
      reached: true,
      checkedAt: "2026-07-09T00:05:00.000Z",
    });
  });
});
