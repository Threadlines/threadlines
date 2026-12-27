// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
  EnvironmentId,
  USAGE_CONTRACT_VERSION,
  UsageDay,
  UsageProviderKind,
  type UsageSummary,
} from "@threadlines/contracts";
import { mergeUsage } from "@threadlines/shared/usageMerge";
import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";
import { afterEach, vi } from "vite-plus/test";

import { deriveServerPaths, ServerConfig, type ServerConfigShape } from "../config.ts";
import { makeSqlitePersistenceLive } from "../persistence/Layers/Sqlite.ts";
import {
  exportClaudeNativeSession,
  importClaudeNativeSession,
} from "../provider/Drivers/ClaudeNativeSession.ts";
import {
  exportCodexNativeSession,
  importCodexNativeSession,
} from "../provider/Drivers/CodexNativeSession.ts";
import { type NativeSessionExport, releaseSessionFiles } from "../provider/nativeSession.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { UsageCarriedSessions, UsageCarriedSessionsLive } from "./UsageCarriedSessions.ts";
import { UsageService, UsageServiceLive } from "./UsageService.ts";
import { appendUsageLedgerEntry } from "./usageLedger.ts";
import { UsageProjects, type UsageProjectsShape } from "./UsageProjects.ts";
import { readTranscript } from "./usageTranscriptReader.ts";

// Real reads, counted.
vi.mock("./usageTranscriptReader.ts", { spy: true });

const CLAUDE_MODEL = "claude-fable-5";
const CODEX_MODEL = "gpt-5.6-sol";

/** For cases that aren't about projects: no folder is one. */
const noProjects: UsageProjectsShape["resolve"] = () =>
  Effect.succeed({ list: [], projectOf: () => undefined });

/** For cases where no chat moved here from another computer. */
const noCarriedSessions = Layer.succeed(UsageCarriedSessions, {
  landedSince: () => Effect.succeed([]),
});

/** Minimal LiteLLM document covering just the two models the fixtures use. */
const RATE_DOCUMENT = {
  [CLAUDE_MODEL]: {
    input_cost_per_token: 1e-5,
    output_cost_per_token: 5e-5,
    cache_read_input_token_cost: 1e-6,
    cache_creation_input_token_cost: 1.25e-5,
  },
  [CODEX_MODEL]: {
    input_cost_per_token: 2e-6,
    output_cost_per_token: 1e-5,
    cache_read_input_token_cost: 2e-7,
  },
};

const ratesHttpClientLayer = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(RATE_DOCUMENT), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    ),
  ),
);

function claudeAssistantLine(input: {
  readonly messageId: string;
  readonly requestId: string;
  readonly timestamp: string;
  readonly sessionId: string;
  readonly outputTokens: number;
  readonly cwd?: string;
}): string {
  return JSON.stringify({
    type: "assistant",
    cwd: input.cwd,
    timestamp: input.timestamp,
    sessionId: input.sessionId,
    requestId: input.requestId,
    message: {
      id: input.messageId,
      role: "assistant",
      model: CLAUDE_MODEL,
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 100,
        cache_read_input_tokens: 1000,
        output_tokens: input.outputTokens,
      },
    },
  });
}

function codexRollout(input: {
  readonly sessionId: string;
  readonly forkedFromId?: string;
  /** `[timestamp, inputTokens, outputTokens]` per usage event. */
  readonly events: readonly (readonly [string, number, number])[];
  readonly openedAt: string;
}): string {
  const lines = [
    JSON.stringify({
      type: "session_meta",
      timestamp: input.openedAt,
      payload: {
        id: input.sessionId,
        forked_from_id: input.forkedFromId ?? null,
        source: "vscode",
      },
    }),
    JSON.stringify({
      type: "turn_context",
      timestamp: input.openedAt,
      payload: { model: CODEX_MODEL },
    }),
  ];
  for (const [timestamp, inputTokens, outputTokens] of input.events) {
    lines.push(
      JSON.stringify({
        type: "event_msg",
        timestamp,
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: inputTokens,
              cached_input_tokens: 0,
              cache_write_input_tokens: 0,
              output_tokens: outputTokens,
              reasoning_output_tokens: 0,
            },
          },
        },
      }),
    );
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Lays out a throwaway provider home pair and the server state dir the scan
 * cache lives in. Real files on disk: the whole point of the service is what it
 * finds by walking them.
 */
