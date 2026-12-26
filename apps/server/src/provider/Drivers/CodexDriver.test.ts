import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CodexSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@threadlines/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { NoOpProviderEventLoggers, ProviderEventLoggers } from "../Layers/ProviderEventLoggers.ts";
import {
  CODEX_SCHEDULED_PROBE_TTL_MS,
  CodexDriver,
  isCacheableCodexScheduledProbe,
  makeCodexScheduledProbeRunner,
  readDirectoryTreeSignature,
  shouldReuseCodexScheduledProbe,
  type CachedCodexScheduledProbe,
} from "./CodexDriver.ts";

function makeCodexSnapshot(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "0.177.3",
    status: "ready",
    auth: {
      status: "authenticated",
      type: "chatgpt",
    },
    checkedAt: "2026-12-13T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    accountUsage: {
      source: "codex-rate-limits",
      checkedAt: "2026-12-13T00:00:00.000Z",
      limits: [
        {
          limitId: "codex",
          primary: { usedPercent: 10, remainingPercent: 90, resetsAt: 1_800_000_000 },
        },
      ],
    },
    ...overrides,
  };
}

describe("CodexDriver scheduled probe caching", () => {
  it("caches confirmed missing binaries and complete ready probes, but skips transient failures", () => {
    const missingSnapshot = makeCodexSnapshot({
      installed: false,
      status: "error",
      auth: { status: "unknown" },
      accountUsage: undefined,
    });
    assert.isTrue(isCacheableCodexScheduledProbe(missingSnapshot, { binaryPresent: false }));
    assert.isFalse(isCacheableCodexScheduledProbe(missingSnapshot, { binaryPresent: true }));

    // Direct ChatGPT requires non-empty accountUsage.limits so failed rate-limit RPCs
    // (including token-history-only snapshots) retry on the next tick.
    assert.isTrue(isCacheableCodexScheduledProbe(makeCodexSnapshot(), { binaryPresent: true }));
    assert.isFalse(
      isCacheableCodexScheduledProbe(makeCodexSnapshot({ accountUsage: undefined }), {
        binaryPresent: true,
      }),
    );
    assert.isFalse(
      isCacheableCodexScheduledProbe(
        makeCodexSnapshot({
          accountUsage: {
            source: "codex-rate-limits",
            checkedAt: "2026-12-13T00:00:00.000Z",
            limits: [],
          },
        }),
        { binaryPresent: true },
      ),
    );
    // Failed modelProvider/list responses stay uncached so routing recovers promptly.
    assert.isFalse(
      isCacheableCodexScheduledProbe(
        makeCodexSnapshot({
          auth: {
            status: "authenticated",
            type: "chatgpt",
            modelProviderUnknown: true,
          },
        }),
        { binaryPresent: true },
      ),
    );

    // Gateway ChatGPT and API key accounts do not depend on ChatGPT rate-limit RPCs.
    assert.isTrue(
      isCacheableCodexScheduledProbe(
        makeCodexSnapshot({
          auth: {
            status: "authenticated",
            type: "chatgpt",
            modelProvider: { id: "azure", name: "Azure" },
          },
          accountUsage: undefined,
        }),
        { binaryPresent: true },
      ),
    );
    assert.isTrue(
      isCacheableCodexScheduledProbe(
        makeCodexSnapshot({
          auth: { status: "authenticated", type: "apiKey" },
          accountUsage: undefined,
        }),
        { binaryPresent: true },
      ),
    );

    // Unauthenticated and warning states stay uncached for prompt recovery.
    assert.isFalse(
      isCacheableCodexScheduledProbe(
        makeCodexSnapshot({ status: "warning", auth: { status: "unauthenticated" } }),
        { binaryPresent: true },
      ),
    );
  });

  it("reuses ready probes within TTL, refreshes before the 15-minute deadline, and invalidates on reset or signature change", () => {
    const checkedAtMs = 1_700_000_000_000;
    const readyCached: CachedCodexScheduledProbe = {
      signature: "sig-1",
      snapshot: makeCodexSnapshot(),
      checkedAtMs,
      earliestResetMs: checkedAtMs + 7 * 60_000,
    };

    // Reused at +5 minutes (first scheduled tick).
    assert.isTrue(shouldReuseCodexScheduledProbe(readyCached, "sig-1", checkedAtMs + 5 * 60_000));
    // Invalidated when signature changes.
    assert.isFalse(shouldReuseCodexScheduledProbe(readyCached, "sig-2", checkedAtMs + 5 * 60_000));
    // Invalidated early when a usage window resets before TTL.
    assert.isFalse(shouldReuseCodexScheduledProbe(readyCached, "sig-1", checkedAtMs + 7 * 60_000));
    // Invalidated at TTL (9 minutes, so the second 5-minute tick at +10m refreshes with 5m headroom).
    const noEarlyReset: CachedCodexScheduledProbe = {
      ...readyCached,
      earliestResetMs: undefined,
    };
    assert.isFalse(
      shouldReuseCodexScheduledProbe(
        noEarlyReset,
        "sig-1",
        checkedAtMs + CODEX_SCHEDULED_PROBE_TTL_MS,
      ),
    );

    // Confirmed missing binary stays cached across ticks until signature changes.
    const missingCached: CachedCodexScheduledProbe = {
      signature: "missing-sig",
      snapshot: makeCodexSnapshot({
        installed: false,
        status: "error",
        auth: { status: "unknown" },
        accountUsage: undefined,
      }),
      checkedAtMs,
      earliestResetMs: undefined,
    };
    assert.isTrue(
      shouldReuseCodexScheduledProbe(missingCached, "missing-sig", checkedAtMs + 60 * 60_000),
    );
    assert.isFalse(
      shouldReuseCodexScheduledProbe(missingCached, "installed-sig", checkedAtMs + 60 * 60_000),
    );
  });

  it.effect("invalidates skill tree signatures when a nested SKILL.md is edited in place", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "codex-skills-sig-",
        });
        const skillDir = path.join(rootDir, "example");
        const skillFile = path.join(skillDir, "SKILL.md");
        yield* fileSystem.makeDirectory(skillDir, { recursive: true });
        yield* fileSystem.writeFileString(skillFile, "# Example\nShort description.\n");

        const before = yield* readDirectoryTreeSignature(fileSystem, path, rootDir);
        const same = yield* readDirectoryTreeSignature(fileSystem, path, rootDir);
        assert.equal(before, same);

        yield* fileSystem.writeFileString(
          skillFile,
          "# Example\nUpdated longer description for in-place edit.\n",
        );
        const after = yield* readDirectoryTreeSignature(fileSystem, path, rootDir);
        assert.notEqual(before, after);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reuses cached scheduled probes and invalidates when the signature changes mid-probe",
    () =>
      Effect.gen(function* () {
        let signature = "sig-1";
        let mutateSignatureDuringProbe = false;
        let probeRuns = 0;
        const runner = makeCodexScheduledProbeRunner({
          isEnabled: () => true,
          readProbeSignature: Effect.sync(() => ({ signature, binaryPresent: true })),
          runProbe: Effect.sync(() => {
            probeRuns += 1;
            if (mutateSignatureDuringProbe) {
              signature = "sig-mutated";
            }
            return makeCodexSnapshot();
          }),
        });

        // 1. Initial scheduled probe misses empty cache and stores.
        yield* runner.scheduledCheckProvider;
        // 2. Second scheduled probe hits the cache without running checkProvider.
        yield* runner.scheduledCheckProvider;
        // 3. Signature changes before probe, and changes again mid-probe.
        signature = "sig-2";
        mutateSignatureDuringProbe = true;
        yield* runner.scheduledCheckProvider;
        // 4. Because mid-probe mutation cleared the cache, the next call misses empty.
        mutateSignatureDuringProbe = false;
        yield* runner.scheduledCheckProvider;

        assert.equal(probeRuns, 3);
      }),
  );
});

/**
 * A stand-in `codex app-server`. Like the real one, each process keeps the
 * sign-in it found when it started. Without a user id, it names the workspace
 * only in its list of logins. It logs the name of every request.
 */
const STAND_IN_CODEX = `
const fs = require("node:fs");
const path = require("node:path");
const signIn = JSON.parse(fs.readFileSync(path.join(__dirname, "sign-in.json"), "utf8"));
const answers = {
  initialize: { userAgent: "codex/0.180.0", codexHome: __dirname, platformFamily: "unix", platformOs: "macos" },
  "account/read": {
    account: { type: "chatgpt", email: signIn.userId && "dev@example.com", planType: "pro" },
    requiresOpenaiAuth: false,
    userId: signIn.userId,
    workspaceRouting: signIn.userId && {
      chatgptAccountId: signIn.workspaceId,
      backendOrigin: "https://chatgpt.com",
      accountRoutingOverride: "NO_CONSTRAINT",
    },
  },
  "accountSession/list": {
    activeSessionId: "login",
    sessions: [
      {
        sessionId: "login",
        isActive: true,
        lastUsedAt: 1,
        selectedWorkspaceAccountId: signIn.workspaceId,
        workspaces: [{ accountId: signIn.workspaceId }],
      },
    ],
  },
  "account/rateLimits/read": {
    rateLimits: { limitId: "codex", primary: { usedPercent: 90 } },
    rateLimitResetCredits: { availableCount: 1 },
  },
  "account/rateLimitResetCredit/consume": { outcome: "reset" },
  "model/list": { data: [] },
  "skills/list": { data: [] },
};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined || !method) return;
  fs.appendFileSync(path.join(__dirname, "requests.log"), method + "\\n");
  if (method === "skills/list" && signIn.holdRefresh) {
    fs.writeFileSync(path.join(__dirname, "refresh-pending"), "");
    return;
  }
  const answer = answers[method]
    ? { result: answers[method] }
    : { error: { code: -32601, message: "not in the stand-in" } };
  process.stdout.write(JSON.stringify({ id, ...answer }) + "\\n");
});
`;