const makeFixture = Effect.fn("makeFixture")(function* (
  /** Settings in place of the two homes set the old way, given the fixture's folder. */
  makeSettings?: (root: string) => Partial<ServerSettings>,
  /** Which project a folder is; without it, none is known. */
  resolveProjects: UsageProjectsShape["resolve"] = noProjects,
  /** The chats that moved here, given the fixture's folder; without it, none did. */
  carriedSessions: (root: string) => Layer.Layer<UsageCarriedSessions> = () => noCarriedSessions,
) {
  // The page names folders by their real path, and macOS links its temp folder.
  const root = yield* Effect.promise(async () =>
    NodeFSP.realpath(await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "threadlines-usage-"))),
  );
  // Pi and Grok sessions come from the process environment, not settings.
  // Point both at empty folders so this machine's own sessions stay out.
  vi.stubEnv("PI_CODING_AGENT_DIR", NodePath.join(root, "pi-agent"));
  vi.stubEnv("GROK_HOME", NodePath.join(root, "grok-home"));
  // Muse's sessions and OpenCode's database live under the XDG data folder.
  vi.stubEnv("XDG_DATA_HOME", NodePath.join(root, "xdg-data"));
  vi.stubEnv("OPENCODE_DB", "");
  // The terminal's own Claude and Codex count too, so their homes move here.
  vi.stubEnv("HOME", NodePath.join(root, "user-home"));
  vi.stubEnv("USERPROFILE", NodePath.join(root, "user-home"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
  vi.stubEnv("CODEX_HOME", undefined);
  const claudeHome = NodePath.join(root, "claude-home");
  const claudeProjects = NodePath.join(claudeHome, ".claude", "projects", "-tmp-project");
  const codexHome = NodePath.join(root, "codex-home");
  const codexSessions = NodePath.join(codexHome, "sessions", "2026", "08", "07");

  yield* Effect.promise(async () => {
    await NodeFSP.mkdir(claudeProjects, { recursive: true });
    await NodeFSP.mkdir(codexSessions, { recursive: true });

    // Two content blocks of one message repeat the same usage, and the same
    // message is replayed into a second transcript: one record must survive.
    const repeated = [
      claudeAssistantLine({
        messageId: "msg_1",
        requestId: "req_1",
        timestamp: "2026-08-07T12:00:00.000Z",
        sessionId: "claude-session",
        outputTokens: 40,
      }),
      claudeAssistantLine({
        messageId: "msg_1",
        requestId: "req_1",
        timestamp: "2026-08-07T12:00:00.000Z",
        sessionId: "claude-session",
        outputTokens: 40,
      }),
    ];
    await NodeFSP.writeFile(
      NodePath.join(claudeProjects, "session-a.jsonl"),
      `${repeated.join("\n")}\n`,
    );
    await NodeFSP.writeFile(NodePath.join(claudeProjects, "session-b.jsonl"), `${repeated[0]!}\n`);

    await NodeFSP.writeFile(
      NodePath.join(codexSessions, "rollout-parent.jsonl"),
      codexRollout({
        sessionId: "codex-parent",
        openedAt: "2026-08-07T12:00:00.000Z",
        events: [["2026-08-07T12:00:10.000Z", 500, 20]],
      }),
    );
    // The fork replays the parent's turn re-stamped to the fork instant, then
    // runs one turn of its own. Only the second may be counted.
    await NodeFSP.writeFile(
      NodePath.join(codexSessions, "rollout-fork.jsonl"),
      codexRollout({
        sessionId: "codex-fork",
        forkedFromId: "codex-parent",
        openedAt: "2026-08-07T13:00:00.000Z",
        events: [
          ["2026-08-07T13:00:00.001Z", 500, 20],
          ["2026-08-07T13:00:30.000Z", 700, 35],
        ],
      }),
    );
  });

  const derivedPaths = yield* deriveServerPaths(NodePath.join(root, "state"), undefined).pipe(
    Effect.provide(NodeServices.layer),
  );
  const config: ServerConfigShape = {
    appVersion: "0.0.0-test",
    logLevel: "Info",
    traceMinLevel: "Info",
    traceTimingEnabled: false,
    traceBatchWindowMs: 200,
    traceMaxBytes: 1024,
    traceMaxFiles: 1,
    otlpTracesUrl: undefined,
    otlpMetricsUrl: undefined,
    otlpExportIntervalMs: 10_000,
    otlpServiceName: "threadlines-server",
    mode: "web",
    port: 0,
    host: "127.0.0.1",
    advertisedHost: undefined,
    cwd: root,
    baseDir: NodePath.join(root, "state"),
    ...derivedPaths,
    staticDir: undefined,
    devUrl: undefined,
    noBrowser: true,
    startupPresentation: "browser",
    desktopBootstrapToken: undefined,
    desktopLaunchId: undefined,
    shellEnvironmentPrepared: false,
    autoBootstrapProjectFromCwd: false,
    logWebSocketEvents: false,
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  };
  yield* Effect.promise(() => NodeFSP.mkdir(config.stateDir, { recursive: true }));

  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    providers: {
      ...DEFAULT_SERVER_SETTINGS.providers,
      claudeAgent: { ...DEFAULT_SERVER_SETTINGS.providers.claudeAgent, homePath: claudeHome },
      codex: { ...DEFAULT_SERVER_SETTINGS.providers.codex, homePath: codexHome },
    },
    ...makeSettings?.(root),
  };

  const layer = UsageServiceLive.pipe(
    Layer.provide(
      Layer.mock(ServerSettingsService)({
        start: Effect.void,
        ready: Effect.void,
        getSettings: Effect.succeed(settings),
        updateSettings: () => Effect.succeed(settings),
        streamChanges: Stream.empty,
      }),
    ),
    Layer.provide(Layer.succeed(ServerConfig, config)),
    Layer.provide(Layer.succeed(UsageProjects, { resolve: resolveProjects })),
    Layer.provide(carriedSessions(root)),
    Layer.provide(ratesHttpClientLayer),
    Layer.provide(NodeServices.layer),
  );

  return { root, claudeProjects, config, settings, layer } as const;
});

const window = {
  sinceDay: UsageDay.make("2026-08-01"),
  untilDay: UsageDay.make("2026-08-31"),
  timeZone: "UTC",
};

function bucketFor(summary: UsageSummary, provider: "claude" | "codex") {
  return summary.buckets.find((bucket) => bucket.provider === provider);
}

/** A computer with its own agent folders and its own Threadlines database. */
const makeMovingComputer = Effect.fn("makeMovingComputer")(function* () {
  const databaseOf = (root: string) =>
    makeSqlitePersistenceLive(NodePath.join(root, "state.sqlite")).pipe(
      Layer.provide(NodeServices.layer),
      Layer.orDie,
    );
  const fixture = yield* makeFixture(undefined, undefined, (root) =>
    UsageCarriedSessionsLive.pipe(Layer.provide(databaseOf(root))),
  );
  const onDatabase = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    effect.pipe(Effect.provide(databaseOf(fixture.root)));
  return {
    ...fixture,
    claudeConfig: NodePath.join(fixture.root, "claude-home", ".claude"),
    codexHome: NodePath.join(fixture.root, "codex-home"),
    onDatabase,
  };
});
type MovingComputer = Effect.Success<ReturnType<typeof makeMovingComputer>>;

/** Lets the clock move on, past what a disk rounds a file's time to. */
const aMoment = Effect.sleep("40 millis").pipe(
  Effect.andThen(Effect.sync(() => new Date().toISOString())),
);