const decodeCodexSettings = Schema.decodeSync(CodexSettings);

describe("CodexDriver usage resets", () => {
  it.live("uses a reset only for the account it was shown for", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "threadlines-codex-reset-" });
      const scriptPath = path.join(dir, "stand-in-codex.cjs");
      const isWindows = process.platform === "win32";
      const binaryPath = path.join(dir, isWindows ? "codex.cmd" : "codex");
      yield* fs.writeFileString(scriptPath, STAND_IN_CODEX);
      yield* fs.writeFileString(
        binaryPath,
        isWindows
          ? `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`
          : `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
      );
      yield* fs.chmod(binaryPath, 0o755);
      const signInAs = (userId: string | null, workspaceId: string, holdRefresh = false) =>
        fs.writeFileString(
          path.join(dir, "sign-in.json"),
          JSON.stringify({ userId, workspaceId, holdRefresh }),
        );
      const resetsUsed = fs
        .readFileString(path.join(dir, "requests.log"))
        .pipe(
          Effect.map((log) => log.split("\n").filter((line) => line.endsWith("/consume")).length),
        );

      yield* signInAs("user-a", "personal");
      const providerScope = yield* Scope.fork(yield* Effect.scope);
      const children: ChildProcessSpawner.ChildProcessHandle[] = [];
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const trackedSpawner = ChildProcessSpawner.make((command) =>
        spawner.spawn(command).pipe(Effect.tap((child) => Effect.sync(() => children.push(child)))),
      );
      const instance = yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex"),
        displayName: "Codex",
        accentColor: undefined,
        environment: [],
        enabled: true,
        config: decodeCodexSettings({ binaryPath, homePath: path.join(dir, "home") }),
      }).pipe(
        Scope.provide(providerScope),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, trackedSpawner),
      );
      /** The account the resets on show belong to, once it isn't `previous` any more. */
      const shownAccount = (previous?: string) =>
        Effect.gen(function* () {
          while (true) {
            const { accountUsage } = yield* instance.snapshot.getSnapshot;
            const accountId = accountUsage?.rateLimitResetCredits?.accountId;
            if (accountId !== undefined && accountId !== previous) return accountId;
            yield* Effect.sleep(Duration.millis(20));
          }
        }).pipe(Effect.timeout(Duration.seconds(20)));
      const useReset = (accountId?: string, idempotencyKey = "attempt-1") =>
        instance.accountUsage!.consumeRateLimitResetCredit!({
          idempotencyKey,
          ...(accountId ? { accountId } : {}),
        });

      const first = yield* shownAccount();

      yield* signInAs("user-b", "personal");
      const otherUser = yield* useReset(first).pipe(Effect.flip);
      assert.include(otherUser.message, "different account");
      // The refusal has the new account's resets read.
      const second = yield* shownAccount(first);

      yield* signInAs("user-b", "work");
      const otherWorkspace = yield* useReset(second).pipe(Effect.flip);
      assert.include(otherWorkspace.message, "different account");
      const third = yield* shownAccount(second);

      // Codex names no user, and the workspace only in its list of logins.
      yield* signInAs(null, "personal");
      yield* useReset(third).pipe(Effect.flip);
      const nameless = yield* shownAccount(third);
      yield* signInAs(null, "work");
      const otherNameless = yield* useReset(nameless).pipe(Effect.flip);
      assert.include(otherNameless.message, "different account");
      const last = yield* shownAccount(nameless);

      // An older client doesn't say whose resets it showed. Its retry is still
      // for the account the first try was for.
      yield* signInAs("user-a", "personal");
      const unnamed = yield* useReset(undefined, "older-client").pipe(Effect.flip);
      assert.include(unnamed.message, "different account");
      assert.equal(yield* shownAccount(last), first);
      // Leave the retry's account refresh pending while the next reset succeeds.
      yield* signInAs("user-a", "personal", true);
      const retried = yield* useReset(undefined, "older-client").pipe(Effect.flip);
      assert.include(retried.message, "different account");
      assert.equal(yield* resetsUsed, 0);

      assert.deepStrictEqual(yield* useReset(first), { outcome: "reset" });
      assert.equal(yield* resetsUsed, 1);

      yield* fs
        .exists(path.join(dir, "refresh-pending"))
        .pipe(
          Effect.repeat({ until: Boolean, schedule: Schedule.spaced("20 millis") }),
          Effect.timeout("20 seconds"),
        );
      yield* Scope.close(providerScope, Exit.void);
      const running = yield* Effect.filter(children, (child) => child.isRunning);
      yield* Effect.forEach(running, (child) => child.kill().pipe(Effect.ignore));
      assert.lengthOf(running, 0, "closing the provider stops the pending refresh");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "threadlines-codex-reset-state-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({}))),
              ),
            ),
          ),
          Layer.provideMerge(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
          Layer.provideMerge(ServerSettingsService.layerTest()),
        ),
      ),
    ),
  );
});