/** Moves a chat with its agent's session, as LinkMoves does, and records it on both computers. */
const moveChat = Effect.fn("moveChat")(function* (input: {
  readonly from: MovingComputer;
  readonly to: MovingComputer;
  readonly agent: "claude" | "codex";
  readonly sessionId: string;
  readonly fromThread: string;
  readonly toThread: string;
}) {
  const { from, to, agent, fromThread, toThread } = input;
  const worktreePath = NodePath.join(to.root, "worktrees", toThread);
  const startedAt = yield* aMoment;
  const session: NativeSessionExport | null =
    agent === "claude"
      ? yield* exportClaudeNativeSession({
          configDir: from.claudeConfig,
          resumeCursor: { resume: input.sessionId },
        })
      : yield* exportCodexNativeSession({
          home: from.codexHome,
          resumeCursor: { threadId: input.sessionId },
        });
  const offeredAt = yield* aMoment;
  yield* aMoment;
  const carried = {
    cursor: session!.cursor,
    files: yield* Effect.promise(() =>
      Promise.all(
        session!.files.map(async ({ relPath, absolutePath }) => ({
          relPath,
          bytes: await NodeFSP.readFile(absolutePath),
        })),
      ),
    ),
    worktreePath,
    transferKey: toThread,
  };
  const imported =
    agent === "claude"
      ? yield* importClaudeNativeSession({ ...carried, configDir: to.claudeConfig })
      : yield* importCodexNativeSession({ ...carried, home: to.codexHome });
  if ("refused" in imported) throw new Error(imported.refused);
  yield* releaseSessionFiles(imported.written, toThread);
  const landedAt = yield* aMoment;

  const manifest = JSON.stringify({
    source: { threadId: fromThread },
    session: { driver: session!.driver, cursor: session!.cursor },
    thread: {},
  });
  yield* to.onDatabase(
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql`
        INSERT INTO link_moves (
          link_device_id, transfer_id, transfer_key, status, manifest_json, thread_id,
          created_at, updated_at
        )
        VALUES ('device', ${toThread}, ${toThread}, 'committed', ${manifest}, ${toThread},
          ${offeredAt}, ${landedAt})
      `,
    ),
  );
  const move = JSON.stringify({ startedAt, movedAway: { threadId: toThread, movedAt: landedAt } });
  yield* from.onDatabase(
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
          pending_approval_count, pending_user_input_count, has_actionable_proposed_plan,
          created_at, updated_at, move_json
        )
        VALUES (${fromThread}, 'project', 'Chat', '{}', 'full-access', 'default', 0, 0, 0,
          ${startedAt}, ${startedAt}, ${move})
      `,
    ),
  );
  return { written: imported.written[0]!, at: yield* aMoment };
});

describe("UsageService.readSummary", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.mocked(readTranscript).mockReset();
  });

  // it.live throughout: the service walks real directories and reads the real
  // clock, both of which stall under it.effect's TestClock.
  it.live("prices a window, dropping repeated Claude usage and copied fork turns", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const summary = yield* Effect.provide(
        Effect.flatMap(UsageService, (usage) => usage.readSummary(window)),
        fixture.layer,
      );

      const claude = bucketFor(summary, "claude");
      // One message, repeated twice in one file and once more in a second.
      expect(claude?.records).toBe(1);
      expect(claude?.totals.outputTokens).toBe(40);
      // 10*1e-5 + 1000*1e-6 + 100*1.25e-5 + 40*5e-5
      expect(claude?.costUsd).toBeCloseTo(0.00435, 9);
      expect(claude?.costSource).toBe("modelPriced");

      const codex = bucketFor(summary, "codex");
      // Parent's single turn plus the fork's own turn; the fork's replayed copy
      // of the parent turn must not be counted a second time.
      expect(codex?.records).toBe(2);
      expect(codex?.totals.outputTokens).toBe(55);
      expect(codex?.sessions).toBe(2);

      expect(summary.pricing.status).toBe("fresh");
      expect(summary.sources.map((source) => source.status)).toEqual(["ok", "ok"]);
      expect(summary.sources.every((source) => source.lastScannedAt.length > 0)).toBe(true);

      // The persisted rates cache stores only the compact parsed table, and the
      // debounced scan cache flushes when the service scope closes.
      const ratesCache = JSON.parse(
        yield* Effect.promise(() =>
          NodeFSP.readFile(
            NodePath.join(fixture.config.stateDir, "usage-model-rates.json"),
            "utf8",
          ),
        ),
      ) as { fetchedAtMs: number; rates?: Record<string, unknown>; document?: unknown };
      expect(ratesCache.document).toBeUndefined();
      expect(ratesCache.rates?.[CLAUDE_MODEL]).toBeDefined();
      expect(ratesCache.rates?.[CODEX_MODEL]).toBeDefined();

      yield* Effect.promise(() => NodeFSP.rm(fixture.root, { recursive: true, force: true }));
    }),
  );

  it.live("picks up a transcript that changed and leaves the rest memoised", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const read = Effect.provide(
        Effect.flatMap(UsageService, (usage) => usage.readSummary(window)),
        fixture.layer,
      );

      const before = yield* read;
      expect(bucketFor(before, "claude")?.totals.outputTokens).toBe(40);

      yield* Effect.promise(() =>
        NodeFSP.appendFile(
          NodePath.join(fixture.claudeProjects, "session-a.jsonl"),
          `${claudeAssistantLine({
            messageId: "msg_2",
            requestId: "req_2",
            timestamp: "2026-08-08T12:00:00.000Z",
            sessionId: "claude-session",
            outputTokens: 7,
          })}\n`,
        ),
      );

      const after = yield* read;
      const claudeBuckets = after.buckets.filter((bucket) => bucket.provider === "claude");
      expect(claudeBuckets.map((bucket) => bucket.day)).toEqual(["2026-08-07", "2026-08-08"]);
      expect(claudeBuckets[1]?.totals.outputTokens).toBe(7);

      yield* Effect.promise(() => NodeFSP.rm(fixture.root, { recursive: true, force: true }));
    }),
  );

  it.live("reads each transcript once for requests that overlap", () =>
    Effect.gen(function* () {
      const { layer } = yield* makeFixture();
      const reads = vi.mocked(readTranscript).mockClear();

      const [today, page] = yield* Effect.flatMap(UsageService, (usage) =>
        Effect.all(
          [
            usage.readSummary({ ...window, sinceDay: UsageDay.make("2026-08-07") }),
            usage.readSummary({ ...window, readBudgetMs: 60_000 }),
          ],
          { concurrency: "unbounded" },
        ),
      ).pipe(Effect.provide(layer));

      expect(reads.mock.calls.map(([file]) => NodePath.basename(file)).toSorted()).toEqual([
        "rollout-fork.jsonl",
        "rollout-parent.jsonl",
        "session-a.jsonl",
        "session-b.jsonl",
      ]);
      expect(page.buckets).toHaveLength(2);
      expect(page.buckets).toEqual(today.buckets);
    }),
  );

  it.live("goes on from the last read when a transcript grows during another request", () =>
    Effect.gen(function* () {
      const { claudeProjects, layer, root } = yield* makeFixture();
      const growing = NodePath.join(claudeProjects, "session-a.jsonl");
      const setTime = (file: string, at: string) =>
        NodeFSP.utimes(file, new Date(at), new Date(at));
      yield* Effect.promise(async () => {
        for (const entry of await NodeFSP.readdir(root, { recursive: true })) {
          if (!entry.endsWith(".jsonl")) continue;
          await setTime(NodePath.join(root, entry), "2026-08-07T14:00:00.000Z");
        }
        await setTime(growing, "2026-08-31T10:00:00.000Z");
      });

      // The page has read the growing transcript and is held at the next one.
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { readTranscript: readFile } = yield* Effect.promise(() =>
        vi.importActual<typeof import("./usageTranscriptReader.ts")>("./usageTranscriptReader.ts"),
      );
      const reads = vi.mocked(readTranscript).mockClear();
      reads.mockImplementation(async (...args) => {
        if (args[0] !== growing) {
          await Effect.runPromise(
            Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
          );
        }
        return readFile(...args);
      });
      const outputTokens = (summary: UsageSummary) =>
        summary.buckets
          .filter((bucket) => bucket.provider === "claude")
          .reduce((total, bucket) => total + bucket.totals.outputTokens, 0);

      yield* Effect.gen(function* () {
        const usage = yield* UsageService;
        const page = yield* Effect.forkChild(usage.readSummary(window));
        yield* Deferred.await(held);
        yield* Effect.promise(async () => {
          await NodeFSP.appendFile(
            growing,
            `${claudeAssistantLine({
              messageId: "msg_2",
              requestId: "req_2",
              timestamp: "2026-08-31T11:00:00.000Z",
              sessionId: "claude-session",
              outputTokens: 7,
            })}\n`,
          );
          await setTime(growing, "2026-08-31T11:00:00.000Z");
        });
        const lastDay = UsageDay.make("2026-08-31");
        const today = yield* usage.readSummary({ ...window, sinceDay: lastDay });
        expect(outputTokens(today)).toBe(7);
        yield* Deferred.succeed(release, undefined);

        expect(outputTokens(yield* Fiber.join(page))).toBe(40);
        const readFrom = reads.mock.calls.flatMap(([file, , , , previous]) =>
          file === growing ? [previous === undefined ? "the start" : "the last read"] : [],
        );
        expect(readFrom).toEqual(["the start", "the last read"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("answers with the newest complete days once its time to read is up", () =>
    Effect.gen(function* () {
      const { claudeProjects, layer, root } = yield* makeFixture();
      const write = (
        name: string,
        writtenAt: string,
        turns: readonly (readonly [string, number])[],
      ) =>
        Effect.promise(async () => {
          const transcript = NodePath.join(claudeProjects, name);
          const lines = turns.map(([timestamp, outputTokens]) =>
            claudeAssistantLine({
              messageId: `msg_${timestamp}`,
              requestId: `req_${timestamp}`,
              timestamp,
              sessionId: name,
              outputTokens,
            }),
          );
          await NodeFSP.writeFile(transcript, `${lines.join("\n")}\n`);
          await NodeFSP.utimes(transcript, new Date(writtenAt), new Date(writtenAt));
        });
      const august = Date.parse("2026-08-07T14:00:00.000Z") / 1000;
      yield* Effect.promise(async () => {
        for (const entry of await NodeFSP.readdir(root, { recursive: true })) {
          if (entry.endsWith(".jsonl")) {
            await NodeFSP.utimes(NodePath.join(root, entry), august, august);
          }
        }
      });
      yield* write("newest.jsonl", "2026-08-31T10:00:00.000Z", [
        ["2026-08-30T10:00:00.000Z", 1],
        ["2026-08-31T10:00:00.000Z", 2],
      ]);
      // The last moment a file can be from and still be asked about August 31.
      yield* write("edge.jsonl", "2026-08-29T12:00:00.000Z", [["2026-08-29T12:00:00.000Z", 4]]);
      yield* write("older.jsonl", "2026-08-29T11:59:59.000Z", [["2026-08-29T11:00:00.000Z", 8]]);

      const claudeDays = (summary: UsageSummary) =>
        summary.buckets.flatMap((bucket) =>
          bucket.provider === "claude" ? [[bucket.day, bucket.totals.outputTokens]] : [],
        );
      const filesRead = (summary: UsageSummary) =>
        summary.sources.map((source) => source.scannedFiles + source.skippedFiles);

      yield* Effect.gen(function* () {
        const usage = yield* UsageService;
        const newest = yield* usage.readSummary({ ...window, readBudgetMs: 0 });
        expect(newest.sinceDay).toBe("2026-08-31");
        expect(claudeDays(newest)).toEqual([["2026-08-31", 2]]);

        const lastDay = UsageDay.make("2026-08-31");
        const onlyThatDay = yield* usage.readSummary({ ...window, sinceDay: lastDay });
        expect(newest.buckets).toEqual(onlyThatDay.buckets);
        expect(filesRead(newest)).toEqual(filesRead(onlyThatDay));

        const whole = yield* usage.readSummary({ ...window, readBudgetMs: 60_000 });
        expect(whole.sinceDay).toBe(window.sinceDay);
        expect(claudeDays(whole)).toEqual([
          ["2026-08-07", 40],
          ["2026-08-29", 12],
          ["2026-08-30", 1],
          ["2026-08-31", 2],
        ]);
        expect(whole.buckets).toEqual((yield* usage.readSummary(window)).buckets);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("counts a chat that moves to another computer and back where it was spent", () =>
    Effect.gen(function* () {
      const home = yield* makeMovingComputer();
      const laptop = yield* makeMovingComputer();
      const session = {
        claude: "11111111-1111-4111-8111-111111111111",
        claudeOnLaptop: "22222222-2222-4222-8222-222222222222",
        claudeBackHome: "33333333-3333-4333-8333-333333333333",
        codex: "019a0000-0000-7000-8000-000000000001",
      };
      const claudeTurn = (id: string, timestamp: string, outputTokens: number) => ({
        messageId: `msg_${id}`,
        requestId: `req_${id}`,
        timestamp,
        outputTokens,
      });
      type ClaudeTurn = ReturnType<typeof claudeTurn>;
      const writeClaude = (folder: string, sessionId: string, turns: ReadonlyArray<ClaudeTurn>) =>
        Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(folder, `${sessionId}.jsonl`),
            turns.map((turn) => `${claudeAssistantLine({ ...turn, sessionId })}\n`).join(""),
          ),
        );
      const codexTurn = (timestamp: string, outputTokens: number) =>
        `${codexRollout({
          sessionId: session.codex,
          openedAt: timestamp,
          events: [[timestamp, 100, outputTokens]],
        })
          .trimEnd()
          .split("\n")
          .at(-1)!}\n`;
      const append = (file: string, text: string) =>
        Effect.promise(() => NodeFSP.appendFile(file, text));

      const start = yield* aMoment;
      const today = Date.parse(start);
      const day = (offset: number) =>
        UsageDay.make(new Date(today + offset * 86_400_000).toISOString().slice(0, 10));
      const outputOn = Effect.fnUntraced(function* () {
        const environments = yield* Effect.forEach(
          Object.entries({ home, laptop }),
          ([label, computer]) =>
            Effect.flatMap(UsageService, (usage) =>
              usage.readSummary({ sinceDay: day(-1), untilDay: day(1), timeZone: "UTC" }),
            ).pipe(
              Effect.provide(computer.layer),
              Effect.map((summary) => ({
                environmentId: EnvironmentId.make(label),
                label,
                summary,
              })),
            ),
        );
        const merged = mergeUsage(environments, USAGE_CONTRACT_VERSION);
        const output = (label: string, provider: string) =>
          environments
            .find((entry) => entry.label === label)!
            .summary.buckets.filter((bucket) => bucket.provider === provider)
            .reduce((sum, bucket) => sum + bucket.totals.outputTokens, 0);
        return {
          home: { claude: output("home", "claude"), codex: output("home", "codex") },
          laptop: { claude: output("laptop", "claude"), codex: output("laptop", "codex") },
          total: merged.outputTokens,
        };
      });

      // Both chats start at home.
      const atHome = claudeTurn("home", start, 1);
      yield* writeClaude(home.claudeProjects, session.claude, [atHome]);
      const [year, month, date] = start.slice(0, 10).split("-");
      const codexDay = NodePath.join(home.codexHome, "sessions", year!, month!, date!);
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(codexDay, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(
            codexDay,
            `rollout-${start.slice(0, 19).replaceAll(":", "-")}-${session.codex}.jsonl`,
          ),
          codexRollout({
            sessionId: session.codex,
            openedAt: start,
            events: [[start, 100, 10]],
          }),
        );
      });

      // Landed on the laptop, nothing is spent there yet.
      const claudeAway = yield* moveChat({
        from: home,
        to: laptop,
        agent: "claude",
        sessionId: session.claude,
        fromThread: "claude-1",
        toThread: "claude-2",
      });
      const codexAway = yield* moveChat({
        from: home,
        to: laptop,
        agent: "codex",
        sessionId: session.codex,
        fromThread: "codex-1",
        toThread: "codex-2",
      });
      expect(yield* outputOn()).toEqual({
        home: { claude: 1, codex: 10 },
        laptop: { claude: 0, codex: 0 },
        total: 11,
      });

      // Claude goes on in a new file that repeats the history, Codex in the same one.
      const onLaptop = claudeTurn("laptop", codexAway.at, 2);
      yield* writeClaude(NodePath.dirname(claudeAway.written), session.claudeOnLaptop, [
        atHome,
        onLaptop,
      ]);
      yield* append(codexAway.written, codexTurn(codexAway.at, 20));
      expect(yield* outputOn()).toEqual({
        home: { claude: 1, codex: 10 },
        laptop: { claude: 2, codex: 20 },
        total: 33,
      });

      // Back home, and on from there.
      const claudeBack = yield* moveChat({
        from: laptop,
        to: home,
        agent: "claude",
        sessionId: session.claudeOnLaptop,
        fromThread: "claude-2",
        toThread: "claude-3",
      });
      const codexBack = yield* moveChat({
        from: laptop,
        to: home,
        agent: "codex",
        sessionId: session.codex,
        fromThread: "codex-2",
        toThread: "codex-3",
      });
      yield* writeClaude(NodePath.dirname(claudeBack.written), session.claudeBackHome, [
        atHome,
        onLaptop,
        claudeTurn("back", codexBack.at, 4),
      ]);
      yield* append(codexBack.written, codexTurn(codexBack.at, 40));
      expect(yield* outputOn()).toEqual({
        home: { claude: 1 + 4, codex: 10 + 40 },
        laptop: { claude: 2, codex: 20 },
        total: 77,
      });

      yield* Effect.promise(() =>
        Promise.all(
          [home, laptop].map(({ root }) => NodeFSP.rm(root, { recursive: true, force: true })),
        ),
      );
    }),
  );

  it.live("reads Muse, OpenCode and the turn ledger for a client that names them", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const dataHome = NodePath.join(fixture.root, "xdg-data");
      const museSession = NodePath.join(dataHome, "muse", "sessions", "2026", "08", "07", "m-1");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(museSession, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(museSession, "session.jsonl"),
          `${JSON.stringify({
            id: "rec-1",
            stream: { kind: "session", id: "m-1" },
            recorded_at: Date.parse("2026-08-07T12:00:00.000Z") * 1000,
            payload_type: "runtime.session",
            payload: {
              kind: "run",
              event: {
                kind: "model_completed",
                model: "muse-spark-1.3",
                usage: { input_tokens: 300, cache_read_tokens: 200, output_tokens: 9 },
              },
            },
          })}\n`,
        );
        // A stable build's database and another channel's, side by side.
        await NodeFSP.mkdir(NodePath.join(dataHome, "opencode"), { recursive: true });
        for (const [fileName, output] of [
          ["opencode.db", 6],
          ["opencode-local.db", 4],
        ] as const) {
          const database = new DatabaseSync(NodePath.join(dataHome, "opencode", fileName));
          database.exec(`
            CREATE TABLE session_v2 (id text PRIMARY KEY, fork_session_id text, directory text NOT NULL, time_created integer NOT NULL);
            CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, time_created integer NOT NULL, data text NOT NULL);
            INSERT INTO session_v2 VALUES ('ses_${output}', NULL, '/work/shop', 0);
          `);
          database
            .prepare(
              `INSERT INTO session_message VALUES ('msg_${output}', 'ses_${output}', 'assistant', ?, ?)`,
            )
            .run(
              Date.parse("2026-08-07T12:00:00.000Z"),
              JSON.stringify({
                model: { providerID: "opencode", id: "big-pickle" },
                cost: 0,
                tokens: { input: 40, output, reasoning: 0, cache: { read: 0, write: 0 } },
              }),
            );
          database.close();
        }
      });
      yield* appendUsageLedgerEntry({
        stateDir: fixture.config.stateDir,
        provider: "fx",
        entry: {
          atMs: Date.parse("2026-08-07T12:00:00.000Z"),
          sessionId: "fx-session",
          turnId: "turn-1",
          model: "openai/gpt-5.2",
          totals: {
            uncachedInputTokens: 1_111,
            cachedInputTokens: 4_000,
            cacheCreationTokens: 0,
            outputTokens: 53,
            reasoningTokens: 5,
          },
          costUsd: null,
        },
      }).pipe(Effect.provide(NodeServices.layer));

      const read = (providers?: readonly string[]) =>
        Effect.provide(
          Effect.flatMap(UsageService, (usage) =>
            usage.readSummary(providers === undefined ? window : { ...window, providers }),
          ),
          fixture.layer,
        );
      const summary = yield* read(UsageProviderKind.literals);

      const outputBy = (provider: string) =>
        summary.buckets
          .filter((bucket) => bucket.provider === provider)
          .reduce((sum, bucket) => sum + bucket.totals.outputTokens, 0);
      expect([outputBy("muse"), outputBy("opencode"), outputBy("fx")]).toEqual([9, 10, 53]);
      // Every bucket names the source it was read from.
      for (const bucket of summary.buckets) {
        expect(summary.sources[bucket.source ?? -1]?.fingerprint.provider).toBe(bucket.provider);
      }
      // A client from before these providers gets none of them.
      const legacy = yield* read();
      expect(new Set(legacy.buckets.map((bucket) => bucket.provider))).toEqual(
        new Set(["claude", "codex"]),
      );
      expect(legacy.sources.map((source) => source.fingerprint.provider)).toEqual([
        "claude",
        "codex",
      ]);
      yield* Effect.promise(() => NodeFSP.rm(fixture.root, { recursive: true, force: true }));
    }),
  );

  it.live("splits usage by project when asked, and answers without it when that fails", () =>
    Effect.gen(function* () {
      const asked: string[][] = [];
      let lookup: UsageProjectsShape["resolve"] = (folders) => {
        asked.push([...folders].toSorted());
        return Effect.succeed({
          list: [{ projectId: null, name: "Shop", path: "/work/shop" }],
          projectOf: (folder) => (folder.startsWith("/work/shop") ? 0 : undefined),
        });
      };
      const fixture = yield* makeFixture(undefined, (folders) => lookup(folders));
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          NodePath.join(fixture.claudeProjects, "session-c.jsonl"),
          ["/work/shop", "/work/shop-old"]
            .map((cwd, index) =>
              claudeAssistantLine({
                messageId: `msg_c${index}`,
                requestId: "req_c",
                timestamp: "2026-08-08T12:00:00.000Z",
                sessionId: "claude-shop",
                outputTokens: 7,
                cwd,
              }),
            )
            .join("\n"),
        ),
      );
      const read = (includeProjects?: boolean) =>
        Effect.flatMap(UsageService, (usage) =>
          usage.readSummary({
            ...window,
            ...(includeProjects === undefined ? {} : { includeProjects }),
          }),
        );

      yield* Effect.gen(function* () {
        const plain = yield* read();
        expect(plain.projects).toBeUndefined();
        expect(asked).toEqual([]);

        const { projects, buckets, sources } = yield* read(true);
        // The folder a conversation started in stands for all of it.
        expect(asked).toEqual([["/work/shop"]]);
        const shop = projects?.buckets.filter((bucket) => bucket.project === 0);
        expect(shop).toMatchObject([{ day: "2026-08-08", records: 2 }]);
        expect(sources[shop![0]!.source]?.fingerprint.provider).toBe("claude");
        // Every record is in exactly one project cell or in the one without.
        const total = (cells: readonly { records: number; costUsd: number }[] = []) =>
          cells.reduce(
            (sum, cell) => ({
              records: sum.records + cell.records,
              costUsd: Number((sum.costUsd + cell.costUsd).toFixed(9)),
            }),
            { records: 0, costUsd: 0 },
          );
        expect(total(projects?.buckets)).toEqual(total(buckets));

        lookup = () => Effect.die(new Error("no database"));
        const without = yield* read(true);
        expect(without.projects).toBeUndefined();
        expect(without.buckets).toEqual(buckets);
      }).pipe(Effect.provide(fixture.layer));

      yield* Effect.promise(() => NodeFSP.rm(fixture.root, { recursive: true, force: true }));
    }),
  );

  it.live("rejects a window longer than the cache retains", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const failure = yield* Effect.provide(
        Effect.flatMap(UsageService, (usage) =>
          usage.readSummary({
            sinceDay: UsageDay.make("2025-08-01"),
            untilDay: UsageDay.make("2026-08-31"),
            timeZone: "UTC",
          }),
        ),
        fixture.layer,
      ).pipe(Effect.flip);

      expect(failure.reason).toBe("invalidWindow");
      yield* Effect.promise(() => NodeFSP.rm(fixture.root, { recursive: true, force: true }));
    }),
  );

  it.live(
    "combines Grok Build ledger, historical @cursor/sdk runs.json, and legacy ~/.grok without double-counting runs or sessions",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const atPreUpgrade = Date.parse("2026-08-07T10:00:00.000Z");
        const atPostUpgrade = Date.parse("2026-08-07T12:00:00.000Z");

        // Pre-upgrade agent `agent-resumed` has run-1 (pre-ledger) AND run-2 (also written to ledger).
        const runsDir = NodePath.join(
          fixture.config.stateDir,
          "provider-sessions",
          "cursor",
          "cursor",
          "agent-resumed",
        );
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(runsDir, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(runsDir, "runs.json"),
            JSON.stringify([
              {
                runId: "run-1",
                agentId: "agent-resumed",
                turnNumber: 1,
                status: "finished",
                model: { id: "grok-4.7-build" },
                usage: {
                  inputTokens: 1_000,
                  outputTokens: 100,
                  cacheReadTokens: 200,
                  cacheWriteTokens: 0,
                  totalTokens: 1_100,
                },
                createdAt: atPreUpgrade,
                updatedAt: atPreUpgrade,
                endedAt: atPreUpgrade,
              },
              {
                runId: "run-2",
                agentId: "agent-resumed",
                turnNumber: 2,
                status: "finished",
                model: { id: "grok-4.7-build" },
                usage: {
                  inputTokens: 2_000,
                  outputTokens: 200,
                  cacheReadTokens: 500,
                  cacheWriteTokens: 0,
                  totalTokens: 2_200,
                },
                createdAt: atPostUpgrade,
                updatedAt: atPostUpgrade,
                endedAt: atPostUpgrade,
              },
            ]),
          );
          // Legacy ~/.grok transcript sits alongside and remains counted.
          const legacyDir = NodePath.join(fixture.root, "grok-home", "sessions", "proj", "leg-1");
          await NodeFSP.mkdir(legacyDir, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(legacyDir, "updates.jsonl"),
            `${JSON.stringify({
              timestamp: atPreUpgrade,
              params: {
                sessionId: "legacy-session",
                update: {
                  sessionUpdate: "turn_completed",
                  prompt_id: "p-1",
                  usage: {
                    inputTokens: 500,
                    outputTokens: 50,
                    cachedReadTokens: 0,
                    cacheCreationTokens: 0,
                    reasoningTokens: 0,
                    costUsdTicks: 1_000_000_000, // $0.10
                    modelUsage: {
                      "grok-4.7-build": {
                        inputTokens: 500,
                        outputTokens: 50,
                        cachedReadTokens: 0,
                        cacheCreationTokens: 0,
                        reasoningTokens: 0,
                        costUsdTicks: 1_000_000_000,
                      },
                    },
                  },
                },
              },
            })}\n`,
          );
        });

        // Ledger records run-2 with server-reported cost ($0.45) — must win over runs.json's unpriced row.
        yield* appendUsageLedgerEntry({
          stateDir: fixture.config.stateDir,
          provider: "grok",
          entry: {
            atMs: atPostUpgrade,
            sessionId: "agent-resumed",
            turnId: "run-2",
            model: "grok-4.7-build",
            totals: {
              uncachedInputTokens: 1_500,
              cachedInputTokens: 500,
              cacheCreationTokens: 0,
              outputTokens: 200,
              reasoningTokens: 0,
            },
            costUsd: 0.45,
          },
        }).pipe(Effect.provide(NodeServices.layer));

        const summary = yield* Effect.provide(
          Effect.flatMap(UsageService, (usage) =>
            usage.readSummary({
              sinceDay: UsageDay.make("2026-08-07"),
              untilDay: UsageDay.make("2026-08-07"),
              timeZone: "UTC",
              providers: UsageProviderKind.literals,
            }),
          ),
          fixture.layer,
        );

        const grokBuckets = summary.buckets.filter((bucket) => bucket.provider === "grok");
        const totalOutput = grokBuckets.reduce((sum, b) => sum + b.totals.outputTokens, 0);
        const totalCost = grokBuckets.reduce((sum, b) => sum + b.costUsd, 0);
        const grokSources = summary.sources.filter((s) => s.fingerprint.provider === "grok");
        const totalSessions = grokSources.reduce((sum, s) => sum + s.distinctSessions, 0);

        // run-1 (100) + run-2 (200, deduped!) + legacy (50) = 350 output tokens.
        expect(totalOutput).toBe(350);
        // Ledger $0.45 + legacy $0.10 = $0.55 (run-1 is unpriced against minimal test rate table).
        expect(totalCost).toBeCloseTo(0.55, 6);
        // agent-resumed counted once across ledger + runs.json, plus legacy-session = 2 total.
        expect(totalSessions).toBe(2);

        yield* Effect.promise(() => NodeFSP.rm(fixture.root, { recursive: true, force: true }));
      }),
  );

  it.live("counts every Claude and Codex set up here, and the terminal's own, once each", () =>
    Effect.gen(function* () {
      const codex = ProviderDriverKind.make("codex");
      const claudeAgent = ProviderDriverKind.make("claudeAgent");
      const fixture = yield* makeFixture((root) => ({
        // As Settings saves them: under the instance, with the old spot reset.
        providers: DEFAULT_SERVER_SETTINGS.providers,
        providerInstances: {
          [ProviderInstanceId.make("codex")]: {
            driver: codex,
            config: { homePath: NodePath.join(root, "codex-home") },
          },
          [ProviderInstanceId.make("codex_work")]: {
            driver: codex,
            environment: [
              { name: "CODEX_HOME", value: NodePath.join(root, "codex-work"), sensitive: false },
            ],
          },
          // Another way to a folder that is already counted.
          [ProviderInstanceId.make("codex_link")]: {
            driver: codex,
            config: { homePath: NodePath.join(root, "codex-link") },
          },
          // An account that had conversations before it was added keeps them.
          [ProviderInstanceId.make("codex_account")]: {
            driver: codex,
            config: {
              homePath: NodePath.join(root, "codex-home"),
              shadowHomePath: NodePath.join(root, "codex-account"),
            },
          },
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: claudeAgent,
            config: { homePath: NodePath.join(root, "claude-home") },
          },
        },
      }));
      const { root } = fixture;
      const rollout = (home: string, sessionId: string, outputTokens: number) => {
        const day = NodePath.join(root, home, "sessions", "2026", "08", "07");
        return NodeFSP.mkdir(day, { recursive: true }).then(() =>
          NodeFSP.writeFile(
            NodePath.join(day, `rollout-${sessionId}.jsonl`),
            codexRollout({
              sessionId,
              openedAt: "2026-08-07T12:00:00.000Z",
              events: [["2026-08-07T12:00:10.000Z", 10, outputTokens]],
            }),
          ),
        );
      };
      yield* Effect.promise(async () => {
        await rollout("codex-work", "codex-work", 100);
        await rollout(NodePath.join("user-home", ".codex"), "codex-terminal", 1_000);
        await rollout("codex-account", "codex-account", 10_000);
        await NodeFSP.symlink(
          NodePath.join(root, "codex-home"),
          NodePath.join(root, "codex-link"),
          "junction",
        );
      });

      const summary = yield* Effect.provide(
        Effect.flatMap(UsageService, (usage) => usage.readSummary(window)),
        fixture.layer,
      );

      // The fixture's own two turns (20 + 35), then work's, the terminal's and the account's.
      const codexOutput = summary.buckets
        .filter((bucket) => bucket.provider === "codex")
        .reduce((total, bucket) => total + bucket.totals.outputTokens, 0);
      expect(codexOutput).toBe(20 + 35 + 100 + 1_000 + 10_000);
      expect(bucketFor(summary, "claude")?.totals.outputTokens).toBe(40);
      expect(
        summary.sources.map(({ fingerprint, status }) => [
          NodePath.relative(root, fingerprint.resolvedHomePath),
          status,
        ]),
      ).toEqual([
        [NodePath.join("claude-home", ".claude", "projects"), "ok"],
        [NodePath.join("codex-home", "sessions"), "ok"],
        [NodePath.join("codex-work", "sessions"), "ok"],
        [NodePath.join("user-home", ".codex", "sessions"), "ok"],
        [NodePath.join("codex-account", "sessions"), "ok"],
      ]);
    }),
  );

  it.effect(
    "coalesces concurrent identical readSummary calls, isolates single-waiter cancellation, and keeps empty providers distinct from omitted providers",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const codexSessionsRoot = NodePath.join(
          fixture.settings.providers.codex.homePath ?? "",
          "sessions",
        );
        let codexExistsChecks = 0;
        let gate: Deferred.Deferred<void> | null = null;
        let entered: Deferred.Deferred<void> | null = null;
        const realFs = yield* FileSystem.FileSystem;

        const countingFsLayer = Layer.succeed(FileSystem.FileSystem, {
          ...realFs,
          exists: (target) =>
            Effect.gen(function* () {
              if (target === codexSessionsRoot) {
                codexExistsChecks += 1;
                if (entered !== null) {
                  yield* Deferred.succeed(entered, undefined);
                }
                if (gate !== null) {
                  yield* Deferred.await(gate);
                }
              }
              return yield* realFs.exists(target);
            }),
        });

        const serviceLayer = UsageServiceLive.pipe(
          Layer.provide(
            Layer.mock(ServerSettingsService)({
              start: Effect.void,
              ready: Effect.void,
              getSettings: Effect.succeed(fixture.settings),
              updateSettings: () => Effect.succeed(fixture.settings),
              streamChanges: Stream.empty,
            }),
          ),
          Layer.provide(Layer.succeed(ServerConfig, fixture.config)),
          Layer.provide(Layer.succeed(UsageProjects, { resolve: noProjects })),
          Layer.provide(noCarriedSessions),
          Layer.provide(ratesHttpClientLayer),
          Layer.provide(countingFsLayer),
          Layer.provide(NodeServices.layer),
        );

        try {
          yield* Effect.gen(function* () {
            const usage = yield* UsageService;
            gate = yield* Deferred.make<void>();
            entered = yield* Deferred.make<void>();

            const baseInput = {
              sinceDay: UsageDay.make("2026-08-07"),
              untilDay: UsageDay.make("2026-08-07"),
              timeZone: "UTC",
            };

            // Two concurrent identical callers + one caller with `providers: []` (distinct key).
            const firstFiber = yield* usage.readSummary(baseInput).pipe(Effect.forkChild);
            const secondFiber = yield* usage.readSummary(baseInput).pipe(Effect.forkChild);
            const emptyProvidersSummary = yield* usage.readSummary({
              ...baseInput,
              providers: [],
            });
            expect(emptyProvidersSummary.sources).toEqual([]);

            yield* Deferred.await(entered);
            yield* Effect.yieldNow;
            // Interrupting the first waiter must not abort the shared scan for the second waiter.
            yield* Fiber.interrupt(firstFiber);
            yield* Deferred.succeed(gate, undefined);

            const secondSummary = yield* Fiber.join(secondFiber);
            expect(secondSummary.sinceDay).toBe("2026-08-07");
            expect(secondSummary.sources.length).toBeGreaterThan(0);
            expect(codexExistsChecks).toBe(1);
          }).pipe(Effect.provide(serviceLayer));
        } finally {
          yield* Effect.promise(() => NodeFSP.rm(fixture.root, { recursive: true, force: true }));
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does not spawn duplicate scans or leak work when all waiters cancel under aggressive cooperative yielding",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const codexSessionsRoot = NodePath.join(
          fixture.settings.providers.codex.homePath ?? "",
          "sessions",
        );
        let codexExistsChecks = 0;
        let interruptedWorkers = 0;
        const gate = yield* Deferred.make<void>();
        const entered = yield* Deferred.make<void>();
        const interrupted = yield* Deferred.make<void>();
        const realFs = yield* FileSystem.FileSystem;

        const countingFsLayer = Layer.succeed(FileSystem.FileSystem, {
          ...realFs,
          exists: (target) =>
            Effect.gen(function* () {
              if (target === codexSessionsRoot) {
                codexExistsChecks += 1;
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(gate).pipe(
                  Effect.onInterrupt(() =>
                    Effect.sync(() => {
                      interruptedWorkers += 1;
                    }).pipe(Effect.andThen(Deferred.succeed(interrupted, undefined))),
                  ),
                );
              }
              return yield* realFs.exists(target);
            }),
        });

        const serviceLayer = UsageServiceLive.pipe(
          Layer.provide(
            Layer.mock(ServerSettingsService)({
              start: Effect.void,
              ready: Effect.void,
              getSettings: Effect.succeed(fixture.settings),
              updateSettings: () => Effect.succeed(fixture.settings),
              streamChanges: Stream.empty,
            }),
          ),
          Layer.provide(Layer.succeed(ServerConfig, fixture.config)),
          Layer.provide(Layer.succeed(UsageProjects, { resolve: noProjects })),
          Layer.provide(noCarriedSessions),
          Layer.provide(ratesHttpClientLayer),
          Layer.provide(countingFsLayer),
          Layer.provide(NodeServices.layer),
        );

        try {
          yield* Effect.gen(function* () {
            const usage = yield* UsageService;
            const input = {
              sinceDay: UsageDay.make("2026-08-07"),
              untilDay: UsageDay.make("2026-08-07"),
              timeZone: "UTC",
            };

            const first = yield* usage.readSummary(input).pipe(Effect.forkChild);
            const second = yield* usage.readSummary(input).pipe(Effect.forkChild);
            yield* Deferred.await(entered);
            yield* Effect.yieldNow;

            yield* Fiber.interrupt(first);
            yield* Fiber.interrupt(second);
            yield* Deferred.await(interrupted);

            expect(codexExistsChecks).toBe(1);
            expect(interruptedWorkers).toBe(1);
          }).pipe(
            Effect.provide(serviceLayer),
            Effect.provideService(Scheduler.MaxOpsBeforeYield, 3),
          );
        } finally {
          yield* Effect.promise(() => NodeFSP.rm(fixture.root, { recursive: true, force: true }));
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
