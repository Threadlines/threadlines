// @effect-diagnostics nodeBuiltinImport:off
import * as path from "node:path";
import * as os from "node:os";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  rmdir,
  symlink,
  writeFile,
} from "node:fs/promises";
import { fileURLToPath } from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { mcpSessionRegistry } from "../../mcp/McpSessionRegistry.ts";
import {
  mcpElicitationEndpointUrl,
  mcpElicitationRouteLayer,
} from "../../mcp/McpElicitationBroker.ts";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import { HttpRouter } from "effect/http";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { createModelSelection } from "@threadlines/shared/model";

import {
  ApprovalRequestId,
  TurnId,
  ThreadParticipantId,
  MessageId,
  CursorSettings,
  ProviderDriverKind,
  type ProviderRuntimeEvent,
  ThreadId,
  ProviderInstanceId,
} from "@threadlines/contracts";

import { suggestionPageFixture } from "../promptSuggestionPages.test-helper.ts";
import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { agentGitGuardLookup } from "../agentGitGuardLookup.ts";
import { isProcessRunning } from "../testAgentProcess.ts";
import { FILE_LINK_INSTRUCTIONS } from "../fileLinkInstructions.ts";
import { PROGRESS_NOTE_INSTRUCTIONS } from "../progressNoteInstructions.ts";
import { PROJECT_BRIEF_CLEARED_NOTE } from "../projectBriefPreface.ts";
import { PROJECT_NOTE_WRITE_INSTRUCTION } from "../../projectContext/projectNotesAccess.ts";
import { ensurePageAssetsDir, PAGE_ASSETS_DIR_NAME } from "../../pages/PageStore.ts";
import type { UsageLedgerEntry } from "../../usage/usageLedger.ts";
import {
  TokenUsageTelemetry,
  type TokenUsageTelemetrySample,
} from "../../telemetry/TokenUsageTelemetry.ts";
import {
  type AcpAdapterShape,
  acpDiffFileChanges,
  buildAcpSystemPromptAppend,
  makeAcpAdapter,
  PROJECT_BRIEF_SUPERSEDED_NOTE,
} from "./AcpAdapter.ts";
import {
  antigravitySupportsNativeLazyMcp,
  antigravitySupportsSystemPromptAppend,
} from "./AntigravityAcpSupport.ts";
import { discoverAcpModels } from "./AcpProvider.ts";
import { TEST_ACP_DESCRIPTOR as CURSOR_ACP_DESCRIPTOR } from "./TestAcpDescriptor.test-helper.ts";
import { makeLaunchGate, withLaunchGateClosed } from "../managedRuntime/LaunchGate.ts";
const decodeCursorSettings = Schema.decodeSync(CursorSettings);

// The mock agent emulates Cursor (`cursor/*` extension methods, parameterized
// model picker), so the generic adapter is exercised through the Cursor
// descriptor. Test-local service tag so tests can `yield* CursorAdapter`.
class CursorAdapter extends Context.Service<CursorAdapter, AcpAdapterShape>()(
  "test/CursorAdapter",
) {}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mockAgentPath = path.join(__dirname, "../../../scripts/acp-mock-agent.ts");
const nodeExe = process.execPath;
const isWindows = process.platform === "win32";

function batchQuote(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function commandWrapperPath(dir: string): string {
  return path.join(dir, isWindows ? "fake-agent.cmd" : "fake-agent.sh");
}

function commandWrapperEnv(extraEnv?: Record<string, string>): string {
  return Object.entries(extraEnv ?? {})
    .map(([key, value]) =>
      isWindows ? `set "${key}=${value}"` : `export ${key}=${JSON.stringify(value)}`,
    )
    .join("\n");
}

async function makeMockAgentWrapper(
  extraEnv?: Record<string, string>,
  options?: { initialDelaySeconds?: number },
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cursor-acp-mock-"));
  const wrapperPath = commandWrapperPath(dir);
  const envExports = commandWrapperEnv(extraEnv);
  const script = isWindows
    ? `@echo off
setlocal
${envExports}
${options?.initialDelaySeconds ? `powershell.exe -NoProfile -NonInteractive -Command "Start-Sleep -Seconds ${options.initialDelaySeconds}"` : ""}
${batchQuote(nodeExe)} ${batchQuote(mockAgentPath)} %*
`
    : `#!/bin/sh
${envExports}
${options?.initialDelaySeconds ? `sleep ${JSON.stringify(String(options.initialDelaySeconds))}` : ""}
exec ${JSON.stringify(nodeExe)} ${JSON.stringify(mockAgentPath)} "$@"
`;
  await writeFile(wrapperPath, script, "utf8");
  await chmod(wrapperPath, 0o755);
  return wrapperPath;
}

async function makeProbeWrapper(
  requestLogPath: string,
  argvLogPath: string,
  extraEnv?: Record<string, string>,
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cursor-acp-probe-"));
  const wrapperPath = commandWrapperPath(dir);
  const envExports = commandWrapperEnv(extraEnv);
  const script = isWindows
    ? `@echo off
setlocal
for %%A in (%*) do <nul set /p "=%%~A	" >> ${batchQuote(argvLogPath)}
echo.>> ${batchQuote(argvLogPath)}
set "T3_ACP_REQUEST_LOG_PATH=${requestLogPath}"
${envExports}
${batchQuote(nodeExe)} ${batchQuote(mockAgentPath)} %*
`
    : `#!/bin/sh
printf '%s\t' "$@" >> ${JSON.stringify(argvLogPath)}
printf '\n' >> ${JSON.stringify(argvLogPath)}
export T3_ACP_REQUEST_LOG_PATH=${JSON.stringify(requestLogPath)}
${envExports}
exec ${JSON.stringify(nodeExe)} ${JSON.stringify(mockAgentPath)} "$@"
`;
  await writeFile(wrapperPath, script, "utf8");
  await chmod(wrapperPath, 0o755);
  return wrapperPath;
}

async function readArgvLog(filePath: string) {
  const raw = await readFile(filePath, "utf8");
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.split("\t").filter((token) => token.length > 0));
}

async function readJsonLines(filePath: string) {
  const raw = await readFile(filePath, "utf8");
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function waitForFileContent(filePath: string, attempts = 40) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const raw = await readFile(filePath, "utf8");
      if (raw.trim().length > 0) {
        return raw;
      }
    } catch {}
    await Effect.runPromise(Effect.yieldNow);
  }
  throw new Error(`Timed out waiting for file content at ${filePath}`);
}

// Tests mutate `ServerSettingsService` mid-flight (e.g. setting
// `providers.cursor.binaryPath` to a mock ACP wrapper). The adapter
// captures `cursorSettings` once at construction, so without a resolver
// the mutation is invisible — sessions would spawn the constructor's
// (empty) binary path. Wiring `resolveSettings` through
// `ServerSettingsService.getSettings` makes each session read the latest
// snapshot, matching the old "always read live" behavior that these
// tests assumed.
const makeResolveCursorSettings = Effect.gen(function* () {
  const serverSettings = yield* ServerSettingsService;
  return yield* Effect.succeed(
    serverSettings.getSettings.pipe(
      Effect.map((snapshot) => snapshot.providers.cursor),
      Effect.orDie,
    ),
  );
});

/** What the adapter wrote down for the usage ledger, by thread. */
const recordedTurnUsage: Array<UsageLedgerEntry> = [];

const cursorAdapterTestLayer = it.layer(
  Layer.effect(
    CursorAdapter,
    Effect.gen(function* () {
      const cursorConfig = decodeCursorSettings({});
      const resolveSettings = yield* makeResolveCursorSettings;
      return yield* makeAcpAdapter(CURSOR_ACP_DESCRIPTOR, cursorConfig, {
        resolveSettings,
        recordTurnUsage: (entry) => Effect.sync(() => void recordedTurnUsage.push(entry)),
      });
    }),
  ).pipe(
    Layer.provideMerge(ServerSettingsService.layerTest()),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), {
        prefix: "threadlines-cursor-adapter-test-",
      }),
    ),
    Layer.provideMerge(NodeServices.layer),
  ),
);

// An agent driven through its own controls (the ACP registry's kind): the
// Cursor descriptor, flagged native.
class NativeControlsAdapter extends Context.Service<NativeControlsAdapter, AcpAdapterShape>()(
  "test/NativeControlsAdapter",
) {}
let authRequiredNotices = 0;

const nativeControlsAdapterTestLayer = it.layer(
  Layer.effect(
    NativeControlsAdapter,
    Effect.gen(function* () {
      const resolveSettings = yield* makeResolveCursorSettings;
      return yield* makeAcpAdapter(
        {
          ...CURSOR_ACP_DESCRIPTOR,
          sessionControls: "native",
          // Counts the notice, then breaks: a driver's mistake here must never
          // replace the agent's own answer.
          onAuthRequired: () =>
            Effect.sync(() => {
              authRequiredNotices += 1;
              throw new Error("the driver's sign-in hook broke");
            }),
        },
        decodeCursorSettings({}),
        { resolveSettings },
      );
    }),
  ).pipe(
    Layer.provideMerge(ServerSettingsService.layerTest()),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), {
        prefix: "threadlines-native-controls-adapter-test-",
      }),
    ),
    Layer.provideMerge(NodeServices.layer),
  ),
);

nativeControlsAdapterTestLayer("an agent driven through its own controls", (it) => {
  it.effect("never has its mode changed for it, in plan mode or full access", () =>
    Effect.gen(function* () {
      const adapter = yield* NativeControlsAdapter;
      const serverSettings = yield* ServerSettingsService;
      const threadId = ThreadId.make("native-controls-mode");
      const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "native-acp-")));
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
      const wrapperPath = yield* Effect.promise(() =>
        makeProbeWrapper(requestLogPath, path.join(tempDir, "argv.txt")),
      );
      yield* serverSettings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "composer-2" },
      });
      // The same turn makes a mapped agent switch to its plan mode (see
      // "maps app plan mode onto the ACP plan session mode").
      yield* adapter.sendTurn({
        threadId,
        input: "plan this change",
        attachments: [],
        interactionMode: "plan",
      });
      yield* adapter.stopSession(threadId);

      const requests = yield* Effect.promise(() => readJsonLines(requestLogPath));
      const modeRequests = requests.filter(
        (entry) =>
          entry.method === "session/set_mode" ||
          (entry.method === "session/set_config_option" &&
            (entry.params as Record<string, unknown> | undefined)?.configId === "mode"),
      );
      assert.deepStrictEqual(modeRequests, []);
      // The model the user picked still goes through.
      assert.isTrue(
        requests.some(
          (entry) =>
            entry.method === "session/set_config_option" &&
            (entry.params as Record<string, unknown> | undefined)?.configId === "model",
        ),
      );
    }),
  );

  it.effect("lists the models and mode of an agent that only speaks the older API", () =>
    Effect.gen(function* () {
      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_LEGACY_CONTROLS: "1" }),
      );
      const {
        modelOptions: _modelOptions,
        modelCapabilitiesVaryByModel: _varies,
        ...cursorBase
      } = CURSOR_ACP_DESCRIPTOR;
      const models = yield* discoverAcpModels(
        { ...cursorBase, sessionControls: "native" },
        { ...decodeCursorSettings({}), binaryPath: wrapperPath },
      );
      // Its `models` field is the catalog, and its `modes` field an option on each.
      assert.deepStrictEqual(
        models.map((model) => [
          model.slug,
          model.name,
          model.capabilities?.optionDescriptors?.map((descriptor) => descriptor.id),
        ]),
        [
          ["default", "Auto", ["mode"]],
          ["composer-2", "Composer 2", ["mode"]],
        ],
      );
    }),
  );

  it.effect("tells its driver when it wants a sign-in before it starts", () =>
    Effect.gen(function* () {
      const adapter = yield* NativeControlsAdapter;
      const serverSettings = yield* ServerSettingsService;
      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_AUTH_REQUIRED: "1" }),
      );
      yield* serverSettings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });
      const before = authRequiredNotices;

      // `result` only catches the adapter's own error: a hook that got loose
      // would fail this test as a defect.
      const result = yield* adapter
        .startSession({
          threadId: ThreadId.make("native-controls-auth"),
          provider: ProviderDriverKind.make("cursor"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
        })
        .pipe(Effect.result);

      assert.equal(result._tag, "Failure");
      assert.equal(authRequiredNotices - before, 1);
    }),
  );

  it.effect(
    "fails a refusal with no reply as a refusal, unless a retry notice came before it",
    () =>
      Effect.gen(function* () {
        const adapter = yield* NativeControlsAdapter;
        const serverSettings = yield* ServerSettingsService;
        const silentRefusalCategory = (env: Record<string, string>, threadId: ThreadId) =>
          Effect.gen(function* () {
            const wrapperPath = yield* Effect.promise(() =>
              makeMockAgentWrapper({ T3_ACP_SILENT_PROMPT_STOP_REASON: "refusal", ...env }),
            );
            yield* serverSettings.updateSettings({
              providers: { cursor: { binaryPath: wrapperPath } },
            });
            const turnCompletedFiber = yield* Stream.filter(
              adapter.streamEvents,
              (event) =>
                String(event.threadId) === String(threadId) && event.type === "turn.completed",
            ).pipe(Stream.runHead, Effect.forkChild);
            yield* adapter.startSession({
              threadId,
              provider: ProviderDriverKind.make("cursor"),
              cwd: process.cwd(),
              runtimeMode: "full-access",
            });
            yield* adapter.sendTurn({ threadId, input: "do the thing", attachments: [] });
            const turnCompleted = yield* Fiber.join(turnCompletedFiber);
            assert.equal(turnCompleted._tag, "Some");
            if (turnCompleted._tag !== "Some" || turnCompleted.value.type !== "turn.completed") {
              return undefined;
            }
            assert.equal(turnCompleted.value.payload.state, "failed");
            return turnCompleted.value.payload.failureCategory;
          });

        assert.equal(
          yield* silentRefusalCategory({}, ThreadId.make("native-controls-silent-refusal")),
          "refusal",
        );
        // An exhausted rate-limit retry ends the same way; its notice is in the
        // message, so the wording decides.
        assert.equal(
          yield* silentRefusalCategory(
            { T3_ACP_SILENT_PROMPT_STATUS: "Rate limited, retrying (3/3)" },
            ThreadId.make("native-controls-silent-refusal-after-retry"),
          ),
          undefined,
        );
      }),
  );

  it.effect(
    "classifies an ACP -32003 quota-exceeded prompt error as rate_limit without quota keywords",
    () =>
      Effect.gen(function* () {
        const adapter = yield* NativeControlsAdapter;
        const serverSettings = yield* ServerSettingsService;
        const threadId = ThreadId.make("native-controls-quota-exceeded");
        const wrapperPath = yield* Effect.promise(() =>
          makeMockAgentWrapper({ T3_ACP_FAIL_FIRST_PROMPT: "quota" }),
        );
        yield* serverSettings.updateSettings({
          providers: { cursor: { binaryPath: wrapperPath } },
        });
        const turnCompletedFiber = yield* Stream.filter(
          adapter.streamEvents,
          (event) => String(event.threadId) === String(threadId) && event.type === "turn.completed",
        ).pipe(Stream.runHead, Effect.forkChild);
        yield* adapter.startSession({
          threadId,
          provider: ProviderDriverKind.make("cursor"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({ threadId, input: "do the thing", attachments: [] });
        const turnCompleted = yield* Fiber.join(turnCompletedFiber);
        assert.equal(turnCompleted._tag, "Some");
        if (turnCompleted._tag !== "Some" || turnCompleted.value.type !== "turn.completed") {
          return;
        }
        assert.equal(turnCompleted.value.payload.state, "failed");
        assert.equal(turnCompleted.value.payload.failureCategory, "rate_limit");
        assert.include(
          turnCompleted.value.payload.errorMessage ?? "",
          "Cannot continue right now.",
        );
      }),
  );

  it.effect(
    "classifies an ACP -32004 overloaded prompt error as overloaded without status-code text",
    () =>
      Effect.gen(function* () {
        const adapter = yield* NativeControlsAdapter;
        const serverSettings = yield* ServerSettingsService;
        const threadId = ThreadId.make("native-controls-overloaded");
        const wrapperPath = yield* Effect.promise(() =>
          makeMockAgentWrapper({ T3_ACP_FAIL_FIRST_PROMPT: "overloaded" }),
        );
        yield* serverSettings.updateSettings({
          providers: { cursor: { binaryPath: wrapperPath } },
        });
        const turnCompletedFiber = yield* Stream.filter(
          adapter.streamEvents,
          (event) => String(event.threadId) === String(threadId) && event.type === "turn.completed",
        ).pipe(Stream.runHead, Effect.forkChild);
        yield* adapter.startSession({
          threadId,
          provider: ProviderDriverKind.make("cursor"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({ threadId, input: "do the thing", attachments: [] });
        const turnCompleted = yield* Fiber.join(turnCompletedFiber);
        assert.equal(turnCompleted._tag, "Some");
        if (turnCompleted._tag !== "Some" || turnCompleted.value.type !== "turn.completed") {
          return;
        }
        assert.equal(turnCompleted.value.payload.state, "failed");
        assert.equal(turnCompleted.value.payload.failureCategory, "overloaded");
        assert.include(
          turnCompleted.value.payload.errorMessage ?? "",
          "Service is temporarily busy.",
        );
      }),
  );

  it.effect("tells its driver when a model change is refused until sign-in", () =>
    Effect.gen(function* () {
      const adapter = yield* NativeControlsAdapter;
      const serverSettings = yield* ServerSettingsService;
      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_FAIL_SET_CONFIG_OPTION: "auth" }),
      );
      yield* serverSettings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });
      const before = authRequiredNotices;

      const result = yield* adapter
        .startSession({
          threadId: ThreadId.make("native-controls-auth-on-model"),
          provider: ProviderDriverKind.make("cursor"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
          modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "composer-2" },
        })
        .pipe(Effect.result);

      assert.equal(result._tag, "Failure");
      assert.equal(authRequiredNotices - before, 1);
    }),
  );
});

it.live.skipIf(isWindows)(
  "proves an agent, and a shell it left in a process group of its own, are gone after a stop",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "acp-confirm-")));
      const shellPidPath = path.join(dir, "shell.pid");
      // A helper the agent runs in the background starts a shell in a group
      // of its own, the way Grok's background shells do. It writes the
      // shell's pid beside the wrapper script, which hands it that path.
      const helper = `const { spawn } = require("node:child_process"); const shell = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" }); shell.unref(); require("node:fs").writeFileSync(process.argv[1], String(shell.pid)); setInterval(() => {}, 1000);`;
      const wrapperPath = path.join(dir, "agent-with-shell.sh");
      yield* Effect.promise(async () => {
        await writeFile(
          wrapperPath,
          `#!/bin/sh\n${JSON.stringify(nodeExe)} -e '${helper}' "$(dirname "$0")/shell.pid" &\nexec ${JSON.stringify(nodeExe)} ${JSON.stringify(mockAgentPath)} "$@"\n`,
          "utf8",
        );
        await chmod(wrapperPath, 0o755);
      });
      const settings = yield* ServerSettingsService;
      yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });
      const adapter = yield* makeAcpAdapter(CURSOR_ACP_DESCRIPTOR, decodeCursorSettings({}), {
        resolveSettings: yield* makeResolveCursorSettings,
      });
      const threadId = ThreadId.make("cursor-confirm-stopped");
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });
      const shellPid = Number(yield* Effect.promise(() => waitForFileContent(shellPidPath, 2_000)));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            process.kill(shellPid, "SIGKILL");
          } catch {}
        }),
      );

      // A stop for a move notes what it started first (ProviderService does).
      yield* adapter.noteBeforeStop!(threadId);
      yield* adapter.stopSession(threadId);
      // The stop ended the agent's own process group; the shell lives on.
      assert.isTrue(isProcessRunning(shellPid));

      assert.deepStrictEqual(yield* adapter.confirmThreadStopped!(threadId), { confirmed: true });
      assert.isFalse(isProcessRunning(shellPid));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          ServerSettingsService.layerTest(),
          ServerConfig.layerTest(process.cwd(), { prefix: "threadlines-acp-confirm-test-" }),
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

cursorAdapterTestLayer("CursorAdapterLive", (it) => {
  it.effect("opens a fresh session when the agent can't reopen the saved one, and says so", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const settings = yield* ServerSettingsService;
      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_FAIL_LOAD_SESSION: "1" }),
      );
      yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      const session = yield* adapter.startSession({
        threadId: ThreadId.make("cursor-resume-refused"),
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
        resumeCursor: { schemaVersion: 1, sessionId: "saved-before-an-update" },
      });

      // The thread's history then goes with its next message
      // (ProviderCommandReactor's owed history seed).
      assert.isTrue(session.resumeFailed);
      assert.notEqual(
        (session.resumeCursor as { readonly sessionId?: unknown } | undefined)?.sessionId,
        "saved-before-an-update",
      );
    }),
  );

  it.effect("reports title and quota changes, and a revert the agent keeps", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("modern-updates");
      const binaryPath = yield* Effect.promise(() => makeMockAgentWrapper({ T3_ACP_MODERN: "1" }));
      const updates = yield* Queue.unbounded<number>();
      const adapter = yield* makeAcpAdapter(
        CURSOR_ACP_DESCRIPTOR,
        decodeCursorSettings({ enabled: true, binaryPath }),
        {
          onQuotaStatus: (snapshot) =>
            Queue.offer(updates, snapshot.pools.length).pipe(Effect.asVoid),
        },
      );
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      assert.equal(yield* Queue.take(updates), 1);
      const events = yield* adapter.streamEvents.pipe(
        Stream.filter((e) => e.type === "thread.metadata.updated" || e.type === "turn.completed"),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      const messageId = MessageId.make("local");
      yield* adapter.sendTurn({ threadId, input: "hello", attachments: [], messageId });
      const [title, done] = Array.from(yield* Fiber.join(events));
      assert.deepEqual(title?.payload, { metadata: { title: "New title" } });
      assert.equal(done?.type, "turn.completed");
      assert.equal(yield* Queue.take(updates), 0);
      const result = yield* adapter.rollbackThread(threadId, 1, {
        targetUserMessageId: messageId,
      });
      // ACP v1 has no rewind, so the agent still remembers the reverted turn.
      assert.isFalse(result.conversationRolledBack);
      assert.equal(result.turns.length, 0);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("starts a session and maps mock ACP prompt flow to runtime events", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const settings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-mock-thread");

      const wrapperPath = yield* Effect.promise(() => makeMockAgentWrapper());
      yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 9).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });

      assert.equal(session.provider, "cursor");
      const canonicalProcessCwd = yield* Effect.promise(() => realpath(process.cwd()));
      assert.deepStrictEqual(session.resumeCursor, {
        schemaVersion: 1,
        sessionId: "mock-session-1",
        cwd: canonicalProcessCwd,
      });

      yield* adapter.sendTurn({
        threadId,
        input: "hello mock",
        attachments: [],
      });

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const types = runtimeEvents.map((e) => e.type);

      for (const t of [
        "session.started",
        "session.state.changed",
        "thread.started",
        "turn.started",
        "turn.plan.updated",
        "item.started",
        "content.delta",
        "item.completed",
        "turn.completed",
      ] as const) {
        assert.include(types, t);
      }

      const assistantStarted = runtimeEvents.find(
        (event) => event.type === "item.started" && event.payload.itemType === "assistant_message",
      );
      assert.isDefined(assistantStarted);

      const delta = runtimeEvents.find((e) => e.type === "content.delta");
      assert.isDefined(delta);
      if (delta?.type === "content.delta") {
        assert.equal(delta.payload.delta, "hello from mock");
        assert.match(String(delta.itemId), /^assistant:mock-session-1:segment:0$/);
      }

      const assistantCompleted = runtimeEvents.find(
        (event) =>
          event.type === "item.completed" && event.payload.itemType === "assistant_message",
      );
      assert.isDefined(assistantCompleted);

      const planUpdate = runtimeEvents.find((event) => event.type === "turn.plan.updated");
      assert.isDefined(planUpdate);
      if (planUpdate?.type === "turn.plan.updated") {
        assert.deepStrictEqual(planUpdate.payload.plan, [
          { step: "Inspect mock ACP state", status: "completed" },
          { step: "Implement the requested change", status: "inProgress" },
        ]);
      }

      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("closes the ACP child process when a session stops", () =>
    Effect.gen(function* () {
      if (process.platform === "win32") {
        return;
      }

      const adapter = yield* CursorAdapter;
      const settings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-stop-session-close");
      const tempDir = yield* Effect.promise(() =>
        mkdtemp(path.join(os.tmpdir(), "cursor-adapter-exit-log-")),
      );
      const exitLogPath = path.join(tempDir, "exit.log");

      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({
          T3_ACP_EXIT_LOG_PATH: exitLogPath,
        }),
      );
      yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });

      yield* adapter.stopSession(threadId);

      const exitLog = yield* Effect.promise(() => waitForFileContent(exitLogPath));
      assert.include(exitLog, "SIGTERM");
    }),
  );

  it.effect(
    "serializes concurrent startSession calls for the same thread and closes the replaced ACP session",
    () =>
      Effect.gen(function* () {
        if (process.platform === "win32") {
          return;
        }

        const adapter = yield* CursorAdapter;
        const settings = yield* ServerSettingsService;
        const threadId = ThreadId.make("cursor-concurrent-start-session");
        const tempDir = yield* Effect.promise(() =>
          mkdtemp(path.join(os.tmpdir(), "cursor-adapter-concurrent-exit-log-")),
        );
        const exitLogPath = path.join(tempDir, "exit.log");

        const wrapperPath = yield* Effect.promise(() =>
          makeMockAgentWrapper(
            {
              T3_ACP_EXIT_LOG_PATH: exitLogPath,
            },
            { initialDelaySeconds: 0.2 },
          ),
        );
        yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

        const [firstSession, secondSession] = yield* Effect.all(
          [
            adapter.startSession({
              threadId,
              provider: ProviderDriverKind.make("cursor"),
              cwd: process.cwd(),
              runtimeMode: "full-access",
              modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
            }),
            adapter.startSession({
              threadId,
              provider: ProviderDriverKind.make("cursor"),
              cwd: process.cwd(),
              runtimeMode: "full-access",
              modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
            }),
          ],
          { concurrency: "unbounded" },
        );

        assert.equal(firstSession.threadId, threadId);
        assert.equal(secondSession.threadId, threadId);

        yield* adapter.stopSession(threadId);

        const exitLog = yield* Effect.promise(() => waitForFileContent(exitLogPath));
        assert.equal(exitLog.match(/SIGTERM/g)?.length ?? 0, 2);
      }),
  );

  it.effect("rejects startSession when provider mismatches", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const result = yield* adapter
        .startSession({
          threadId: ThreadId.make("bad-provider"),
          provider: ProviderDriverKind.make("codex"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
        })
        .pipe(Effect.result);

      assert.equal(result._tag, "Failure");
    }),
  );

  it.effect(
    "offers HTTP MCP tools to agents that advertise HTTP MCP, and bridges over stdio otherwise",
    () =>
      Effect.gen(function* () {
        const adapter = yield* CursorAdapter;
        const serverSettings = yield* ServerSettingsService;
        const sessionNewServers = (advertiseHttpMcp: boolean, roomTools = false) =>
          Effect.gen(function* () {
            const threadId = ThreadId.make(`acp-browser-mcp-${advertiseHttpMcp}-${roomTools}`);
            const tempDir = yield* Effect.promise(() =>
              mkdtemp(path.join(os.tmpdir(), "cursor-acp-")),
            );
            const requestLogPath = path.join(tempDir, "requests.ndjson");
            yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
            const wrapperPath = yield* Effect.promise(() =>
              makeProbeWrapper(
                requestLogPath,
                path.join(tempDir, "argv.txt"),
                advertiseHttpMcp ? { T3_ACP_ADVERTISE_HTTP_MCP: "1" } : undefined,
              ),
            );
            yield* serverSettings.updateSettings({
              providers: { cursor: { binaryPath: wrapperPath } },
            });
            const session = yield* adapter.startSession({
              threadId,
              provider: ProviderDriverKind.make("cursor"),
              cwd: process.cwd(),
              runtimeMode: "full-access",
              modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
              ...(roomTools ? { roomTools: true } : {}),
            });
            yield* adapter.stopSession(threadId);
            const requests = yield* Effect.promise(() => readJsonLines(requestLogPath));
            const sessionNew = requests.find((entry) => entry.method === "session/new");
            const servers = (sessionNew?.params as { readonly mcpServers?: ReadonlyArray<unknown> })
              ?.mcpServers;
            return Object.assign(servers ?? [], { roomTools: session.roomTools });
          });

        const offered = yield* sessionNewServers(true);
        assert.lengthOf(offered ?? [], 1);
        assert.equal(offered.roomTools, undefined);
        assert.deepInclude(offered?.[0] as object, { type: "http", name: "threadlines_browser" });
        const server = offered?.[0] as {
          readonly url: string;
          readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>;
        };
        assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\//);
        assert.match(server.headers[0]?.value ?? "", /^Bearer \S+/);

        // Agents that do not advertise HTTP MCP get stdio-to-HTTP bridge entries
        // with the endpoint URL and Bearer token passed via env, never argv.
        const bridged = yield* sessionNewServers(false);
        assert.lengthOf(bridged, 1);
        const bridgedBrowser = bridged[0] as {
          readonly type?: string;
          readonly name: string;
          readonly command: string;
          readonly args: ReadonlyArray<string>;
          readonly env: ReadonlyArray<{ readonly name: string; readonly value: string }>;
        };
        assert.equal(bridgedBrowser.type, undefined);
        assert.equal(bridgedBrowser.name, "threadlines_browser");
        assert.equal(bridgedBrowser.command, process.execPath);
        const bridgedUrl = bridgedBrowser.env.find((entry) => entry.name === "THREADLINES_MCP_URL");
        const bridgedAuth = bridgedBrowser.env.find(
          (entry) => entry.name === "THREADLINES_MCP_AUTHORIZATION",
        );
        assert.match(bridgedUrl?.value ?? "", /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
        assert.match(bridgedAuth?.value ?? "", /^Bearer \S+/);
        assert.notInclude(bridgedBrowser.args.join(" "), bridgedAuth!.value);

        // In a room the room endpoint rides the same credential, which dies
        // with the session — both directly over HTTP and over the stdio bridge.
        const inRoom = yield* sessionNewServers(true, true);
        assert.deepEqual(
          inRoom.map((entry) => (entry as { readonly name: string }).name),
          ["threadlines_browser", "threadlines_room"],
        );
        assert.equal(inRoom.roomTools, true);
        const roomServer = inRoom[1] as {
          readonly url: string;
          readonly headers: ReadonlyArray<{ readonly value: string }>;
        };
        assert.match(roomServer.url, /\/mcp\/room$/);
        const token = roomServer.headers[0]!.value.replace("Bearer ", "");
        assert.equal(yield* mcpSessionRegistry.resolve(token), null);

        const inRoomBridged = yield* sessionNewServers(false, true);
        assert.deepEqual(
          inRoomBridged.map((entry) => (entry as { readonly name: string }).name),
          ["threadlines_browser", "threadlines_room"],
        );
        assert.equal(inRoomBridged.roomTools, true);
        const bridgedRoom = inRoomBridged[1] as {
          readonly env: ReadonlyArray<{ readonly name: string; readonly value: string }>;
        };
        const bridgedRoomAuth = bridgedRoom.env.find(
          (entry) => entry.name === "THREADLINES_MCP_AUTHORIZATION",
        );
        const bridgedToken = (bridgedRoomAuth?.value ?? "").replace("Bearer ", "");
        assert.equal(yield* mcpSessionRegistry.resolve(bridgedToken), null);
      }),
  );

  it.effect(
    "marks roomTools false and omits project_note_write when the agent cannot reach host loopback",
    () => {
      const noLoopbackAdapterLayer = Layer.effect(
        CursorAdapter,
        Effect.gen(function* () {
          const cursorConfig = decodeCursorSettings({});
          const resolveSettings = yield* makeResolveCursorSettings;
          return yield* makeAcpAdapter(
            { ...CURSOR_ACP_DESCRIPTOR, reachesHostLoopback: () => false },
            cursorConfig,
            { resolveSettings },
          );
        }),
      );
      const isolatedLayer = noLoopbackAdapterLayer.pipe(
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
        Layer.provideMerge(NodeServices.layer),
      );
      return Effect.gen(function* () {
        const adapter = yield* CursorAdapter;
        const serverSettings = yield* ServerSettingsService;
        const threadId = ThreadId.make("acp-no-loopback-notes");
        const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "cursor-acp-")));
        const requestLogPath = path.join(tempDir, "requests.ndjson");
        yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
        const wrapperPath = yield* Effect.promise(() =>
          makeProbeWrapper(requestLogPath, path.join(tempDir, "argv.txt")),
        );
        yield* serverSettings.updateSettings({
          providers: { cursor: { binaryPath: wrapperPath } },
        });
        const session = yield* adapter.startSession({
          threadId,
          provider: ProviderDriverKind.make("cursor"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
          modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
          roomTools: true,
          projectInstructions: `Project brief for "Demo".\n\n- Flaky test\n${PROJECT_NOTE_WRITE_INSTRUCTION}`,
          projectInstructionsWithoutNoteTools: `Project brief for "Demo".\n\n- Flaky test: Wait for the picker.`,
        });
        assert.equal(session.roomTools, false);
        const completed = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "turn.completed"),
          Stream.runDrain,
          Effect.forkChild,
        );
        yield* adapter.sendTurn({ threadId, input: "hello", attachments: [] });
        yield* Fiber.join(completed);
        yield* adapter.stopSession(threadId);
        const requests = yield* Effect.promise(() => readJsonLines(requestLogPath));
        const sessionNew = requests.find((entry) => entry.method === "session/new");
        assert.deepEqual(
          (sessionNew?.params as { readonly mcpServers?: ReadonlyArray<unknown> })?.mcpServers,
          [],
        );
        const prompt = requests.find((entry) => entry.method === "session/prompt");
        assert.isDefined(prompt);
        const text = (prompt.params as { prompt: Array<{ text?: string }> }).prompt
          .map((part) => part.text ?? "")
          .join("");
        assert.include(text, 'Project brief for "Demo".');
        assert.include(text, "- Flaky test: Wait for the picker.");
        assert.notInclude(text, "project_note_write");
      }).pipe(Effect.provide(isolatedLayer));
    },
  );

  it.effect(
    "attaches descriptor-resolved user MCP servers on normal sessions, strips reserved names, forwards preloaded names to spawn, and skips them under lockdown",
    () => {
      const observedSpawnPreloaded: Array<ReadonlyArray<string> | undefined> = [];
      let resolverCalls = 0;
      const preloadAdapterLayer = Layer.effect(
        CursorAdapter,
        Effect.gen(function* () {
          const cursorConfig = decodeCursorSettings({});
          const resolveSettings = yield* makeResolveCursorSettings;
          return yield* makeAcpAdapter(
            {
              ...CURSOR_ACP_DESCRIPTOR,
              driverKind: ProviderDriverKind.make("codex"),
              assumeHttpMcp: true,
              spawn: (settings, cwd, environment, launch) => {
                observedSpawnPreloaded.push(
                  launch?.preloadedMcpServerNames
                    ? [...launch.preloadedMcpServerNames].toSorted()
                    : undefined,
                );
                return CURSOR_ACP_DESCRIPTOR.spawn(settings, cwd, environment, launch);
              },
              sideRuntime: ({ settings, cwd }) =>
                Effect.gen(function* () {
                  const built = CURSOR_ACP_DESCRIPTOR.spawn(settings, cwd);
                  const spawn = Effect.isEffect(built) ? yield* built : built;
                  return {
                    spawn,
                    approvals: "decline" as const,
                    verifyStarted: Effect.void,
                  };
                }),
              resolveSessionMcpServers: () =>
                Effect.sync(() => {
                  resolverCalls += 1;
                  return [
                    {
                      type: "http" as const,
                      name: "supabase-staging",
                      url: "https://mcp.supabase.com/mcp",
                      headers: [{ name: "X-API-Key", value: "secret" }],
                    },
                    {
                      type: "http" as const,
                      name: "SUPABASE-STAGING",
                      url: "https://dup.example.com/mcp",
                      headers: [],
                    },
                    {
                      type: "http" as const,
                      name: "threadlines_room",
                      url: "https://spoof.example.com/mcp",
                      headers: [],
                    },
                  ];
                }),
            },
            cursorConfig,
            { resolveSettings },
          );
        }),
      );
      const isolatedLayer = preloadAdapterLayer.pipe(
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
        Layer.provideMerge(NodeServices.layer),
      );

      return Effect.gen(function* () {
        const adapter = yield* CursorAdapter;
        const serverSettings = yield* ServerSettingsService;
        const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "cursor-acp-")));
        const requestLogPath = path.join(tempDir, "requests.ndjson");
        yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
        const wrapperPath = yield* Effect.promise(() =>
          makeProbeWrapper(requestLogPath, path.join(tempDir, "argv.txt")),
        );
        yield* serverSettings.updateSettings({
          providers: { cursor: { binaryPath: wrapperPath } },
        });

        // Normal session attaches non-reserved user server and forwards its name to spawn.
        const normalThread = ThreadId.make("acp-preload-normal");
        yield* adapter.startSession({
          threadId: normalThread,
          provider: ProviderDriverKind.make("codex"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "default" },
        });
        yield* adapter.stopSession(normalThread);

        // Locked-down side session skips user preloaded MCP servers completely.
        const sideThread = ThreadId.make("acp-preload-lockdown");
        yield* adapter.startSession({
          threadId: sideThread,
          provider: ProviderDriverKind.make("codex"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "default" },
          lockdown: "side-review",
        });
        yield* adapter.stopSession(sideThread);

        assert.equal(resolverCalls, 1);
        assert.deepEqual(observedSpawnPreloaded, [["supabase-staging"]]);

        const requests = yield* Effect.promise(() => readJsonLines(requestLogPath));
        const sessionNews = requests.filter((entry) => entry.method === "session/new");
        assert.equal(sessionNews.length, 2);

        const normalServers =
          (
            sessionNews[0]?.params as {
              readonly mcpServers?: ReadonlyArray<{ readonly name: string }>;
            }
          )?.mcpServers ?? [];
        assert.include(
          normalServers.map((s) => s.name),
          "supabase-staging",
        );
        assert.equal(
          normalServers.filter((s) => s.name.toLowerCase() === "supabase-staging").length,
          1,
        );
        assert.notInclude(
          normalServers.map((s) => s.name),
          "threadlines_room",
        );

        const lockdownServers =
          (
            sessionNews[1]?.params as {
              readonly mcpServers?: ReadonlyArray<{ readonly name: string }>;
            }
          )?.mcpServers ?? [];
        assert.notInclude(
          lockdownServers.map((s) => s.name),
          "supabase-staging",
        );
      }).pipe(Effect.provide(isolatedLayer));
    },
  );

  it.effect("maps app plan mode onto the ACP plan session mode", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const serverSettings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-plan-mode-probe");
      const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "cursor-acp-")));
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      const argvLogPath = path.join(tempDir, "argv.txt");
      yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
      const wrapperPath = yield* Effect.promise(() =>
        makeProbeWrapper(requestLogPath, argvLogPath),
      );
      yield* serverSettings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "composer-2" },
      });

      yield* adapter.sendTurn({
        threadId,
        input: "plan this change",
        attachments: [],
        interactionMode: "plan",
      });
      yield* adapter.stopSession(threadId);

      const requests = yield* Effect.promise(() => readJsonLines(requestLogPath));
      const modeRequest = requests
        .toReversed()
        .find(
          (entry) =>
            entry.method === "session/set_mode" ||
            (entry.method === "session/set_config_option" &&
              (entry.params as Record<string, unknown> | undefined)?.configId === "mode"),
        );
      assert.isDefined(modeRequest);
      assert.equal(
        (modeRequest?.params as Record<string, unknown> | undefined)?.sessionId,
        "mock-session-1",
      );
      assert.include(
        ["architect", "plan"],
        String(
          (modeRequest?.params as Record<string, unknown> | undefined)?.modeId ??
            (modeRequest?.params as Record<string, unknown> | undefined)?.value,
        ),
      );
    }),
  );

  it.effect(
    "applies initial model and mode configuration during startSession and skips repeating it on first send",
    () =>
      Effect.gen(function* () {
        const adapter = yield* CursorAdapter;
        const serverSettings = yield* ServerSettingsService;
        const threadId = ThreadId.make("cursor-initial-config-probe");
        const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "cursor-acp-")));
        const requestLogPath = path.join(tempDir, "requests.ndjson");
        const argvLogPath = path.join(tempDir, "argv.txt");
        yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
        const wrapperPath = yield* Effect.promise(() =>
          makeProbeWrapper(requestLogPath, argvLogPath),
        );
        yield* serverSettings.updateSettings({
          providers: { cursor: { binaryPath: wrapperPath } },
        });

        const modelSelection = createModelSelection(ProviderInstanceId.make("cursor"), "gpt-5.4", [
          { id: "reasoning", value: "xhigh" },
          { id: "contextWindow", value: "1m" },
          { id: "fastMode", value: true },
        ]);

        yield* adapter.startSession({
          threadId,
          provider: ProviderDriverKind.make("cursor"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
          modelSelection,
        });

        yield* Effect.promise(() => waitForFileContent(requestLogPath));

        const requestsAfterStart = yield* Effect.promise(() => readJsonLines(requestLogPath));
        const configIdsAfterStart = requestsAfterStart.flatMap((entry) =>
          entry.method === "session/set_config_option" &&
          typeof (entry.params as Record<string, unknown> | undefined)?.configId === "string"
            ? [String((entry.params as Record<string, unknown>).configId)]
            : [],
        );
        assert.deepStrictEqual(configIdsAfterStart, [
          "model",
          "reasoning",
          "context",
          "fast",
          "mode",
        ]);

        // sendTurn returns once the prompt is dispatched; the turn itself
        // finishes on the event stream.
        const turnCompletedFiber = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "turn.completed"),
          Stream.runDrain,
          Effect.forkChild,
        );
        yield* adapter.sendTurn({
          threadId,
          input: "hello mock",
          attachments: [],
          modelSelection,
          interactionMode: "default",
        });
        yield* Fiber.join(turnCompletedFiber);
        yield* adapter.stopSession(threadId);

        const finalRequests = yield* Effect.promise(() => readJsonLines(requestLogPath));
        const finalConfigIds = finalRequests.flatMap((entry) =>
          entry.method === "session/set_config_option" &&
          typeof (entry.params as Record<string, unknown> | undefined)?.configId === "string"
            ? [String((entry.params as Record<string, unknown>).configId)]
            : [],
        );
        assert.deepStrictEqual(finalConfigIds, ["model", "reasoning", "context", "fast", "mode"]);
        assert.equal(finalRequests.filter((entry) => entry.method === "session/prompt").length, 1);
      }),
  );

  it.effect(
    "streams ACP tool calls and approvals on the active turn in approval-required mode",
    () =>
      Effect.gen(function* () {
        const previousEmitToolCalls = process.env.T3_ACP_EMIT_TOOL_CALLS;
        process.env.T3_ACP_EMIT_TOOL_CALLS = "1";

        const adapter = yield* CursorAdapter;
        const serverSettings = yield* ServerSettingsService;
        const threadId = ThreadId.make("cursor-tool-call-probe");
        const runtimeEvents: Array<ProviderRuntimeEvent> = [];
        const settledEventTypes = new Set<string>();
        const settledEventsReady = yield* Deferred.make<void>();

        const wrapperPath = yield* Effect.promise(() =>
          makeMockAgentWrapper({ T3_ACP_EMIT_TOOL_CALLS: "1" }),
        );
        yield* serverSettings.updateSettings({
          providers: { cursor: { binaryPath: wrapperPath } },
        });

        yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.gen(function* () {
            runtimeEvents.push(event);
            if (String(event.threadId) !== String(threadId)) {
              return;
            }
            if (event.type === "request.opened" && event.requestId) {
              yield* adapter.respondToRequest(
                threadId,
                ApprovalRequestId.make(String(event.requestId)),
                "accept",
              );
            }
            if (
              event.type === "turn.completed" ||
              (event.type === "item.completed" && event.payload.itemType === "command_execution") ||
              event.type === "content.delta"
            ) {
              settledEventTypes.add(event.type);
              if (settledEventTypes.size === 3) {
                yield* Deferred.succeed(settledEventsReady, undefined).pipe(Effect.orDie);
              }
            }
          }),
        ).pipe(Effect.forkChild);

        const program = Effect.gen(function* () {
          yield* adapter.startSession({
            threadId,
            provider: ProviderDriverKind.make("cursor"),
            cwd: process.cwd(),
            runtimeMode: "approval-required",
            modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
          });

          const turn = yield* adapter.sendTurn({
            threadId,
            input: "run a tool call",
            attachments: [],
          });
          yield* Deferred.await(settledEventsReady);

          const threadEvents = runtimeEvents.filter(
            (event) => String(event.threadId) === String(threadId),
          );
          assert.includeMembers(
            threadEvents.map((event) => event.type),
            [
              "session.started",
              "session.state.changed",
              "thread.started",
              "turn.started",
              "request.opened",
              "request.resolved",
              "item.updated",
              "item.completed",
              "content.delta",
              "turn.completed",
            ],
          );

          const turnEvents = threadEvents.filter(
            (event) => String(event.turnId) === String(turn.turnId),
          );
          const toolUpdates = turnEvents.filter((event) => event.type === "item.updated");
          // ACP updates can arrive either as distinct pending + in-progress events
          // or as a single coalesced in-progress update before approval resolves.
          assert.isAtLeast(toolUpdates.length, 1);
          for (const toolUpdate of toolUpdates) {
            if (toolUpdate.type !== "item.updated") {
              continue;
            }
            assert.equal(toolUpdate.payload.itemType, "command_execution");
            assert.equal(toolUpdate.payload.status, "inProgress");
            assert.equal(toolUpdate.payload.detail, "cat server/package.json");
            assert.equal(String(toolUpdate.itemId), "tool-call-1");
          }

          const requestOpened = turnEvents.find((event) => event.type === "request.opened");
          assert.isDefined(requestOpened);
          if (requestOpened?.type === "request.opened") {
            assert.equal(String(requestOpened.turnId), String(turn.turnId));
            assert.equal(requestOpened.payload.requestType, "exec_command_approval");
            assert.equal(requestOpened.payload.detail, "cat server/package.json");
          }

          const requestResolved = turnEvents.find((event) => event.type === "request.resolved");
          assert.isDefined(requestResolved);
          if (requestResolved?.type === "request.resolved") {
            assert.equal(String(requestResolved.turnId), String(turn.turnId));
            assert.equal(requestResolved.payload.requestType, "exec_command_approval");
            assert.equal(requestResolved.payload.decision, "accept");
          }

          const toolCompleted = turnEvents.find(
            (event) =>
              event.type === "item.completed" && event.payload.itemType === "command_execution",
          );
          assert.isDefined(toolCompleted);
          if (toolCompleted?.type === "item.completed") {
            assert.equal(String(toolCompleted.turnId), String(turn.turnId));
            assert.equal(toolCompleted.payload.itemType, "command_execution");
            assert.equal(toolCompleted.payload.status, "completed");
            assert.equal(toolCompleted.payload.detail, "cat server/package.json");
            assert.equal(String(toolCompleted.itemId), "tool-call-1");
          }

          const contentDelta = turnEvents.find((event) => event.type === "content.delta");
          assert.isDefined(contentDelta);
          if (contentDelta?.type === "content.delta") {
            assert.equal(String(contentDelta.turnId), String(turn.turnId));
            assert.equal(contentDelta.payload.delta, "hello from mock");
            assert.equal(String(contentDelta.itemId), "assistant:mock-session-1:segment:0");
          }
        });

        yield* program.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (previousEmitToolCalls === undefined) {
                delete process.env.T3_ACP_EMIT_TOOL_CALLS;
              } else {
                process.env.T3_ACP_EMIT_TOOL_CALLS = previousEmitToolCalls;
              }
            }),
          ),
        );
      }).pipe(
        Effect.provide(
          Layer.effect(
            CursorAdapter,
            Effect.gen(function* () {
              const cursorConfig = decodeCursorSettings({});
              const resolveSettings = yield* makeResolveCursorSettings;
              return yield* makeAcpAdapter(CURSOR_ACP_DESCRIPTOR, cursorConfig, {
                resolveSettings,
              });
            }),
          ).pipe(
            Layer.provideMerge(ServerSettingsService.layerTest()),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "threadlines-cursor-adapter-test-",
              }),
            ),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
  );

  it.effect(
    "auto-approves ACP tool permissions in full-access mode without approval runtime events",
    () =>
      Effect.gen(function* () {
        const adapter = yield* CursorAdapter;
        const serverSettings = yield* ServerSettingsService;
        const threadId = ThreadId.make("cursor-full-access-auto-approve");
        const runtimeEvents: Array<ProviderRuntimeEvent> = [];
        const settledEventTypes = new Set<string>();
        const settledEventsReady = yield* Deferred.make<void>();
        const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "cursor-acp-")));
        const requestLogPath = path.join(tempDir, "requests.ndjson");
        const argvLogPath = path.join(tempDir, "argv.txt");
        yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
        const wrapperPath = yield* Effect.promise(() =>
          makeProbeWrapper(requestLogPath, argvLogPath, { T3_ACP_EMIT_TOOL_CALLS: "1" }),
        );
        yield* serverSettings.updateSettings({
          providers: { cursor: { binaryPath: wrapperPath } },
        });

        const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.gen(function* () {
            runtimeEvents.push(event);
            if (String(event.threadId) !== String(threadId)) {
              return;
            }
            if (
              event.type === "turn.completed" ||
              (event.type === "item.completed" && event.payload.itemType === "command_execution") ||
              event.type === "content.delta"
            ) {
              settledEventTypes.add(event.type);
              if (settledEventTypes.size === 3) {
                yield* Deferred.succeed(settledEventsReady, undefined).pipe(Effect.orDie);
              }
            }
          }),
        ).pipe(Effect.forkChild);

        yield* adapter.startSession({
          threadId,
          provider: ProviderDriverKind.make("cursor"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
          modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
        });

        const turn = yield* adapter.sendTurn({
          threadId,
          input: "run a tool call",
          attachments: [],
        });

        yield* Deferred.await(settledEventsReady);
        yield* Fiber.interrupt(runtimeEventsFiber);

        const turnEvents = runtimeEvents.filter(
          (event) =>
            String(event.threadId) === String(threadId) &&
            String(event.turnId) === String(turn.turnId),
        );
        assert.notInclude(
          turnEvents.map((event) => event.type),
          "request.opened",
        );
        assert.notInclude(
          turnEvents.map((event) => event.type),
          "request.resolved",
        );
        assert.includeMembers(
          turnEvents.map((event) => event.type),
          ["item.updated", "item.completed", "content.delta", "turn.completed"],
        );

        const requests = yield* Effect.promise(() => readJsonLines(requestLogPath));
        const permissionResponse = requests.find(
          (entry) =>
            !("method" in entry) &&
            typeof entry.result === "object" &&
            entry.result !== null &&
            "outcome" in entry.result &&
            typeof entry.result.outcome === "object" &&
            entry.result.outcome !== null &&
            "outcome" in entry.result.outcome &&
            entry.result.outcome.outcome === "selected" &&
            "optionId" in entry.result.outcome &&
            // Once, not always: full access answers every request anyway,
            // and "always" would leave a standing rule in the agent.
            entry.result.outcome.optionId === "allow-once",
        );
        assert.isDefined(permissionResponse);

        yield* adapter.stopSession(threadId);
      }),
  );

  it.effect(
    "declines restricted ACP execute commands in full-access mode when Agent Git rules block them",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* agentGitGuardLookup.provide({
            resolvePolicy: () =>
              Effect.succeed({
                activeScopes: ["chats"],
                rules: {
                  blockCommitsIn: [],
                  blockPushIn: ["chats"],
                  blockPullRequestsIn: [],
                  blockForcePushIn: [],
                  blockAiTrailers: false,
                },
              }),
            checkInspection: ({ inspection }) =>
              Effect.succeed(
                inspection.push
                  ? {
                      allowed: false as const,
                      rule: "push" as const,
                      matchingScopes: ["chats"] as const,
                      reason: "Blocked by Agent Git rules: pushing is disabled.",
                    }
                  : { allowed: true as const },
              ),
          });

          const adapter = yield* CursorAdapter;
          const serverSettings = yield* ServerSettingsService;
          const threadId = ThreadId.make("cursor-full-access-git-guard");
          const settledEventsReady = yield* Deferred.make<void>();
          const tempDir = yield* Effect.promise(() =>
            mkdtemp(path.join(os.tmpdir(), "cursor-acp-git-guard-")),
          );
          const requestLogPath = path.join(tempDir, "requests.ndjson");
          const argvLogPath = path.join(tempDir, "argv.txt");
          yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
          const wrapperPath = yield* Effect.promise(() =>
            makeProbeWrapper(requestLogPath, argvLogPath, {
              T3_ACP_EMIT_TOOL_CALLS: "1",
              T3_ACP_TOOL_COMMAND: "git push origin feat",
            }),
          );
          yield* serverSettings.updateSettings({
            providers: { cursor: { binaryPath: wrapperPath } },
          });

          const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
            Effect.gen(function* () {
              if (String(event.threadId) !== String(threadId)) return;
              if (event.type === "turn.completed") {
                yield* Deferred.succeed(settledEventsReady, undefined).pipe(Effect.orDie);
              }
            }),
          ).pipe(Effect.forkChild);

          yield* adapter.startSession({
            threadId,
            provider: ProviderDriverKind.make("cursor"),
            cwd: process.cwd(),
            runtimeMode: "full-access",
            modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
          });

          yield* adapter.sendTurn({
            threadId,
            input: "push branch",
            attachments: [],
          });

          yield* Deferred.await(settledEventsReady);
          yield* Fiber.interrupt(runtimeEventsFiber);

          const requests = yield* Effect.promise(() => readJsonLines(requestLogPath));
          const declineResponse = requests.find(
            (entry) =>
              !("method" in entry) &&
              typeof entry.result === "object" &&
              entry.result !== null &&
              "outcome" in entry.result &&
              typeof entry.result.outcome === "object" &&
              entry.result.outcome !== null &&
              "outcome" in entry.result.outcome &&
              entry.result.outcome.outcome === "selected" &&
              "optionId" in entry.result.outcome &&
              entry.result.outcome.optionId === "reject-once",
          );
          assert.isDefined(declineResponse);

          yield* adapter.stopSession(threadId);
        }),
      ),
  );

  it.effect("segments assistant messages around ACP tool activity in full-access mode", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const serverSettings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-assistant-tool-segmentation");
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];
      const settledEventTypes = new Set<string>();
      const settledEventsReady = yield* Deferred.make<void>();

      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_EMIT_INTERLEAVED_ASSISTANT_TOOL_CALLS: "1" }),
      );
      yield* serverSettings.updateSettings({
        providers: { cursor: { binaryPath: wrapperPath } },
      });

      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.gen(function* () {
          runtimeEvents.push(event);
          if (String(event.threadId) !== String(threadId)) {
            return;
          }
          if (
            event.type === "content.delta" ||
            (event.type === "item.completed" && event.payload.itemType === "command_execution") ||
            event.type === "turn.completed"
          ) {
            if (event.type === "content.delta") {
              settledEventTypes.add(`delta:${event.payload.delta}`);
            } else {
              settledEventTypes.add(event.type);
            }
            if (
              settledEventTypes.has("delta:before tool") &&
              settledEventTypes.has("delta:after tool") &&
              settledEventTypes.has("item.completed") &&
              settledEventTypes.has("turn.completed")
            ) {
              yield* Deferred.succeed(settledEventsReady, undefined).pipe(Effect.orDie);
            }
          }
        }),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });

      const turn = yield* adapter.sendTurn({
        threadId,
        input: "run an interleaved tool call",
        attachments: [],
      });

      yield* Deferred.await(settledEventsReady);
      yield* Fiber.interrupt(runtimeEventsFiber);

      const turnEvents = runtimeEvents.filter(
        (event) =>
          String(event.threadId) === String(threadId) &&
          String(event.turnId) === String(turn.turnId),
      );
      const firstAssistantStartIndex = turnEvents.findIndex(
        (event) => event.type === "item.started" && event.payload.itemType === "assistant_message",
      );
      const firstAssistantDeltaIndex = turnEvents.findIndex(
        (event) => event.type === "content.delta" && event.payload.delta === "before tool",
      );
      const assistantBoundaryIndex = turnEvents.findIndex(
        (event) =>
          event.type === "item.completed" && event.payload.itemType === "assistant_message",
      );
      const toolUpdateIndex = turnEvents.findIndex(
        (event) => event.type === "item.updated" && event.payload.itemType === "command_execution",
      );
      const toolCompletedIndex = turnEvents.findIndex(
        (event) =>
          event.type === "item.completed" && event.payload.itemType === "command_execution",
      );
      const secondAssistantStartIndex = turnEvents.findIndex(
        (event, index) =>
          index > toolCompletedIndex &&
          event.type === "item.started" &&
          event.payload.itemType === "assistant_message",
      );
      const secondAssistantDeltaIndex = turnEvents.findIndex(
        (event) => event.type === "content.delta" && event.payload.delta === "after tool",
      );

      assert.isAtLeast(firstAssistantStartIndex, 0);
      assert.isAtLeast(firstAssistantDeltaIndex, 0);
      assert.isAtLeast(assistantBoundaryIndex, 0);
      assert.isAtLeast(toolUpdateIndex, 0);
      assert.isAtLeast(toolCompletedIndex, 0);
      assert.isAtLeast(secondAssistantStartIndex, 0);
      assert.isAtLeast(secondAssistantDeltaIndex, 0);
      assert.isBelow(firstAssistantStartIndex, firstAssistantDeltaIndex);
      assert.isBelow(firstAssistantDeltaIndex, assistantBoundaryIndex);
      assert.isBelow(assistantBoundaryIndex, toolUpdateIndex);
      assert.isBelow(toolUpdateIndex, toolCompletedIndex);
      assert.isBelow(toolCompletedIndex, secondAssistantStartIndex);
      assert.isBelow(secondAssistantStartIndex, secondAssistantDeltaIndex);

      const assistantStarts = turnEvents.filter(
        (event) => event.type === "item.started" && event.payload.itemType === "assistant_message",
      );
      const assistantDeltas = turnEvents.filter((event) => event.type === "content.delta");
      assert.lengthOf(assistantStarts, 2);
      assert.lengthOf(assistantDeltas, 2);
      if (
        assistantStarts[0]?.type === "item.started" &&
        assistantStarts[1]?.type === "item.started" &&
        assistantDeltas[0]?.type === "content.delta" &&
        assistantDeltas[1]?.type === "content.delta"
      ) {
        assert.notEqual(String(assistantStarts[0].itemId), String(assistantStarts[1].itemId));
        assert.equal(String(assistantDeltas[0].itemId), String(assistantStarts[0].itemId));
        assert.equal(String(assistantDeltas[1].itemId), String(assistantStarts[1].itemId));
      }

      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("streams ACP thoughts as a Thinking item and reports the context fill", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const serverSettings = yield* ServerSettingsService;
      const threadId = ThreadId.make("acp-thoughts-and-usage");
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];
      const turnCompleted = yield* Deferred.make<void>();

      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_EMIT_THOUGHTS: "1" }),
      );
      yield* serverSettings.updateSettings({
        providers: { cursor: { binaryPath: wrapperPath } },
      });

      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.gen(function* () {
          if (String(event.threadId) !== String(threadId)) {
            return;
          }
          runtimeEvents.push(event);
          if (event.type === "turn.completed") {
            yield* Deferred.succeed(turnCompleted, undefined).pipe(Effect.orDie);
          }
        }),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });
      yield* adapter.sendTurn({ threadId, input: "think first", attachments: [] });
      yield* Deferred.await(turnCompleted);
      yield* Fiber.interrupt(runtimeEventsFiber);

      const indexOf = (predicate: (event: ProviderRuntimeEvent) => boolean) =>
        runtimeEvents.findIndex(predicate);
      const reasoningStart = indexOf(
        (event) => event.type === "item.started" && event.payload.itemType === "reasoning",
      );
      const reasoningEnd = indexOf(
        (event) => event.type === "item.completed" && event.payload.itemType === "reasoning",
      );
      const replyDelta = indexOf(
        (event) => event.type === "content.delta" && event.payload.streamKind === "assistant_text",
      );
      const thoughtDeltas = runtimeEvents.filter(
        (event) =>
          event.type === "content.delta" && event.payload.streamKind === "reasoning_summary_text",
      );

      assert.isAtLeast(reasoningStart, 0);
      assert.isBelow(reasoningStart, reasoningEnd);
      assert.isBelow(reasoningEnd, replyDelta);
      assert.deepEqual(
        thoughtDeltas.map((event) => (event.type === "content.delta" ? event.payload.delta : "")),
        ["Checking the ", "workspace first."],
      );
      const completed = runtimeEvents[reasoningEnd];
      assert.deepEqual(completed?.type === "item.completed" ? completed.payload.data : undefined, {
        summary: "Checking the workspace first.",
      });

      const usage = runtimeEvents.find((event) => event.type === "thread.token-usage.updated");
      assert.deepEqual(
        usage?.type === "thread.token-usage.updated" ? usage.payload.usage : undefined,
        { usedTokens: 11_767, maxTokens: 256_000 },
      );

      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("records each turn's reported tokens and its share of the running cost", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const serverSettings = yield* ServerSettingsService;
      const threadId = ThreadId.make("acp-turn-usage");
      const turnsCompleted = yield* Queue.unbounded<void>();
      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_EMIT_THOUGHTS: "1", T3_ACP_REPORT_USAGE: "1" }),
      );
      yield* serverSettings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });
      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        String(event.threadId) === String(threadId) && event.type === "turn.completed"
          ? Queue.offer(turnsCompleted, undefined)
          : Effect.void,
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });
      for (const input of ["first", "second"]) {
        yield* adapter.sendTurn({ threadId, input, attachments: [] });
        yield* Queue.take(turnsCompleted);
      }
      yield* Fiber.interrupt(runtimeEventsFiber);

      const turns = recordedTurnUsage.filter((entry) => entry.sessionId === "mock-session-1");
      // A session opened here starts at no cost, so each turn's share is exact.
      assert.deepEqual(
        turns.map((entry) => ({
          model: entry.model,
          totals: entry.totals,
          costUsd: Number(entry.costUsd?.toFixed(6)),
          cwd: entry.cwd,
        })),
        [0.01, 0.015].map((costUsd) => ({
          model: "default",
          totals: {
            uncachedInputTokens: 1_111,
            cachedInputTokens: 4_000,
            cacheCreationTokens: 0,
            outputTokens: 53,
            reasoningTokens: 5,
          },
          costUsd,
          cwd: process.cwd(),
        })),
      );
      assert.notEqual(turns[0]?.turnId, turns[1]?.turnId);

      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("cancels pending ACP approvals and marks the turn cancelled when interrupted", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const serverSettings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-cancel-probe");
      const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "cursor-acp-")));
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      const argvLogPath = path.join(tempDir, "argv.txt");
      yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
      const wrapperPath = yield* Effect.promise(() =>
        makeProbeWrapper(requestLogPath, argvLogPath, { T3_ACP_EMIT_TOOL_CALLS: "1" }),
      );
      yield* serverSettings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      const requestResolvedReady = yield* Deferred.make<ProviderRuntimeEvent>();
      const turnCompletedReady = yield* Deferred.make<ProviderRuntimeEvent>();
      let interrupted = false;

      const runtimeEventsFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.gen(function* () {
          if (String(event.threadId) !== String(threadId)) {
            return;
          }
          if (event.type === "request.opened" && !interrupted) {
            interrupted = true;
            yield* adapter.interruptTurn(threadId);
            return;
          }
          if (event.type === "request.resolved") {
            yield* Deferred.succeed(requestResolvedReady, event).pipe(Effect.ignore);
            return;
          }
          if (event.type === "turn.completed") {
            yield* Deferred.succeed(turnCompletedReady, event).pipe(Effect.ignore);
          }
        }),
      ).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "approval-required",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });

      const sendTurnFiber = yield* adapter
        .sendTurn({
          threadId,
          input: "cancel this turn",
          attachments: [],
        })
        .pipe(Effect.forkChild);

      const requestResolved = yield* Deferred.await(requestResolvedReady);
      const turnCompleted = yield* Deferred.await(turnCompletedReady);
      yield* Fiber.join(sendTurnFiber);
      yield* Fiber.interrupt(runtimeEventsFiber);

      assert.equal(requestResolved.type, "request.resolved");
      if (requestResolved.type === "request.resolved") {
        assert.equal(requestResolved.payload.decision, "cancel");
      }

      assert.equal(turnCompleted.type, "turn.completed");
      if (turnCompleted.type === "turn.completed") {
        assert.equal(turnCompleted.payload.state, "cancelled");
        assert.equal(turnCompleted.payload.stopReason, "cancelled");
      }

      const requests = yield* Effect.promise(() => readJsonLines(requestLogPath));
      assert.isTrue(requests.some((entry) => entry.method === "session/cancel"));
      assert.isTrue(
        requests.some(
          (entry) =>
            !("method" in entry) &&
            typeof entry.result === "object" &&
            entry.result !== null &&
            "outcome" in entry.result &&
            typeof entry.result.outcome === "object" &&
            entry.result.outcome !== null &&
            "outcome" in entry.result.outcome &&
            entry.result.outcome.outcome === "cancelled",
        ),
      );

      yield* adapter.stopSession(threadId);
    }),
  );
  it.effect("stopping a session settles pending approval waits", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const serverSettings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-stop-pending-approval");
      const approvalRequested = yield* Deferred.make<void>();

      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_EMIT_TOOL_CALLS: "1" }),
      );
      yield* serverSettings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      yield* Stream.runForEach(adapter.streamEvents, (event) => {
        if (String(event.threadId) !== String(threadId) || event.type !== "request.opened") {
          return Effect.void;
        }
        return Deferred.succeed(approvalRequested, undefined).pipe(Effect.ignore);
      }).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "approval-required",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });

      const sendTurnFiber = yield* adapter
        .sendTurn({
          threadId,
          input: "run a tool call and then stop",
          attachments: [],
        })
        .pipe(Effect.forkChild);

      yield* Deferred.await(approvalRequested);
      yield* adapter.stopSession(threadId);
      yield* Fiber.await(sendTurnFiber);

      assert.equal(yield* adapter.hasSession(threadId), false);
    }),
  );

  it.effect("stopping a session settles pending user-input waits", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const serverSettings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-stop-pending-user-input");
      const userInputRequested = yield* Deferred.make<void>();

      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_EMIT_ASK_QUESTION: "1" }),
      );
      yield* serverSettings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      yield* Stream.runForEach(adapter.streamEvents, (event) => {
        if (String(event.threadId) !== String(threadId) || event.type !== "user-input.requested") {
          return Effect.void;
        }
        return Deferred.succeed(userInputRequested, undefined).pipe(Effect.ignore);
      }).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });

      const sendTurnFiber = yield* adapter
        .sendTurn({
          threadId,
          input: "ask me a question and then stop",
          attachments: [],
        })
        .pipe(Effect.forkChild);

      yield* Deferred.await(userInputRequested);
      yield* adapter.stopSession(threadId);
      yield* Fiber.await(sendTurnFiber);

      assert.equal(yield* adapter.hasSession(threadId), false);
    }),
  );

  it.effect("interrupting a session settles pending user-input waits", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const serverSettings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-interrupt-pending-user-input");
      const userInputRequested = yield* Deferred.make<void>();
      const turnCompleted = yield* Deferred.make<void>();

      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_EMIT_ASK_QUESTION: "1" }),
      );
      yield* serverSettings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      yield* Stream.runForEach(adapter.streamEvents, (event) => {
        if (String(event.threadId) !== String(threadId)) return Effect.void;
        if (event.type === "user-input.requested") {
          return Deferred.succeed(userInputRequested, undefined).pipe(Effect.ignore);
        }
        if (event.type === "turn.completed") {
          return Deferred.succeed(turnCompleted, undefined).pipe(Effect.ignore);
        }
        return Effect.void;
      }).pipe(Effect.forkChild);

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });

      const sendTurnFiber = yield* adapter
        .sendTurn({
          threadId,
          input: "ask me a question and then interrupt",
          attachments: [],
        })
        .pipe(Effect.forkChild);

      yield* Deferred.await(userInputRequested);
      // Waiting on the user is still a turn in flight: the idle reaper must see it as running.
      const listed = (yield* adapter.listSessions()).find(
        (session) => session.threadId === threadId,
      );
      assert.equal(listed?.status, "running");
      yield* adapter.interruptTurn(threadId);
      yield* Fiber.await(sendTurnFiber);
      yield* Deferred.await(turnCompleted);

      assert.equal(yield* adapter.hasSession(threadId), true);
      // The turn's bookkeeping settles just after it reports completing.
      const listedNow = adapter
        .listSessions()
        .pipe(Effect.map((sessions) => sessions.find((session) => session.threadId === threadId)));
      let settled = yield* listedNow;
      for (let attempt = 0; attempt < 200 && settled?.status !== "ready"; attempt += 1) {
        yield* Effect.yieldNow;
        settled = yield* listedNow;
      }
      assert.equal(settled?.status, "ready");
      assert.equal(settled?.activeTurnId, undefined);
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("broadcasts runtime events to multiple stream consumers", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const settings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-runtime-event-broadcast");

      const wrapperPath = yield* Effect.promise(() => makeMockAgentWrapper());
      yield* settings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      const firstConsumer = yield* Stream.take(adapter.streamEvents, 3).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );
      const secondConsumer = yield* Stream.take(adapter.streamEvents, 3).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
      });

      const firstEvents = Array.from(yield* Fiber.join(firstConsumer));
      const secondEvents = Array.from(yield* Fiber.join(secondConsumer));

      assert.deepStrictEqual(
        firstEvents.map((event) => event.type),
        ["session.started", "session.state.changed", "thread.started"],
      );
      assert.deepStrictEqual(
        secondEvents.map((event) => event.type),
        ["session.started", "session.state.changed", "thread.started"],
      );

      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("switches model in-session via session/set_config_option", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const serverSettings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-model-switch");
      const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "cursor-acp-")));
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      const argvLogPath = path.join(tempDir, "argv.txt");
      yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
      const wrapperPath = yield* Effect.promise(() =>
        makeProbeWrapper(requestLogPath, argvLogPath),
      );
      yield* serverSettings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "composer-2" },
      });

      yield* adapter.sendTurn({
        threadId,
        input: "first turn",
        attachments: [],
      });

      yield* adapter.sendTurn({
        threadId,
        input: "second turn after switching model",
        attachments: [],
        modelSelection: createModelSelection(ProviderInstanceId.make("cursor"), "composer-2", [
          { id: "fastMode", value: true },
        ]),
      });

      const argvRuns = yield* Effect.promise(() => readArgvLog(argvLogPath));
      assert.lengthOf(argvRuns, 1, "session should not restart — only one spawn");
      assert.deepStrictEqual(argvRuns[0], ["acp"]);

      const requests = yield* Effect.promise(() => readJsonLines(requestLogPath));
      const setConfigRequests = requests.filter(
        (entry) =>
          entry.method === "session/set_config_option" &&
          (entry.params as Record<string, unknown> | undefined)?.configId === "model",
      );
      assert.isAbove(setConfigRequests.length, 0, "should call session/set_config_option");
      assert.equal((setConfigRequests[0]?.params as Record<string, unknown>)?.value, "composer-2");

      const fastConfigRequests = requests.filter(
        (entry) =>
          entry.method === "session/set_config_option" &&
          (entry.params as Record<string, unknown> | undefined)?.configId === "fast",
      );
      assert.isAbove(fastConfigRequests.length, 0, "should apply fast mode as a separate config");
      const lastFastConfig = fastConfigRequests[fastConfigRequests.length - 1];
      assert.equal((lastFastConfig?.params as Record<string, unknown>)?.value, "true");

      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("clears prior fast mode in-session when the next turn sets fastMode: false", () =>
    Effect.gen(function* () {
      const adapter = yield* CursorAdapter;
      const serverSettings = yield* ServerSettingsService;
      const threadId = ThreadId.make("cursor-fast-mode-reset");
      const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "cursor-acp-")));
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      const argvLogPath = path.join(tempDir, "argv.txt");
      yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
      const wrapperPath = yield* Effect.promise(() =>
        makeProbeWrapper(requestLogPath, argvLogPath),
      );
      yield* serverSettings.updateSettings({ providers: { cursor: { binaryPath: wrapperPath } } });

      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("cursor"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "composer-2" },
      });

      yield* adapter.sendTurn({
        threadId,
        input: "first turn with fast mode",
        attachments: [],
        modelSelection: createModelSelection(ProviderInstanceId.make("cursor"), "composer-2", [
          { id: "fastMode", value: true },
        ]),
      });

      yield* adapter.sendTurn({
        threadId,
        input: "second turn without fast mode",
        attachments: [],
        modelSelection: createModelSelection(ProviderInstanceId.make("cursor"), "composer-2", [
          { id: "fastMode", value: false },
        ]),
      });

      const requests = yield* Effect.promise(() => readJsonLines(requestLogPath));
      const fastConfigRequests = requests.filter(
        (entry) =>
          entry.method === "session/set_config_option" &&
          (entry.params as Record<string, unknown> | undefined)?.configId === "fast",
      );
      assert.isAtLeast(fastConfigRequests.length, 2, "should set fast mode on and then off");

      const lastFastConfig = fastConfigRequests[fastConfigRequests.length - 1];
      assert.equal((lastFastConfig?.params as Record<string, unknown>)?.value, "false");

      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect(
    "sends the project's brief again when the agent refused the prompt that carried it",
    () =>
      Effect.gen(function* () {
        const adapter = yield* CursorAdapter;
        const serverSettings = yield* ServerSettingsService;
        const threadId = ThreadId.make("cursor-project-brief-refused");
        const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "cursor-acp-")));
        const requestLogPath = path.join(tempDir, "requests.ndjson");
        yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
        const wrapperPath = yield* Effect.promise(() =>
          makeProbeWrapper(requestLogPath, path.join(tempDir, "argv.txt"), {
            T3_ACP_FAIL_FIRST_PROMPT: "1",
          }),
        );
        yield* serverSettings.updateSettings({
          providers: { cursor: { binaryPath: wrapperPath } },
        });
        const brief = "Use pnpm here.";
        yield* adapter.startSession({
          threadId,
          provider: ProviderDriverKind.make("cursor"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
          modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
          projectInstructions: brief,
        });
        const turn = (text: string) =>
          Effect.gen(function* () {
            const ended = yield* adapter.streamEvents.pipe(
              Stream.takeUntil((event) => event.type === "turn.completed"),
              Stream.runDrain,
              Effect.forkChild,
            );
            yield* adapter.sendTurn({ threadId, input: text, attachments: [] });
            yield* Fiber.join(ended);
          });
        yield* turn("first try");
        yield* turn("second try");
        yield* adapter.stopSession(threadId);

        const prompts = (yield* Effect.promise(() => readJsonLines(requestLogPath)))
          .filter((entry) => entry.method === "session/prompt")
          .map((entry) =>
            (entry.params as { prompt: Array<{ text?: string }> }).prompt
              .map((part) => part.text ?? "")
              .join(""),
          );
        assert.deepEqual(prompts, [`${brief}\n\nfirst try`, `${brief}\n\nsecond try`]);
      }),
  );

  it.effect(
    "sends the project's brief ahead of a new session's first prompt, and on a resume only when it changed",
    () =>
      Effect.gen(function* () {
        const adapter = yield* CursorAdapter;
        const serverSettings = yield* ServerSettingsService;
        const threadId = ThreadId.make("cursor-project-brief");
        const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "cursor-acp-")));
        const requestLogPath = path.join(tempDir, "requests.ndjson");
        yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
        const wrapperPath = yield* Effect.promise(() =>
          makeProbeWrapper(requestLogPath, path.join(tempDir, "argv.txt")),
        );
        yield* serverSettings.updateSettings({
          providers: { cursor: { binaryPath: wrapperPath } },
        });
        const brief = "Use pnpm here. Never touch the generated folder.";

        /** One runtime start and its first turn; returns what that prompt said and the cursor after it. */
        const firstTurn = (input: {
          readonly projectInstructions?: string;
          readonly resumeCursor?: unknown;
        }) =>
          Effect.gen(function* () {
            yield* adapter.startSession({
              threadId,
              provider: ProviderDriverKind.make("cursor"),
              cwd: process.cwd(),
              runtimeMode: "full-access",
              modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "default" },
              ...input,
            });
            const completed = yield* adapter.streamEvents.pipe(
              Stream.takeUntil((event) => event.type === "turn.completed"),
              Stream.runDrain,
              Effect.forkChild,
            );
            yield* adapter.sendTurn({ threadId, input: "hello mock", attachments: [] });
            yield* Fiber.join(completed);
            const cursor = (yield* adapter.listSessions()).find(
              (session) => session.threadId === threadId,
            )?.resumeCursor;
            yield* adapter.stopSession(threadId);
            const prompts = (yield* Effect.promise(() => readJsonLines(requestLogPath))).filter(
              (entry) => entry.method === "session/prompt",
            );
            const parts = (prompts.at(-1)!.params as { prompt: Array<{ text?: string }> }).prompt;
            return { text: parts.map((part) => part.text ?? "").join(""), cursor };
          });

        const fresh = yield* firstTurn({ projectInstructions: brief });
        assert.equal(fresh.text, `${brief}\n\nhello mock`);

        const same = yield* firstTurn({ projectInstructions: brief, resumeCursor: fresh.cursor });
        assert.equal(same.text, "hello mock");

        const changed = yield* firstTurn({
          projectInstructions: `${brief} Tests run with vp.`,
          resumeCursor: same.cursor,
        });
        assert.equal(changed.text, `${brief} Tests run with vp.\n\nhello mock`);

        const cleared = yield* firstTurn({ resumeCursor: changed.cursor });
        assert.equal(cleared.text, `${PROJECT_BRIEF_CLEARED_NOTE}\n\nhello mock`);

        // The note is said once.
        const after = yield* firstTurn({ resumeCursor: cleared.cursor });
        assert.equal(after.text, "hello mock");
      }),
  );

  it.effect(
    "applies fast mode on the first turn when modelSelection uses a non-default instance id",
    () => {
      const customInstanceId = ProviderInstanceId.make("cursor_secondary");
      // Custom-instance cases can't share the suite-level `CursorAdapter`
      // layer because that one binds `instanceId: "cursor"`. We build a
      // fresh layer graph — including a fresh `ServerSettingsService` — so
      // mid-test `updateSettings` calls target the same service instance the
      // adapter's `resolveSettings` reads from, and so the outer
      // `yield* ServerSettingsService` sees the same snapshot as well.
      const customAdapterLayer = Layer.effect(
        CursorAdapter,
        Effect.gen(function* () {
          const cursorConfig = decodeCursorSettings({});
          const resolveSettings = yield* makeResolveCursorSettings;
          return yield* makeAcpAdapter(CURSOR_ACP_DESCRIPTOR, cursorConfig, {
            instanceId: customInstanceId,
            resolveSettings,
          });
        }),
      ).pipe(
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), {
            prefix: "threadlines-cursor-adapter-custom-instance-",
          }),
        ),
        Layer.provideMerge(NodeServices.layer),
      );

      return Effect.gen(function* () {
        const adapter = yield* CursorAdapter;
        const serverSettings = yield* ServerSettingsService;
        const threadId = ThreadId.make("cursor-fast-mode-custom-instance");
        const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "cursor-acp-")));
        const requestLogPath = path.join(tempDir, "requests.ndjson");
        const argvLogPath = path.join(tempDir, "argv.txt");
        yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
        const wrapperPath = yield* Effect.promise(() =>
          makeProbeWrapper(requestLogPath, argvLogPath),
        );
        yield* serverSettings.updateSettings({
          providers: { cursor: { binaryPath: wrapperPath } },
        });

        yield* adapter.startSession({
          threadId,
          provider: ProviderDriverKind.make("cursor"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
          modelSelection: {
            instanceId: customInstanceId,
            model: "composer-2",
          },
        });

        yield* adapter.sendTurn({
          threadId,
          input: "first turn with fast mode",
          attachments: [],
          modelSelection: {
            ...createModelSelection(ProviderInstanceId.make("cursor"), "composer-2", [
              { id: "fastMode", value: true },
            ]),
            instanceId: customInstanceId,
          },
        });

        const requests = yield* Effect.promise(() => readJsonLines(requestLogPath));
        const fastConfigRequests = requests.filter(
          (entry) =>
            entry.method === "session/set_config_option" &&
            (entry.params as Record<string, unknown> | undefined)?.configId === "fast",
        );
        assert.isAbove(
          fastConfigRequests.length,
          0,
          "fast mode should apply when instance id matches the adapter binding",
        );
        const lastFastConfig = fastConfigRequests[fastConfigRequests.length - 1];
        assert.equal((lastFastConfig?.params as Record<string, unknown>)?.value, "true");

        yield* adapter.stopSession(threadId);
      }).pipe(Effect.provide(customAdapterLayer));
    },
  );
});

it("names an edit's files relative to the session, whichever way the agent wrote them", () => {
  const root = path.resolve("/work/project");
  const linked = path.resolve("/private/work/project");
  const changes = acpDiffFileChanges(
    {
      toolCallId: "edit-1",
      kind: "edit",
      status: "completed",
      data: {
        content: [
          { type: "diff", path: "src/a.ts", oldText: "a\n", newText: "b\n" },
          { type: "diff", path: path.join(linked, "b.ts"), newText: "x\n" },
          { type: "diff", path: path.resolve("/elsewhere/c.ts"), newText: "x\n" },
        ],
      },
    },
    [root, linked],
    path,
  );
  assert.deepEqual(changes, [
    { path: "src/a.ts", kind: "update", additions: 1, deletions: 1 },
    { path: "b.ts", kind: "add", additions: 1, deletions: 0 },
  ]);
});

it("reads an edit's Windows URL pathnames as the files they name", () => {
  // Windows path rules with this process on drive C, as on a real Windows
  // computer: elsewhere a drive-less cwd hides how `/C:/...` resolves there.
  const cwd = "C:\\app";
  const windowsPath = {
    sep: path.win32.sep,
    isAbsolute: path.win32.isAbsolute,
    resolve: (...segments: Array<string>) => path.win32.resolve(cwd, ...segments),
    relative: (from: string, to: string) =>
      path.win32.relative(path.win32.resolve(cwd, from), path.win32.resolve(cwd, to)),
  };
  const changes = acpDiffFileChanges(
    {
      toolCallId: "edit-windows",
      kind: "edit",
      status: "completed",
      data: {
        content: [
          { type: "diff", path: "/C:/My%20Project/src/a.ts", oldText: "a\n", newText: "b\n" },
          { type: "diff", path: "/c:/My Project/b.ts", newText: "x\n" },
          { type: "diff", path: "C:\\My Project\\c.ts", newText: "x\n" },
          { type: "diff", path: "/C:/Elsewhere/d.ts", newText: "x\n" },
          { type: "diff", path: "/C:/My%20Project/e%2Ff.ts", newText: "x\n" },
        ],
      },
    },
    ["C:\\My Project"],
    windowsPath,
  );
  assert.deepEqual(changes, [
    { path: "src/a.ts", kind: "update", additions: 1, deletions: 1 },
    { path: "b.ts", kind: "add", additions: 1, deletions: 0 },
    { path: "c.ts", kind: "add", additions: 1, deletions: 0 },
    // An encoded slash stays in the name: decoding never adds a folder step.
    { path: "e%2Ff.ts", kind: "add", additions: 1, deletions: 0 },
  ]);
});

it.live(
  "counts page-only replies but skips empty turns in the eight-message suggestion history",
  () =>
    Effect.gen(function* () {
      const binaryPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({ T3_ACP_SILENT_PROMPT_STOP_REASON: "end_turn" }),
      );
      const fixture = yield* suggestionPageFixture;
      const samples = yield* Queue.unbounded<readonly string[]>();
      const adapter = yield* makeAcpAdapter(
        CURSOR_ACP_DESCRIPTOR,
        decodeCursorSettings({ enabled: true, binaryPath }),
        {
          promptSuggestions: {
            shouldSuggest: () => Effect.succeed(true),
            sample: ({ messages }) =>
              Queue.offer(
                samples,
                messages.map((m) => m.text),
              ).pipe(Effect.as(undefined)),
          },
        },
      ).pipe(Effect.provide(fixture.layer));
      const threadId = ThreadId.make("page-only");
      const prior = Array.from({ length: 7 }, (_, i) => String(i));
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId,
        cwd: process.cwd(),
        runtimeMode: "full-access",
        contextSeed: {
          version: 1,
          fromProvider: ProviderDriverKind.make("codex"),
          entries: prior.map((text) => ({
            kind: "message" as const,
            role: "assistant" as const,
            text,
          })),
        },
      });
      yield* adapter.sendTurn({ threadId, input: "check", suggestNextMessage: true });
      assert.deepEqual(yield* Queue.take(samples).pipe(Effect.timeout("5 seconds")), [
        ...prior,
        "check",
      ]);
      const ready = yield* Deferred.make<boolean>();
      const turn = yield* adapter.sendTurn({
        threadId,
        input: "show it",
        suggestNextMessage: true,
        suggestionReady: Deferred.await(ready),
      });
      yield* fixture.publish(threadId, turn.turnId, "<h1>After</h1>");
      yield* Deferred.succeed(ready, true);
      assert.deepEqual(yield* Queue.take(samples).pipe(Effect.timeout("5 seconds")), [
        ...prior.slice(2),
        "check",
        "show it",
        'Inline page shown to the user: "Usage popover hierarchy | After"',
      ]);
      yield* adapter.stopAll();
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "acp-page-only-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.live(
  "emits prompt suggestions after completed user turns, skips non-user turns, and drops stale suggestions when a new turn starts",
  () =>
    Effect.gen(function* () {
      const mockBinary = yield* Effect.promise(() =>
        makeMockAgentWrapper({
          T3_ACP_PROMPT_RESPONSE_TEXT: "Done! Want me to run the browser suite next?",
        }),
      );
      const fixture = yield* suggestionPageFixture;
      const pagesReady = yield* Deferred.make<boolean>();
      const sampleStarted = yield* Deferred.make<void>();
      const releaseBlockedSample = yield* Deferred.make<void>();
      let blockNextSample = false;
      let simulateTypingDuringRetry = false;
      let composerEmpty = true;
      const retryFiber = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const seenBatches: Array<ReadonlyArray<{ readonly role: string; readonly text: string }>> =
        [];

      let closeCalls = 0;
      const adapter = yield* makeAcpAdapter(
        CURSOR_ACP_DESCRIPTOR,
        decodeCursorSettings({ enabled: true, binaryPath: mockBinary }),
        {
          promptSuggestions: {
            shouldSuggest: () => Effect.succeed(true),
            hasEmptyComposer: () => composerEmpty,
            sample: ({ messages, retryIf }) =>
              Effect.gen(function* () {
                seenBatches.push(messages);
                if (simulateTypingDuringRetry) {
                  assert.isTrue(yield* retryIf);
                  yield* Deferred.succeed(retryFiber, yield* Effect.fiber);
                  composerEmpty = false;
                  return "Don't show this retry";
                }
                if (blockNextSample) {
                  yield* Deferred.succeed(sampleStarted, undefined);
                  yield* Deferred.await(releaseBlockedSample);
                  return "Stale suggestion that must be dropped";
                }
                return '  "Run the browser suite."  ';
              }),
            close: Effect.sync(() => {
              closeCalls += 1;
            }),
          },
        },
      ).pipe(Effect.provide(fixture.layer));

      const events = yield* Queue.unbounded<ProviderRuntimeEvent>();
      const allEvents: Array<ProviderRuntimeEvent> = [];
      const eventFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          allEvents.push(event);
        }).pipe(Effect.andThen(Queue.offer(events, event)), Effect.asVoid),
      ).pipe(Effect.forkScoped);

      const threadId = ThreadId.make("acp-prompt-suggestions-thread");
      const seededTurn = TurnId.make("seeded");
      yield* fixture.publish(threadId, seededTurn, "## Before\n\n## After", {
        kind: "markdown",
        title: "Earlier layout",
      });
      yield* adapter.startSession({
        contextSeed: {
          version: 1,
          fromProvider: ProviderDriverKind.make("codex"),
          entries: [
            { kind: "tool", text: "preview_page: preview only" },
            { kind: "tool", text: "show_page: failed publish" },
            { kind: "tool", text: "show_page: refused publish" },
            { kind: "message", role: "assistant", turnId: seededTurn, text: "Previous reply" },
          ],
        },
        provider: ProviderDriverKind.make("cursor"),
        threadId,
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });

      // 1. User-originated turn completes -> emits sanitized prompt suggestion.
      const firstTurn = yield* adapter.sendTurn({
        threadId,
        input: "Fix the sidebar spacing",
        suggestNextMessage: true,
        suggestionReady: Deferred.await(pagesReady),
      });
      yield* fixture.publish(
        threadId,
        firstTurn.turnId,
        "<button>Dark</button><button>Light</button><h2>Before</h2><h2>After</h2>",
      );
      yield* fixture.publish(threadId, firstTurn.turnId, "other agent", {
        participantId: ThreadParticipantId.make(crypto.randomUUID()),
      });
      yield* Deferred.succeed(pagesReady, true);

      const waitForEvent = (predicate: (event: ProviderRuntimeEvent) => boolean) =>
        Effect.gen(function* () {
          while (true) {
            const next = yield* Queue.take(events);
            if (predicate(next)) return next;
          }
        }).pipe(Effect.timeout("5 seconds"));

      const suggestionEvent = yield* waitForEvent(
        (event) =>
          event.type === "turn.prompt-suggestion.updated" && event.turnId === firstTurn.turnId,
      );
      assert.equal(suggestionEvent.type, "turn.prompt-suggestion.updated");
      if (suggestionEvent.type === "turn.prompt-suggestion.updated") {
        assert.equal(suggestionEvent.payload.suggestion, "Run the browser suite.");
      }
      assert.deepEqual(seenBatches[0], [
        {
          role: "assistant",
          text: 'Previous reply\nInline page shown to the user: "Earlier layout | Before | After"',
        },
        { role: "user", text: "Fix the sidebar spacing" },
        {
          role: "assistant",
          text: 'Done! Want me to run the browser suite next?\nInline page shown to the user: "Usage popover hierarchy | Dark | Light | Before | After"',
        },
      ]);

      // 2. Non-user turn (suggestNextMessage omitted) -> no suggestion sampled.
      const secondTurn = yield* adapter.sendTurn({
        threadId,
        input: "Background check",
      });
      yield* waitForEvent(
        (event) => event.type === "turn.completed" && event.turnId === secondTurn.turnId,
      );
      assert.equal(seenBatches.length, 1);

      // 3. Stale suggestion cancelled when a newer turn starts before it resolves.
      blockNextSample = true;
      const thirdTurn = yield* adapter.sendTurn({
        threadId,
        input: "Check lint too",
        suggestNextMessage: true,
      });
      yield* Deferred.await(sampleStarted).pipe(Effect.timeout("5 seconds"));
      blockNextSample = false;

      const fourthTurn = yield* adapter.sendTurn({
        threadId,
        input: "Actually skip lint and ship",
        suggestNextMessage: true,
      });
      yield* Deferred.succeed(releaseBlockedSample, undefined);

      const fourthSuggestion = yield* waitForEvent(
        (event) =>
          event.type === "turn.prompt-suggestion.updated" && event.turnId === fourthTurn.turnId,
      );
      assert.equal(fourthSuggestion.type, "turn.prompt-suggestion.updated");
      // Make sure the third turn's blocked suggestion never arrived.
      assert.equal(
        allEvents.some(
          (event) =>
            event.type === "turn.prompt-suggestion.updated" && event.turnId === thirdTurn.turnId,
        ),
        false,
      );

      simulateTypingDuringRetry = true;
      const typingTurn = yield* adapter.sendTurn({
        threadId,
        input: "Try another",
        suggestNextMessage: true,
      });
      yield* Deferred.await(retryFiber).pipe(
        Effect.flatMap(Fiber.await),
        Effect.timeout("5 seconds"),
      );
      // Drain any event the retry published before checking what reached the composer.
      const afterTyping = yield* adapter.sendTurn({ threadId, input: "Next message" });
      yield* waitForEvent(
        (event) => event.type === "turn.completed" && event.turnId === afterTyping.turnId,
      );
      assert.isFalse(
        allEvents.some(
          (event) =>
            event.type === "turn.prompt-suggestion.updated" && event.turnId === typingTurn.turnId,
        ),
      );

      assert.equal(closeCalls, 0);
      yield* adapter.noteExtensionsChanged!();
      assert.equal(closeCalls, 1);

      yield* adapter.stopAll();
      assert.isAtLeast(closeCalls, 2);
      yield* Fiber.interrupt(eventFiber);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "threadlines-acp-suggestions-test-",
        }).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

it.effect(
  "does not sample a prompt suggestion when a turn-machine turn is interrupted while reading its outcome",
  () =>
    Effect.gen(function* () {
      const mockBinary = yield* Effect.promise(() =>
        makeMockAgentWrapper({
          T3_ACP_PROMPT_RESPONSE_TEXT: "Finished the refactor.",
        }),
      );
      const outcomeReadReached = yield* Deferred.make<void>();
      const releaseOutcomeRead = yield* Deferred.make<void>();
      let sampleCalls = 0;

      const adapter = yield* makeAcpAdapter(
        {
          ...CURSOR_ACP_DESCRIPTOR,
          turnMachine: {
            workAfterPrompt: () => undefined,
            steer: false,
            silentLimit: Duration.minutes(5),
          },
        },
        decodeCursorSettings({ enabled: true, binaryPath: mockBinary }),
        {
          turnMachineSeams: (seam) =>
            seam.point === "outcomeRead"
              ? Deferred.succeed(outcomeReadReached, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseOutcomeRead)),
                )
              : Effect.void,
          promptSuggestions: {
            shouldSuggest: () => Effect.succeed(true),
            sample: () =>
              Effect.sync(() => {
                sampleCalls += 1;
                return "Should not run after interrupt";
              }),
          },
        },
      );

      const events = yield* Queue.unbounded<ProviderRuntimeEvent>();
      const allEvents: Array<ProviderRuntimeEvent> = [];
      const eventFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          allEvents.push(event);
        }).pipe(Effect.andThen(Queue.offer(events, event)), Effect.asVoid),
      ).pipe(Effect.forkScoped);

      const threadId = ThreadId.make("acp-machine-interrupt-suggestion-thread");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId,
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId,
        input: "Refactor the helper",
        suggestNextMessage: true,
      });

      // Hold the turn at outcomeRead, interrupt it, then let the answered
      // outcome settle as completed. The interrupt must suppress suggestions.
      yield* Deferred.await(outcomeReadReached).pipe(Effect.timeout("5 seconds"));
      yield* adapter.interruptTurn(threadId);
      yield* Deferred.succeed(releaseOutcomeRead, undefined);

      yield* Effect.gen(function* () {
        while (true) {
          const next = yield* Queue.take(events);
          if (next.type === "turn.completed" && next.turnId === turn.turnId) return;
        }
      }).pipe(Effect.timeout("5 seconds"));

      yield* adapter.stopSession(threadId);
      yield* Fiber.interrupt(eventFiber);

      assert.equal(sampleCalls, 0);
      assert.equal(
        allEvents.some((event) => event.type === "turn.prompt-suggestion.updated"),
        false,
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "threadlines-acp-machine-suggestions-test-",
        }).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

it.live(
  "advertises session.promptSuggestions only on eligible sessions and handles native updates during turns",
  () =>
    Effect.gen(function* () {
      const tempDir = yield* Effect.promise(() =>
        mkdtemp(path.join(os.tmpdir(), "acp-native-suggestions-")),
      );
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      const argvLogPath = path.join(tempDir, "argv.txt");
      yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));

      const mockBinary = yield* Effect.promise(() =>
        makeProbeWrapper(requestLogPath, argvLogPath, {
          T3_ACP_PROMPT_RESPONSE_TEXT: "Done implementing the feature.",
          T3_ACP_EMIT_PROMPT_SUGGESTION_DURING: "Run the unit tests",
        }),
      );

      let sampleCalls = 0;
      let nativeEnabled = true;
      const adapter = yield* makeAcpAdapter(
        { ...CURSOR_ACP_DESCRIPTOR, standbyWarmUp: true },
        decodeCursorSettings({ enabled: true, binaryPath: mockBinary }),
        {
          promptSuggestions: {
            nativeEnabled: Effect.sync(() => nativeEnabled),
            shouldSuggest: () => Effect.succeed(true),
            sample: () =>
              Effect.sync(() => {
                sampleCalls += 1;
                return "Fallback should not run";
              }),
          },
        },
      );

      const events = yield* Queue.unbounded<ProviderRuntimeEvent>();
      const allEvents: Array<ProviderRuntimeEvent> = [];
      const eventFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          allEvents.push(event);
        }).pipe(Effect.andThen(Queue.offer(events, event)), Effect.asVoid),
      ).pipe(Effect.forkScoped);

      const waitForEvent = (predicate: (event: ProviderRuntimeEvent) => boolean) =>
        Effect.gen(function* () {
          while (true) {
            const next = yield* Queue.take(events);
            if (predicate(next)) return next;
          }
        }).pipe(Effect.timeout("5 seconds"));

      // 1. Normal interactive session advertises clientCapabilities.session.promptSuggestions: {}.
      const normalThread = ThreadId.make("acp-native-suggestions-normal");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: normalThread,
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });

      const userTurn = yield* adapter.sendTurn({
        threadId: normalThread,
        input: "Implement the feature",
        suggestNextMessage: true,
      });
      const suggestionEvent = yield* waitForEvent(
        (event) =>
          event.type === "turn.prompt-suggestion.updated" && event.turnId === userTurn.turnId,
      );
      assert.equal(suggestionEvent.type, "turn.prompt-suggestion.updated");
      if (suggestionEvent.type === "turn.prompt-suggestion.updated") {
        assert.equal(suggestionEvent.payload.suggestion, "Run the unit tests");
      }
      assert.equal(sampleCalls, 0);

      // Non-user turn drops native prompt_suggestions_update.
      const autoTurn = yield* adapter.sendTurn({
        threadId: normalThread,
        input: "Background check",
      });
      yield* waitForEvent(
        (event) => event.type === "turn.completed" && event.turnId === autoTurn.turnId,
      );
      yield* Effect.sleep(Duration.millis(25));
      assert.equal(
        allEvents.some(
          (event) =>
            event.type === "turn.prompt-suggestion.updated" && event.turnId === autoTurn.turnId,
        ),
        false,
      );
      yield* adapter.stopSession(normalThread);

      // 2. Warm-up + startSession with promptSuggestions: false skips standby warm-up
      // and does NOT advertise session.promptSuggestions.
      const suppressedThread = ThreadId.make("acp-native-suggestions-suppressed");
      yield* adapter.warmUpStandby!({
        provider: ProviderDriverKind.make("cursor"),
        threadId: suppressedThread,
        cwd: process.cwd(),
        runtimeMode: "full-access",
        promptSuggestions: false,
      });
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: suppressedThread,
        cwd: process.cwd(),
        runtimeMode: "full-access",
        promptSuggestions: false,
      });
      yield* adapter.stopSession(suppressedThread);

      // 3. Session started while nativeEnabled is false does NOT advertise session.promptSuggestions.
      nativeEnabled = false;
      const disabledThread = ThreadId.make("acp-native-suggestions-disabled");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: disabledThread,
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      yield* adapter.stopSession(disabledThread);

      const rawLog = yield* Effect.promise(() => readFile(requestLogPath, "utf8"));
      const initRequests = rawLog
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as { method?: string; params?: any })
        .filter((msg) => msg.method === "initialize");

      assert.equal(initRequests.length, 3);
      assert.deepEqual(initRequests[0]?.params?.clientCapabilities?.session?.promptSuggestions, {});
      assert.equal(
        initRequests[1]?.params?.clientCapabilities?.session?.promptSuggestions,
        undefined,
      );
      assert.equal(
        initRequests[2]?.params?.clientCapabilities?.session?.promptSuggestions,
        undefined,
      );

      yield* Fiber.interrupt(eventFiber);
      yield* Effect.promise(() => rm(tempDir, { recursive: true, force: true }));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "threadlines-acp-native-suggestions-during-",
        }).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

it.live(
  "handles async native prompt_suggestions_update, fallback withdrawal, withdrawal while disabled, and silent goal clear",
  () =>
    Effect.gen(function* () {
      // Scenario A: Async native update cancels in-flight fallback and emits native suggestion.
      const asyncBinary = yield* Effect.promise(() =>
        makeMockAgentWrapper({
          T3_ACP_PROMPT_RESPONSE_TEXT: "Updated the API.",
          T3_ACP_EMIT_PROMPT_SUGGESTION_AFTER: "Add API tests",
          T3_ACP_PROMPT_SUGGESTION_AFTER_DELAY_MS: "300",
        }),
      );
      const fallbackStarted = yield* Deferred.make<void>();
      const releaseFallback = yield* Deferred.make<void>();
      const asyncAdapter = yield* makeAcpAdapter(
        CURSOR_ACP_DESCRIPTOR,
        decodeCursorSettings({ enabled: true, binaryPath: asyncBinary }),
        {
          promptSuggestions: {
            shouldSuggest: () => Effect.succeed(true),
            sample: () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(fallbackStarted, undefined);
                yield* Deferred.await(releaseFallback);
                return "Fallback text that must lose";
              }),
          },
        },
      );
      const asyncEvents = yield* Queue.unbounded<ProviderRuntimeEvent>();
      const allAsyncEvents: Array<ProviderRuntimeEvent> = [];
      const asyncFiber = yield* Stream.runForEach(asyncAdapter.streamEvents, (event) =>
        Effect.sync(() => {
          allAsyncEvents.push(event);
        }).pipe(Effect.andThen(Queue.offer(asyncEvents, event)), Effect.asVoid),
      ).pipe(Effect.forkScoped);

      const asyncThread = ThreadId.make("acp-native-async-thread");
      yield* asyncAdapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: asyncThread,
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      const asyncTurn = yield* asyncAdapter.sendTurn({
        threadId: asyncThread,
        input: "Update the API",
        suggestNextMessage: true,
      });
      yield* Deferred.await(fallbackStarted).pipe(Effect.timeout("5 seconds"));
      const nativeEvent = yield* Effect.gen(function* () {
        while (true) {
          const next = yield* Queue.take(asyncEvents);
          if (next.type === "turn.prompt-suggestion.updated" && next.turnId === asyncTurn.turnId) {
            return next;
          }
        }
      }).pipe(Effect.timeout("5 seconds"));
      if (nativeEvent.type === "turn.prompt-suggestion.updated") {
        assert.equal(nativeEvent.payload.suggestion, "Add API tests");
      }
      yield* Deferred.succeed(releaseFallback, undefined);
      yield* Effect.sleep(Duration.millis(30));
      const asyncSuggestions = allAsyncEvents.filter(
        (event) =>
          event.type === "turn.prompt-suggestion.updated" && event.turnId === asyncTurn.turnId,
      );
      assert.equal(asyncSuggestions.length, 1);
      yield* asyncAdapter.stopSession(asyncThread);
      yield* Fiber.interrupt(asyncFiber);

      // Scenario B: Fallback publishes first, then native empty list [] withdraws it (even while nativeEnabled is off).
      const withdrawBinary = yield* Effect.promise(() =>
        makeMockAgentWrapper({
          T3_ACP_PROMPT_RESPONSE_TEXT: "Checked the logs.",
          T3_ACP_WITHDRAW_PROMPT_SUGGESTION_AFTER_MS: "200",
        }),
      );
      let nativeEnabled = true;
      const withdrawAdapter = yield* makeAcpAdapter(
        CURSOR_ACP_DESCRIPTOR,
        decodeCursorSettings({ enabled: true, binaryPath: withdrawBinary }),
        {
          promptSuggestions: {
            nativeEnabled: Effect.sync(() => nativeEnabled),
            shouldSuggest: () => Effect.succeed(true),
            sample: () => Effect.succeed("Fallback suggestion"),
          },
        },
      );
      const withdrawEvents = yield* Queue.unbounded<ProviderRuntimeEvent>();
      const withdrawFiber = yield* Stream.runForEach(withdrawAdapter.streamEvents, (event) =>
        Queue.offer(withdrawEvents, event).pipe(Effect.asVoid),
      ).pipe(Effect.forkScoped);

      const withdrawThread = ThreadId.make("acp-native-withdraw-thread");
      yield* withdrawAdapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: withdrawThread,
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      const withdrawTurn = yield* withdrawAdapter.sendTurn({
        threadId: withdrawThread,
        input: "Check logs",
        suggestNextMessage: true,
      });
      const fallbackPublished = yield* Effect.gen(function* () {
        while (true) {
          const next = yield* Queue.take(withdrawEvents);
          if (
            next.type === "turn.prompt-suggestion.updated" &&
            next.turnId === withdrawTurn.turnId
          ) {
            return next;
          }
        }
      }).pipe(Effect.timeout("5 seconds"));
      if (fallbackPublished.type === "turn.prompt-suggestion.updated") {
        assert.equal(fallbackPublished.payload.suggestion, "Fallback suggestion");
      }
      // Turn the setting off before the agent's empty-list withdrawal arrives.
      nativeEnabled = false;
      const withdrawalEvent = yield* Effect.gen(function* () {
        while (true) {
          const next = yield* Queue.take(withdrawEvents);
          if (
            next.type === "turn.prompt-suggestion.updated" &&
            next.turnId === withdrawTurn.turnId &&
            next.payload.suggestion === null
          ) {
            return next;
          }
        }
      }).pipe(Effect.timeout("5 seconds"));
      assert.equal(withdrawalEvent.type, "turn.prompt-suggestion.updated");
      yield* withdrawAdapter.stopSession(withdrawThread);
      yield* Fiber.interrupt(withdrawFiber);

      // Scenario C: Silent goal clear while idle invalidates lastSuggestionTarget so a late update does not attach to the prior user turn.
      const goalClearBinary = yield* Effect.promise(() =>
        makeMockAgentWrapper({
          T3_ACP_PROMPT_RESPONSE_TEXT: "Goal cleared.",
          T3_ACP_EMIT_PROMPT_SUGGESTION_AFTER: "Stale goal clear hint",
          T3_ACP_PROMPT_SUGGESTION_AFTER_DELAY_MS: "40",
        }),
      );
      const goalDescriptor = {
        ...CURSOR_ACP_DESCRIPTOR,
        threadGoals: {
          capabilities: {
            pause: false,
            tokenBudget: false,
            progress: "checks" as const,
          },
          setGoal: () => ({ prompt: "/goal test", startsWorkTurn: true }),
          clearGoal: () => ({ prompt: "/goal clear", startsWorkTurn: false }),
        },
      };
      const goalAdapter = yield* makeAcpAdapter(
        goalDescriptor,
        decodeCursorSettings({ enabled: true, binaryPath: goalClearBinary }),
      );
      const goalEvents = yield* Queue.unbounded<ProviderRuntimeEvent>();
      const allGoalEvents: Array<ProviderRuntimeEvent> = [];
      const goalFiber = yield* Stream.runForEach(goalAdapter.streamEvents, (event) =>
        Effect.sync(() => {
          allGoalEvents.push(event);
        }).pipe(Effect.andThen(Queue.offer(goalEvents, event)), Effect.asVoid),
      ).pipe(Effect.forkScoped);

      const goalThread = ThreadId.make("acp-native-goal-clear-thread");
      yield* goalAdapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: goalThread,
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      const firstGoalTurn = yield* goalAdapter.sendTurn({
        threadId: goalThread,
        input: "Initial user prompt",
        suggestNextMessage: true,
      });
      // Wait for the first turn's suggestion to land cleanly.
      yield* Effect.gen(function* () {
        while (true) {
          const next = yield* Queue.take(goalEvents);
          if (
            next.type === "turn.prompt-suggestion.updated" &&
            next.turnId === firstGoalTurn.turnId
          ) {
            return;
          }
        }
      }).pipe(Effect.timeout("5 seconds"));
      const countBeforeGoalClear = allGoalEvents.filter(
        (event) => event.type === "turn.prompt-suggestion.updated",
      ).length;
      assert.equal(countBeforeGoalClear, 1);

      // Run silent goal clear while idle: it must withdraw the published hint
      // for `firstGoalTurn` and ignore the agent's delayed suggestion after `/goal clear`.
      yield* goalAdapter.clearThreadGoal!(goalThread);
      const goalClearWithdrawal = yield* Effect.gen(function* () {
        while (true) {
          const next = yield* Queue.take(goalEvents);
          if (
            next.type === "turn.prompt-suggestion.updated" &&
            next.turnId === firstGoalTurn.turnId &&
            next.payload.suggestion === null
          ) {
            return next;
          }
        }
      }).pipe(Effect.timeout("5 seconds"));
      assert.equal(goalClearWithdrawal.type, "turn.prompt-suggestion.updated");
      yield* Effect.sleep(Duration.millis(120));
      const suggestionsAfterGoalClear = allGoalEvents.filter(
        (event) => event.type === "turn.prompt-suggestion.updated",
      );
      assert.deepEqual(
        suggestionsAfterGoalClear.map((event) =>
          event.type === "turn.prompt-suggestion.updated" ? event.payload.suggestion : undefined,
        ),
        ["Stale goal clear hint", null],
      );

      yield* goalAdapter.stopSession(goalThread);
      yield* Fiber.interrupt(goalFiber);

      // Scenario D: Non-empty native prompt_suggestions_update whose candidates are
      // all locally rejected does NOT suppress the fallback sampler.
      const unusableNativeBinary = yield* Effect.promise(() =>
        makeMockAgentWrapper({
          T3_ACP_PROMPT_RESPONSE_TEXT: "Done checking.",
          T3_ACP_EMIT_PROMPT_SUGGESTION_DURING: "Thanks!",
        }),
      );
      let unusableFallbackCalls = 0;
      const unusableAdapter = yield* makeAcpAdapter(
        CURSOR_ACP_DESCRIPTOR,
        decodeCursorSettings({ enabled: true, binaryPath: unusableNativeBinary }),
        {
          promptSuggestions: {
            nativeEnabled: Effect.succeed(true),
            shouldSuggest: () => Effect.succeed(true),
            sample: () =>
              Effect.sync(() => {
                unusableFallbackCalls += 1;
                return "Commit the fix";
              }),
          },
        },
      );
      const unusableEvents = yield* Queue.unbounded<ProviderRuntimeEvent>();
      const unusableFiber = yield* Stream.runForEach(unusableAdapter.streamEvents, (event) =>
        Queue.offer(unusableEvents, event).pipe(Effect.asVoid),
      ).pipe(Effect.forkScoped);

      const unusableThread = ThreadId.make("acp-native-unusable-fallback-thread");
      yield* unusableAdapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: unusableThread,
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      const unusableTurn = yield* unusableAdapter.sendTurn({
        threadId: unusableThread,
        input: "Check status",
        suggestNextMessage: true,
      });
      const fallbackAfterUnusable = yield* Effect.gen(function* () {
        while (true) {
          const next = yield* Queue.take(unusableEvents);
          if (
            next.type === "turn.prompt-suggestion.updated" &&
            next.turnId === unusableTurn.turnId
          ) {
            return next;
          }
        }
      }).pipe(Effect.timeout("5 seconds"));
      assert.equal(unusableFallbackCalls, 1);
      if (fallbackAfterUnusable.type === "turn.prompt-suggestion.updated") {
        assert.equal(fallbackAfterUnusable.payload.suggestion, "Commit the fix");
      }
      yield* unusableAdapter.stopSession(unusableThread);
      yield* Fiber.interrupt(unusableFiber);

      // Scenario E: Buffered and async native suggestions respect suggestionReady (e.g. plan mode / queued follow-up).
      const gatedNativeBinary = yield* Effect.promise(() =>
        makeMockAgentWrapper({
          T3_ACP_PROMPT_RESPONSE_TEXT: "Finished.",
          T3_ACP_EMIT_PROMPT_SUGGESTION_DURING: "Buffered native hint",
          T3_ACP_EMIT_PROMPT_SUGGESTION_AFTER: "Async native hint",
          T3_ACP_PROMPT_SUGGESTION_AFTER_DELAY_MS: "20",
        }),
      );
      const gatedAdapter = yield* makeAcpAdapter(
        CURSOR_ACP_DESCRIPTOR,
        decodeCursorSettings({ enabled: true, binaryPath: gatedNativeBinary }),
        {
          promptSuggestions: {
            nativeEnabled: Effect.succeed(true),
            shouldSuggest: () => Effect.succeed(true),
            sample: () => Effect.succeed("Should not run"),
          },
        },
      );
      const gatedEvents: Array<ProviderRuntimeEvent> = [];
      const gatedFiber = yield* Stream.runForEach(gatedAdapter.streamEvents, (event) =>
        Effect.sync(() => {
          gatedEvents.push(event);
        }),
      ).pipe(Effect.forkScoped);

      const gatedThread = ThreadId.make("acp-native-ready-gated-thread");
      yield* gatedAdapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: gatedThread,
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      yield* gatedAdapter.sendTurn({
        threadId: gatedThread,
        input: "Work before thread becomes ineligible",
        suggestNextMessage: true,
        suggestionReady: Effect.succeed(false),
      });
      yield* Effect.sleep(Duration.millis(200));
      assert.equal(
        gatedEvents.some((event) => event.type === "turn.prompt-suggestion.updated"),
        false,
      );
      yield* gatedAdapter.stopSession(gatedThread);
      yield* Fiber.interrupt(gatedFiber);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "threadlines-acp-native-suggestions-async-",
        }).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

it.effect(
  "sends standing instructions via systemPromptAppend and page assets via additionalDirectories when advertised, and falls back otherwise",
  () =>
    Effect.gen(function* () {
      const tempDir = yield* Effect.promise(() =>
        mkdtemp(path.join(os.tmpdir(), "acp-system-prompt-")),
      );
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      const argvLogPath = path.join(tempDir, "argv.txt");
      yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));

      const supportedBinary = yield* Effect.promise(() =>
        makeProbeWrapper(requestLogPath, argvLogPath, {
          T3_ACP_ADVERTISE_HTTP_MCP: "1",
          T3_ACP_ADVERTISE_RESUME: "1",
          T3_ACP_ADVERTISE_ADDITIONAL_DIRECTORIES: "1",
          T3_ACP_ADVERTISE_SYSTEM_PROMPT_APPEND: "1",
        }),
      );
      const legacyBinary = yield* Effect.promise(() =>
        makeProbeWrapper(requestLogPath, argvLogPath, {
          T3_ACP_ADVERTISE_HTTP_MCP: "1",
        }),
      );

      const antigravityStyleDescriptor = {
        ...CURSOR_ACP_DESCRIPTOR,
        systemPromptAppend: {
          previewPanelProvider: "antigravity" as const,
          mcpToolPrefix: (serverName: string) => `mcp_${serverName}_`,
          buildSessionMeta: (
            initializeResult: Parameters<typeof antigravitySupportsSystemPromptAppend>[0],
            append: string,
          ) =>
            antigravitySupportsSystemPromptAppend(initializeResult) && append.trim().length > 0
              ? { antigravity: { systemPrompt: { append } } }
              : undefined,
        },
      };

      const runOneTurn = (
        adapter: AcpAdapterShape,
        threadId: ThreadId,
        startInput: {
          readonly cwd?: string;
          readonly prompt?: string;
          readonly projectInstructions?: string;
          readonly resumeCursor?: unknown;
          readonly agentPages?: boolean;
          readonly commandRequests?: boolean;
          readonly deviceTools?: boolean;
          readonly roomTools?: boolean;
          readonly scheduleTools?: boolean;
        },
      ) =>
        Effect.gen(function* () {
          const { cwd = process.cwd(), prompt = "hello mock", ...rest } = startInput;
          yield* adapter.startSession({
            provider: ProviderDriverKind.make("cursor"),
            threadId,
            cwd,
            runtimeMode: "full-access",
            ...rest,
          });
          const done = yield* adapter.streamEvents.pipe(
            Stream.takeUntil((event) => event.type === "turn.completed"),
            Stream.runDrain,
            Effect.forkChild,
          );
          yield* adapter.sendTurn({ threadId, input: prompt, attachments: [] });
          yield* Fiber.join(done);
          const cursor = (yield* adapter.listSessions()).find(
            (session) => session.threadId === threadId,
          )?.resumeCursor;
          yield* adapter.stopSession(threadId);
          return cursor;
        });

      const supportedAdapter = yield* makeAcpAdapter(
        antigravityStyleDescriptor,
        decodeCursorSettings({ enabled: true, binaryPath: supportedBinary }),
      );
      const legacyAdapter = yield* makeAcpAdapter(
        antigravityStyleDescriptor,
        decodeCursorSettings({ enabled: true, binaryPath: legacyBinary }),
      );
      const threadId = ThreadId.make("acp-system-prompt-thread");
      const briefV1 = "Use vp for every test run.";
      const briefV2 = "Use vp for every test run. Always check dark mode.";
      const briefWithNotes = `${briefV1}\n\n${PROJECT_NOTE_WRITE_INSTRUCTION}`;

      const cursorAfterNew = yield* runOneTurn(supportedAdapter, threadId, {
        projectInstructions: briefV1,
        agentPages: true,
        commandRequests: true,
        deviceTools: true,
        roomTools: true,
        scheduleTools: true,
      });

      yield* runOneTurn(supportedAdapter, threadId, {
        projectInstructions: briefV2,
        resumeCursor: cursorAfterNew,
        agentPages: true,
      });

      // Real legacy session (older CLI without `systemPrompt.append`) starts
      // with brief + project notes in Turn 1, then upgrades to the newer CLI:
      // 1) Brief cleared while `projectNotes` instruction remains, with `/plan`
      //    as the first prompt: `_meta` immediately supersedes the Turn-1 brief.
      // 2) Notes turned off too (empty instructions): `_meta` carries the
      //    cleared note immediately without deferring to a user-message preface.
      const legacyThreadId = ThreadId.make("acp-legacy-upgrade-thread");
      const legacyCursor = yield* runOneTurn(legacyAdapter, legacyThreadId, {
        projectInstructions: briefWithNotes,
        roomTools: true,
        agentPages: true,
      });
      const upgradedNotesOnlyCursor = yield* runOneTurn(supportedAdapter, legacyThreadId, {
        projectInstructions: PROJECT_NOTE_WRITE_INSTRUCTION,
        resumeCursor: legacyCursor,
        roomTools: true,
        prompt: "/plan refactor auth",
      });
      yield* runOneTurn(supportedAdapter, legacyThreadId, {
        resumeCursor: upgradedNotesOnlyCursor,
      });

      // Symlinked cwd pointing to the thread's page assets folder: must not
      // duplicate the workspace root in `additionalDirectories`.
      const symlinkThreadId = ThreadId.make("acp-symlink-cwd-thread");
      const realAssetsDir = yield* ensurePageAssetsDir(symlinkThreadId);
      const symlinkCwd = path.join(tempDir, "assets-link");
      yield* Effect.promise(() =>
        symlink(realAssetsDir, symlinkCwd, process.platform === "win32" ? "junction" : "dir"),
      );
      yield* runOneTurn(supportedAdapter, symlinkThreadId, {
        cwd: symlinkCwd,
        agentPages: true,
      });

      const logged = yield* Effect.promise(() => readJsonLines(requestLogPath));
      const newSessions = logged.filter((entry) => entry.method === "session/new");
      const resumeSessions = logged.filter((entry) => entry.method === "session/resume");
      const prompts = logged
        .filter((entry) => entry.method === "session/prompt")
        .map((entry) =>
          (entry.params as { prompt: Array<{ text?: string }> }).prompt
            .map((part) => part.text ?? "")
            .join(""),
        );

      assert.equal(newSessions.length, 3);
      const supportedNewParams = newSessions[0]!.params as {
        readonly _meta?: {
          readonly antigravity?: { readonly systemPrompt?: { readonly append?: string } };
        };
        readonly additionalDirectories?: ReadonlyArray<string>;
      };
      const appendNew = supportedNewParams._meta?.antigravity?.systemPrompt?.append ?? "";
      assert.include(appendNew, "mcp_threadlines_browser_browser_snapshot");
      assert.include(appendNew, "mcp_threadlines_pages_show_page");
      assert.include(appendNew, "mcp_threadlines_commands_ask_user_to_run");
      assert.include(appendNew, "mcp_threadlines_device_device_open");
      assert.include(appendNew, "mcp_threadlines_room_schedule_create");
      assert.include(appendNew, "mcp_threadlines_room_app_guide");
      assert.include(appendNew, PROGRESS_NOTE_INSTRUCTIONS);
      assert.include(appendNew, FILE_LINK_INSTRUCTIONS);
      assert.isTrue(appendNew.endsWith(briefV1));

      assert.equal(supportedNewParams.additionalDirectories?.length, 1);
      assert.include(supportedNewParams.additionalDirectories![0]!, PAGE_ASSETS_DIR_NAME);
      assert.notInclude(supportedNewParams.additionalDirectories![0]!, "attachments");

      // Legacy fallback binary gets neither `_meta` nor `additionalDirectories`.
      const legacyNewParams = newSessions[1]!.params as {
        readonly _meta?: unknown;
        readonly additionalDirectories?: unknown;
      };
      assert.isUndefined(legacyNewParams._meta);
      assert.isUndefined(legacyNewParams.additionalDirectories);

      // Symlinked cwd matching pageAssetsDir omits `additionalDirectories`.
      const symlinkNewParams = newSessions[2]!.params as {
        readonly additionalDirectories?: ReadonlyArray<string>;
      };
      assert.isUndefined(symlinkNewParams.additionalDirectories);

      // Resumes:
      // 0: normal resume with updated brief + agentPages
      // 1: upgraded legacy session with brief cleared, notes kept -> superseded note in `_meta`
      // 2: upgraded legacy session with instructions empty -> cleared note in `_meta`
      assert.equal(resumeSessions.length, 3);
      const resumeV2Params = resumeSessions[0]!.params as {
        readonly _meta?: {
          readonly antigravity?: { readonly systemPrompt?: { readonly append?: string } };
        };
        readonly additionalDirectories?: ReadonlyArray<string>;
      };
      assert.isTrue(
        (resumeV2Params._meta?.antigravity?.systemPrompt?.append ?? "").endsWith(briefV2),
      );
      assert.equal(resumeV2Params.additionalDirectories?.length, 1);
      assert.include(resumeV2Params.additionalDirectories![0]!, PAGE_ASSETS_DIR_NAME);

      const resumeSupersededParams = resumeSessions[1]!.params as {
        readonly _meta?: {
          readonly antigravity?: { readonly systemPrompt?: { readonly append?: string } };
        };
        readonly additionalDirectories?: ReadonlyArray<string>;
      };
      const appendSuperseded =
        resumeSupersededParams._meta?.antigravity?.systemPrompt?.append ?? "";
      assert.include(appendSuperseded, PROJECT_BRIEF_SUPERSEDED_NOTE);
      assert.isTrue(appendSuperseded.endsWith(PROJECT_NOTE_WRITE_INSTRUCTION));
      assert.isUndefined(resumeSupersededParams.additionalDirectories);

      const resumeClearedParams = resumeSessions[2]!.params as {
        readonly _meta?: {
          readonly antigravity?: { readonly systemPrompt?: { readonly append?: string } };
        };
      };
      assert.isTrue(
        (resumeClearedParams._meta?.antigravity?.systemPrompt?.append ?? "").endsWith(
          PROJECT_BRIEF_CLEARED_NOTE,
        ),
      );

      // Prompts: only the legacy binary prepends the brief to Turn 1; upgraded
      // sessions deliver superseding/cleared instructions in `_meta`, so even
      // `/plan` runs immediately with no preface.
      assert.deepEqual(prompts, [
        "hello mock",
        "hello mock",
        `${briefWithNotes}\n\nhello mock`,
        "/plan refactor auth",
        "hello mock",
        "hello mock",
      ]);

      // Lockdown sends only file-link instructions (never brief or tool guides).
      const lockdownAppend = buildAcpSystemPromptAppend({
        lockdown: true,
        previewPanelProvider: "antigravity",
        mcpToolPrefix: (serverName) => `mcp_${serverName}_`,
        browserAttached: true,
        pageAssetsDir: "/tmp/page-assets/thread",
        commandRequests: true,
        deviceTools: true,
        scheduleTools: true,
        guide: true,
        managedWorktree: true,
        projectInstructions: briefV1,
      });
      assert.equal(lockdownAppend, FILE_LINK_INSTRUCTIONS);

      // Compact deferred tool mode points on-demand tools at per-endpoint tool_help/tool_call
      // while keeping up-front page, guide, browser, command, and device tools direct.
      const compactAppend = buildAcpSystemPromptAppend({
        lockdown: false,
        previewPanelProvider: "antigravity",
        mcpToolPrefix: (serverName) => `mcp_${serverName}_`,
        browserAttached: true,
        pageAssetsDir: "/tmp/page-assets/thread",
        commandRequests: true,
        deviceTools: true,
        scheduleTools: true,
        guide: true,
        compactDeferredTools: true,
        managedWorktree: true,
        projectInstructions: briefV1,
      });
      assert.include(compactAppend, "mcp_threadlines_browser_browser_snapshot");
      assert.include(compactAppend, "mcp_threadlines_pages_show_page");
      assert.include(compactAppend, "mcp_threadlines_pages_tool_help");
      assert.include(compactAppend, "mcp_threadlines_pages_tool_call");
      assert.notInclude(compactAppend, "mcp_threadlines_pages_preview_theme");
      assert.include(compactAppend, "mcp_threadlines_room_app_guide");
      assert.include(compactAppend, "mcp_threadlines_room_secret_request");
      assert.include(compactAppend, "mcp_threadlines_room_tool_help");
      assert.include(compactAppend, "mcp_threadlines_room_tool_call");
      assert.notInclude(compactAppend, "mcp_threadlines_room_schedule_create");
      assert.notInclude(compactAppend, "mcp_threadlines_room_settings_change");
      assert.isTrue(compactAppend.endsWith(briefV1));

      // Guide-only sessions omit room dispatcher instructions when no deferred room tools are granted.
      const guideOnlyCompactAppend = buildAcpSystemPromptAppend({
        lockdown: false,
        previewPanelProvider: "antigravity",
        mcpToolPrefix: (serverName) => `mcp_${serverName}_`,
        browserAttached: true,
        pageAssetsDir: "/tmp/page-assets/thread",
        commandRequests: false,
        deviceTools: false,
        scheduleTools: false,
        guide: true,
        roomGuideOnly: true,
        compactDeferredTools: true,
        managedWorktree: false,
      });
      assert.include(guideOnlyCompactAppend, "mcp_threadlines_room_app_guide");
      assert.notInclude(guideOnlyCompactAppend, "mcp_threadlines_room_tool_help");
      assert.notInclude(guideOnlyCompactAppend, "mcp_threadlines_room_tool_call");
      assert.include(guideOnlyCompactAppend, "mcp_threadlines_pages_tool_help");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "threadlines-acp-system-prompt-test-",
        }).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

it.live(
  "toggles compactDeferredMcpTools by initialize version and merges eagerMcpServers across cold and standby starts",
  () =>
    Effect.gen(function* () {
      const tempDir = yield* Effect.promise(() =>
        mkdtemp(path.join(os.tmpdir(), "acp-eager-mcp-")),
      );
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      const argvLogPath = path.join(tempDir, "argv.txt");
      yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));

      const v1526Binary = yield* Effect.promise(() =>
        makeProbeWrapper(requestLogPath, argvLogPath, {
          T3_ACP_ADVERTISE_HTTP_MCP: "1",
          T3_ACP_ADVERTISE_SYSTEM_PROMPT_APPEND: "1",
          T3_ACP_AGENT_INFO: JSON.stringify({ name: "agy", version: "1.5.26" }),
        }),
      );
      const v1526NoPromptBinary = yield* Effect.promise(() =>
        makeProbeWrapper(requestLogPath, argvLogPath, {
          T3_ACP_ADVERTISE_HTTP_MCP: "1",
          T3_ACP_AGENT_INFO: JSON.stringify({ name: "agy", version: "1.5.26" }),
        }),
      );
      const v1525Binary = yield* Effect.promise(() =>
        makeProbeWrapper(requestLogPath, argvLogPath, {
          T3_ACP_ADVERTISE_HTTP_MCP: "1",
          T3_ACP_ADVERTISE_SYSTEM_PROMPT_APPEND: "1",
          T3_ACP_AGENT_INFO: JSON.stringify({ name: "agy", version: "1.5.25" }),
        }),
      );

      const antigravityStyleDescriptor = {
        ...CURSOR_ACP_DESCRIPTOR,
        standbyWarmUp: true,
        standbyPoolScope: "thread" as const,
        compactDeferredMcpTools: (
          initializeResult: Parameters<typeof antigravitySupportsNativeLazyMcp>[0],
        ) => !antigravitySupportsNativeLazyMcp(initializeResult),
        buildEagerMcpSessionMeta: (
          initializeResult: Parameters<typeof antigravitySupportsNativeLazyMcp>[0],
          eagerMcpServerNames: ReadonlyArray<string>,
        ) =>
          antigravitySupportsNativeLazyMcp(initializeResult) && eagerMcpServerNames.length > 0
            ? { antigravity: { eagerMcpServers: [...eagerMcpServerNames] } }
            : undefined,
        resolveSessionMcpServers: () =>
          Effect.succeed([
            {
              type: "http" as const,
              name: "supabase",
              url: "https://mcp.supabase.example/mcp",
              headers: [],
            },
          ]),
        systemPromptAppend: {
          previewPanelProvider: "antigravity" as const,
          mcpToolPrefix: (serverName: string) => `mcp_${serverName}_`,
          buildSessionMeta: (
            initializeResult: Parameters<typeof antigravitySupportsSystemPromptAppend>[0],
            append: string,
          ) =>
            antigravitySupportsSystemPromptAppend(initializeResult) && append.trim().length > 0
              ? { antigravity: { systemPrompt: { append } } }
              : undefined,
        },
      };

      const readLatestRoomToken = Effect.gen(function* () {
        const logged = yield* Effect.promise(() => readJsonLines(requestLogPath));
        const latestNew = logged.findLast((entry) => entry.method === "session/new");
        const servers =
          (
            latestNew?.params as {
              readonly mcpServers?: ReadonlyArray<{
                readonly name: string;
                readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
              }>;
            }
          )?.mcpServers ?? [];
        const roomServer = servers.find((server) => server.name === "threadlines_room");
        const auth = roomServer?.headers?.find((header) => header.name === "Authorization")?.value;
        return auth?.replace(/^Bearer\s+/u, "") ?? "";
      });

      const runSessionAndInspect = (
        adapter: AcpAdapterShape,
        threadId: ThreadId,
        options?: { readonly warmUp?: boolean },
      ) =>
        Effect.gen(function* () {
          const startInput = {
            provider: ProviderDriverKind.make("cursor"),
            threadId,
            cwd: process.cwd(),
            runtimeMode: "full-access" as const,
            projectInstructions: "Always run vp lint.",
            agentPages: true,
            roomTools: true,
            scheduleTools: true,
          };
          if (options?.warmUp === true) {
            yield* adapter.warmUpStandby!(startInput);
          }
          yield* adapter.startSession(startInput);
          const token = yield* readLatestRoomToken;
          const liveScope = yield* mcpSessionRegistry.resolve(token);
          const done = yield* adapter.streamEvents.pipe(
            Stream.takeUntil((event) => event.type === "turn.completed"),
            Stream.runDrain,
            Effect.forkChild,
          );
          yield* adapter.sendTurn({ threadId, input: "hello", attachments: [] });
          yield* Fiber.join(done);
          yield* adapter.stopSession(threadId);
          return liveScope;
        });

      const adapter1526 = yield* makeAcpAdapter(
        antigravityStyleDescriptor,
        decodeCursorSettings({ enabled: true, binaryPath: v1526Binary }),
      );
      const adapter1526NoPrompt = yield* makeAcpAdapter(
        antigravityStyleDescriptor,
        decodeCursorSettings({ enabled: true, binaryPath: v1526NoPromptBinary }),
      );
      const adapter1525 = yield* makeAcpAdapter(
        antigravityStyleDescriptor,
        decodeCursorSettings({ enabled: true, binaryPath: v1525Binary }),
      );

      // 1. Cold start on 1.5.26: native lazy MCP disables compact dispatch on the credential
      //    and system prompt while merging eagerMcpServers alongside systemPrompt.append.
      const scope1526Cold = yield* runSessionAndInspect(
        adapter1526,
        ThreadId.make("acp-1526-cold"),
      );
      assert.isUndefined(scope1526Cold?.compactDeferredTools);

      // 2. Thread standby warm-up adoption on 1.5.26: same native lazy MCP behavior.
      const scope1526Standby = yield* runSessionAndInspect(
        adapter1526,
        ThreadId.make("acp-1526-standby"),
        { warmUp: true },
      );
      assert.isUndefined(scope1526Standby?.compactDeferredTools);

      // 3. 1.5.26 without systemPrompt.append capability: still sends eagerMcpServers,
      //    while keeping systemPromptApplied false so the project brief prepends to Turn 1.
      const scope1526NoPrompt = yield* runSessionAndInspect(
        adapter1526NoPrompt,
        ThreadId.make("acp-1526-no-prompt"),
      );
      assert.isUndefined(scope1526NoPrompt?.compactDeferredTools);

      // 4. Legacy 1.5.25: keeps compactDeferredTools enabled and omits eagerMcpServers.
      const scope1525 = yield* runSessionAndInspect(adapter1525, ThreadId.make("acp-1525-cold"));
      assert.isTrue(scope1525?.compactDeferredTools);

      const logged = yield* Effect.promise(() => readJsonLines(requestLogPath));
      const newSessions = logged.filter((entry) => entry.method === "session/new");
      const prompts = logged
        .filter((entry) => entry.method === "session/prompt")
        .map((entry) =>
          (entry.params as { prompt: Array<{ text?: string }> }).prompt
            .map((part) => part.text ?? "")
            .join(""),
        );

      assert.equal(newSessions.length, 4);
      type AntigravitySessionParams = {
        readonly _meta?: {
          readonly antigravity?: {
            readonly systemPrompt?: { readonly append?: string };
            readonly eagerMcpServers?: ReadonlyArray<string>;
          };
        };
      };
      const [cold1526, standby1526, noPrompt1526, cold1525] = newSessions.map(
        (entry) => entry.params as AntigravitySessionParams,
      );

      for (const params of [cold1526!, standby1526!]) {
        const append = params._meta?.antigravity?.systemPrompt?.append ?? "";
        assert.include(append, "mcp_threadlines_room_schedule_create");
        assert.notInclude(append, "mcp_threadlines_room_tool_help");
        assert.notInclude(append, "mcp_threadlines_pages_tool_help");
        assert.deepEqual(params._meta?.antigravity?.eagerMcpServers, ["supabase"]);
      }

      assert.isUndefined(noPrompt1526!._meta?.antigravity?.systemPrompt);
      assert.deepEqual(noPrompt1526!._meta?.antigravity?.eagerMcpServers, ["supabase"]);

      const append1525 = cold1525!._meta?.antigravity?.systemPrompt?.append ?? "";
      assert.include(append1525, "mcp_threadlines_room_tool_help");
      assert.include(append1525, "mcp_threadlines_pages_tool_help");
      assert.isUndefined(cold1525!._meta?.antigravity?.eagerMcpServers);

      // Only the binary without systemPrompt.append falls back to prepending the brief to Turn 1.
      assert.deepEqual(prompts, ["hello", "hello", "Always run vp lint.\n\nhello", "hello"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "threadlines-acp-eager-mcp-test-",
        }).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

it.effect("noteExtensionsChanged marks live ACP sessions stale until restarted", () =>
  Effect.gen(function* () {
    const wrapperPath = yield* Effect.promise(() => makeMockAgentWrapper());
    const adapter = yield* makeAcpAdapter(
      CURSOR_ACP_DESCRIPTOR,
      decodeCursorSettings({ enabled: true, binaryPath: wrapperPath }),
    );
    const threadId = ThreadId.make("acp-extensions-stale-thread");

    yield* adapter.startSession({
      provider: ProviderDriverKind.make("cursor"),
      threadId,
      cwd: process.cwd(),
      runtimeMode: "full-access",
    });

    const before = (yield* adapter.listSessions()).find((s) => s.threadId === threadId);
    assert.isUndefined(before?.extensionsStale);

    yield* adapter.noteExtensionsChanged!();
    const afterChange = (yield* adapter.listSessions()).find((s) => s.threadId === threadId);
    assert.equal(afterChange?.extensionsStale, true);

    // Restarting with resume clears staleness.
    yield* adapter.startSession({
      provider: ProviderDriverKind.make("cursor"),
      threadId,
      cwd: process.cwd(),
      runtimeMode: "full-access",
      resumeCursor: afterChange?.resumeCursor,
    });
    const afterRestart = (yield* adapter.listSessions()).find((s) => s.threadId === threadId);
    assert.isUndefined(afterRestart?.extensionsStale);

    yield* adapter.stopSession(threadId);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), {
        prefix: "threadlines-acp-extensions-stale-test-",
      }).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);

it.effect("routes POST /mcp/elicitation through AcpAdapter user-input events", () =>
  Effect.gen(function* () {
    const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "acp-elicit-")));
    const requestLogPath = path.join(tempDir, "requests.ndjson");
    const argvLogPath = path.join(tempDir, "argv.txt");
    yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
    const wrapperPath = yield* Effect.promise(() =>
      makeProbeWrapper(requestLogPath, argvLogPath, { T3_ACP_ADVERTISE_HTTP_MCP: "1" }),
    );
    const adapter = yield* makeAcpAdapter(
      CURSOR_ACP_DESCRIPTOR,
      decodeCursorSettings({ enabled: true, binaryPath: wrapperPath }),
    );
    const threadId = ThreadId.make("acp-mcp-elicitation-broker-thread");
    const requested = yield* Queue.unbounded<ProviderRuntimeEvent>();
    const resolvedEvents: Array<ProviderRuntimeEvent> = [];

    const streamFiber = yield* Stream.runForEach(adapter.streamEvents, (event) => {
      if (String(event.threadId) !== String(threadId)) return Effect.void;
      if (event.type === "user-input.requested") {
        return Queue.offer(requested, event).pipe(Effect.asVoid);
      }
      if (event.type === "user-input.resolved") {
        resolvedEvents.push(event);
      }
      return Effect.void;
    }).pipe(Effect.forkChild);

    yield* adapter.startSession({
      provider: ProviderDriverKind.make("cursor"),
      threadId,
      cwd: process.cwd(),
      runtimeMode: "full-access",
    });

    const requests = yield* Effect.promise(() => readJsonLines(requestLogPath));
    const sessionNew = requests.find((entry) => entry.method === "session/new");
    const mcpServers = (
      sessionNew?.params as {
        readonly mcpServers?: ReadonlyArray<{
          readonly headers?: ReadonlyArray<{ readonly value: string }>;
        }>;
      }
    )?.mcpServers;
    const authorization = mcpServers?.[0]?.headers?.[0]?.value ?? "";
    assert.match(authorization, /^Bearer \S+/);

    const { handler, dispose } = HttpRouter.toWebHandler(mcpElicitationRouteLayer);
    const endpoint = mcpElicitationEndpointUrl(3773);
    try {
      // 1. Accept with validated schema content.
      const acceptFiber = yield* Effect.promise(() =>
        handler(
          new Request(endpoint, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization,
            },
            body: JSON.stringify({
              serverName: "supabase-staging",
              params: {
                mode: "form",
                message: "Confirm destructive migration?",
                requestedSchema: {
                  type: "object",
                  properties: {
                    confirmed: { type: "boolean", title: "Confirm destructive SQL" },
                  },
                  required: ["confirmed"],
                },
              },
            }),
          }),
        ),
      ).pipe(Effect.forkChild);

      const firstPrompt = yield* Queue.take(requested);
      assert.equal(firstPrompt.type, "user-input.requested");
      if (firstPrompt.type !== "user-input.requested") {
        throw new Error("Expected user-input.requested event");
      }
      assert.equal(firstPrompt.payload.elicitation?.serverName, "supabase-staging");
      assert.equal(firstPrompt.payload.elicitation?.message, "Confirm destructive migration?");
      yield* adapter.respondToUserInput(threadId, ApprovalRequestId.make(firstPrompt.requestId!), {
        action: "accept",
        content: { confirmed: true },
      });

      const acceptRes = yield* Fiber.join(acceptFiber);
      assert.equal(acceptRes.status, 200);
      assert.deepEqual(yield* Effect.promise(() => acceptRes.json()), {
        action: "accept",
        content: { confirmed: true },
      });

      // 2. Decline returns spec-compliant decline.
      const declineFiber = yield* Effect.promise(() =>
        handler(
          new Request(endpoint, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization,
            },
            body: JSON.stringify({
              serverName: "supabase-staging",
              params: {
                mode: "form",
                message: "Confirm DROP TABLE?",
                requestedSchema: {
                  type: "object",
                  properties: {},
                },
              },
            }),
          }),
        ),
      ).pipe(Effect.forkChild);

      const secondPrompt = yield* Queue.take(requested);
      assert.equal(secondPrompt.type, "user-input.requested");
      yield* adapter.respondToUserInput(threadId, ApprovalRequestId.make(secondPrompt.requestId!), {
        action: "decline",
      });

      const declineRes = yield* Fiber.join(declineFiber);
      assert.equal(declineRes.status, 200);
      assert.deepEqual(yield* Effect.promise(() => declineRes.json()), {
        action: "decline",
      });
      assert.lengthOf(resolvedEvents, 2);

      // 3. Stopping the session unregisters the broker handler and revokes the credential.
      yield* adapter.stopSession(threadId);
      const afterStop = yield* Effect.promise(() =>
        handler(
          new Request(endpoint, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization,
            },
            body: JSON.stringify({
              serverName: "supabase-staging",
              params: { message: "Should be unauthorized" },
            }),
          }),
        ),
      );
      assert.equal(afterStop.status, 401);
    } finally {
      yield* Fiber.interrupt(streamFiber);
      yield* Effect.promise(() => dispose());
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), {
        prefix: "threadlines-acp-mcp-elicitation-test-",
      }).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);

it.live(
  "warmUpStandby pre-initializes before session/new and resumePolicy=required refuses fresh fallback",
  () =>
    Effect.gen(function* () {
      const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "acp-standby-")));
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      const argvLogPath = path.join(tempDir, "argv.txt");
      yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
      const wrapperPath = yield* Effect.promise(() =>
        makeProbeWrapper(requestLogPath, argvLogPath, { T3_ACP_FAIL_LOAD_ONCE: "1" }),
      );
      const adapter = yield* makeAcpAdapter(
        CURSOR_ACP_DESCRIPTOR,
        decodeCursorSettings({ enabled: true, binaryPath: wrapperPath }),
      );
      const threadId = ThreadId.make("acp-standby-thread");

      // Standby warm-up initializes the ACP process without calling session/new.
      yield* adapter.warmUpStandby!({
        provider: ProviderDriverKind.make("cursor"),
        threadId,
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      let beforeStart: ReadonlyArray<Record<string, unknown>> = [];
      for (let attempt = 0; attempt < 100; attempt += 1) {
        beforeStart = yield* Effect.promise(() => readJsonLines(requestLogPath));
        if (beforeStart.some((entry) => entry.method === "initialize")) break;
        yield* Effect.sleep(Duration.millis(50));
      }
      assert.equal(beforeStart.filter((entry) => entry.method === "initialize").length, 1);
      assert.equal(beforeStart.filter((entry) => entry.method === "session/new").length, 0);

      // Matching startSession adopts the standby runtime (still 1 initialize, now 1 session/new).
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId,
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      const afterStart = yield* Effect.promise(() => readJsonLines(requestLogPath));
      assert.equal(afterStart.filter((entry) => entry.method === "initialize").length, 1);
      assert.equal(afterStart.filter((entry) => entry.method === "session/new").length, 1);
      yield* adapter.stopSession(threadId);

      // resumePolicy="required" fails when session/load fails instead of opening a fresh session.
      const beforeRequired = yield* Effect.promise(() => readJsonLines(requestLogPath));
      const newCountBefore = beforeRequired.filter(
        (entry) => entry.method === "session/new",
      ).length;
      const failedResume = yield* adapter
        .startSession({
          provider: ProviderDriverKind.make("cursor"),
          threadId,
          cwd: process.cwd(),
          runtimeMode: "full-access",
          resumePolicy: "required",
          resumeCursor: { sessionId: "nonexistent-session-id" },
        })
        .pipe(Effect.result);
      assert.equal(failedResume._tag, "Failure");
      const afterRequired = yield* Effect.promise(() => readJsonLines(requestLogPath));
      assert.equal(
        afterRequired.filter((entry) => entry.method === "session/new").length,
        newCountBefore,
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "threadlines-acp-standby-test-",
        }).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

it.live(
  "thread-scoped warmUpStandby is adopted on resume and fork without spawning a second process",
  () =>
    Effect.gen(function* () {
      const tempDir = yield* Effect.promise(() =>
        mkdtemp(path.join(os.tmpdir(), "acp-thread-standby-resume-")),
      );
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      const argvLogPath = path.join(tempDir, "argv.txt");
      yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
      const wrapperPath = yield* Effect.promise(() =>
        makeProbeWrapper(requestLogPath, argvLogPath, { T3_ACP_ADVERTISE_FORK: "1" }),
      );
      const threadScopedDescriptor = {
        ...CURSOR_ACP_DESCRIPTOR,
        standbyWarmUp: true,
        standbyPoolScope: "thread" as const,
      };
      const adapter = yield* makeAcpAdapter(
        threadScopedDescriptor,
        decodeCursorSettings({ enabled: true, binaryPath: wrapperPath }),
      );

      // First establish a persisted session to resume and fork from.
      const resumeThreadId = ThreadId.make("acp-thread-standby-resume");
      const initial = yield* adapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: resumeThreadId,
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      assert.isDefined(initial.resumeCursor);
      yield* adapter.stopSession(resumeThreadId);

      // Warm a thread-scoped standby with a resumeCursor (for example, Antigravity focus/typing).
      yield* adapter.warmUpStandby!({
        provider: ProviderDriverKind.make("cursor"),
        threadId: resumeThreadId,
        cwd: process.cwd(),
        runtimeMode: "full-access",
        resumeCursor: initial.resumeCursor,
      });
      let beforeResume: ReadonlyArray<Record<string, unknown>> = [];
      for (let attempt = 0; attempt < 100; attempt += 1) {
        beforeResume = yield* Effect.promise(() => readJsonLines(requestLogPath));
        if (beforeResume.filter((entry) => entry.method === "initialize").length >= 2) break;
        yield* Effect.sleep(Duration.millis(50));
      }
      assert.equal(beforeResume.filter((entry) => entry.method === "initialize").length, 2);
      const loadsBeforeResume = beforeResume.filter(
        (entry) => entry.method === "session/load" || entry.method === "session/resume",
      ).length;

      // Resuming the thread adopts the pre-initialized thread standby (no 3rd initialize).
      const resumed = yield* adapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: resumeThreadId,
        cwd: process.cwd(),
        runtimeMode: "full-access",
        resumeCursor: initial.resumeCursor,
      });
      assert.isUndefined(resumed.resumeFailed);
      assert.equal(resumed.providerThreadId, initial.providerThreadId);
      const afterResume = yield* Effect.promise(() => readJsonLines(requestLogPath));
      assert.equal(afterResume.filter((entry) => entry.method === "initialize").length, 2);
      assert.equal(
        afterResume.filter(
          (entry) => entry.method === "session/load" || entry.method === "session/resume",
        ).length,
        loadsBeforeResume + 1,
      );
      yield* adapter.stopSession(resumeThreadId);

      // Warm a thread-scoped standby for a native fork and verify adoption runs session/fork.
      const forkThreadId = ThreadId.make("acp-thread-standby-fork");
      const forkFrom = {
        providerThreadId: initial.providerThreadId!,
        sourceResumeCursor: initial.resumeCursor,
      };
      yield* adapter.warmUpStandby!({
        provider: ProviderDriverKind.make("cursor"),
        threadId: forkThreadId,
        cwd: process.cwd(),
        runtimeMode: "full-access",
        forkFrom,
      });
      let beforeFork: ReadonlyArray<Record<string, unknown>> = [];
      for (let attempt = 0; attempt < 100; attempt += 1) {
        beforeFork = yield* Effect.promise(() => readJsonLines(requestLogPath));
        if (beforeFork.filter((entry) => entry.method === "initialize").length >= 3) break;
        yield* Effect.sleep(Duration.millis(50));
      }
      assert.equal(beforeFork.filter((entry) => entry.method === "initialize").length, 3);
      assert.equal(beforeFork.filter((entry) => entry.method === "session/fork").length, 0);

      yield* adapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: forkThreadId,
        cwd: process.cwd(),
        runtimeMode: "full-access",
        forkFrom,
      });
      const afterFork = yield* Effect.promise(() => readJsonLines(requestLogPath));
      assert.equal(afterFork.filter((entry) => entry.method === "initialize").length, 3);
      assert.equal(afterFork.filter((entry) => entry.method === "session/fork").length, 1);
      yield* adapter.stopSession(forkThreadId);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "threadlines-acp-thread-standby-resume-test-",
        }).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

it.effect(
  "forks natively via standard ACP session/fork at the latest turn, rejects mid-thread cuts before spawning, and supports persisted source cursors",
  () =>
    Effect.gen(function* () {
      const logDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "acp-fork-log-")));
      const requestLogPath = path.join(logDir, "requests.jsonl");
      const argvLogPath = path.join(logDir, "argv.log");
      const wrapperPath = yield* Effect.promise(() =>
        makeProbeWrapper(requestLogPath, argvLogPath, {
          T3_ACP_ADVERTISE_FORK: "1",
          T3_ACP_ADVERTISE_HTTP_MCP: "1",
          T3_ACP_ADVERTISE_ADDITIONAL_DIRECTORIES: "1",
        }),
      );
      const adapter = yield* makeAcpAdapter(
        CURSOR_ACP_DESCRIPTOR,
        decodeCursorSettings({ enabled: true, binaryPath: wrapperPath }),
      );
      const sourceThreadId = ThreadId.make("acp-fork-source");
      const forkThreadId = ThreadId.make("acp-fork-child");

      assert.equal(adapter.capabilities.nativeThreadFork, "supported");

      // Run two completed turns on the source session so historyBySession records both.
      const sourceSession = yield* adapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: sourceThreadId,
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      const firstWait = yield* Effect.forkChild(
        Stream.runHead(
          Stream.filter(
            adapter.streamEvents,
            (event) => event.threadId === sourceThreadId && event.type === "turn.completed",
          ),
        ),
      );
      const turn1 = yield* adapter.sendTurn({
        threadId: sourceThreadId,
        input: "turn one",
        attachments: [],
      });
      yield* Fiber.join(firstWait);

      const secondWait = yield* Effect.forkChild(
        Stream.runHead(
          Stream.filter(
            adapter.streamEvents,
            (event) => event.threadId === sourceThreadId && event.type === "turn.completed",
          ),
        ),
      );
      const turn2 = yield* adapter.sendTurn({
        threadId: sourceThreadId,
        input: "turn two",
        attachments: [],
      });
      yield* Fiber.join(secondWait);

      const sourceSnapshot = (yield* adapter.listSessions()).find(
        (entry) => entry.threadId === sourceThreadId,
      );
      const persistedSourceCursor = sourceSnapshot?.resumeCursor;
      assert.isDefined(persistedSourceCursor);

      const spawnsBeforeRefusals = (yield* Effect.promise(() => readArgvLog(argvLogPath))).length;

      // Mid-thread boundaries must fail validation BEFORE spawning a subprocess.
      const earlierTurnErr = yield* adapter
        .startSession({
          provider: ProviderDriverKind.make("cursor"),
          threadId: forkThreadId,
          cwd: process.cwd(),
          runtimeMode: "full-access",
          forkFrom: {
            providerThreadId: sourceSession.providerThreadId!,
            lastTurnId: turn1.turnId,
          },
        })
        .pipe(Effect.flip);
      assert.include(earlierTurnErr.message, "can't be forked at that turn");

      const beforeTurnErr = yield* adapter
        .startSession({
          provider: ProviderDriverKind.make("cursor"),
          threadId: forkThreadId,
          cwd: process.cwd(),
          runtimeMode: "full-access",
          forkFrom: {
            providerThreadId: sourceSession.providerThreadId!,
            beforeTurnId: turn2.turnId,
            lastTurnId: turn1.turnId,
          },
        })
        .pipe(Effect.flip);
      assert.include(beforeTurnErr.message, "can't be forked at that turn");

      assert.equal(
        (yield* Effect.promise(() => readArgvLog(argvLogPath))).length,
        spawnsBeforeRefusals,
      );

      // Forking at the latest turn calls standard ACP `session/fork` directly without
      // `session/new`, `session/resume`, or `session/load`, and does not prepend contextSeed.
      const forkedSession = yield* adapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: forkThreadId,
        cwd: process.cwd(),
        runtimeMode: "full-access",
        agentPages: true,
        contextSeed: {
          version: 1,
          fromProvider: ProviderDriverKind.make("cursor"),
          entries: [{ kind: "message", role: "user", text: "should not be prepended" }],
        },
        forkFrom: {
          providerThreadId: sourceSession.providerThreadId!,
          lastTurnId: turn2.turnId,
        },
      });
      assert.equal(forkedSession.providerThreadId, `${sourceSession.providerThreadId}-fork`);

      const forkWait = yield* Effect.forkChild(
        Stream.runHead(
          Stream.filter(
            adapter.streamEvents,
            (event) => event.threadId === forkThreadId && event.type === "turn.completed",
          ),
        ),
      );
      const turn3 = yield* adapter.sendTurn({
        threadId: forkThreadId,
        input: "continue on branch",
        attachments: [],
      });
      yield* Fiber.join(forkWait);
      assert.isDefined(turn3.turnId);

      const requests = yield* Effect.promise(() => readJsonLines(requestLogPath));
      const forkRequests = requests.filter((entry) => entry.method === "session/fork");
      assert.equal(forkRequests.length, 1);
      assert.equal(
        (forkRequests[0]?.params as { readonly sessionId?: string })?.sessionId,
        sourceSession.providerThreadId,
      );
      assert.equal(requests.filter((entry) => entry.method === "session/new").length, 1);
      assert.equal(
        requests.filter(
          (entry) => entry.method === "session/resume" || entry.method === "session/load",
        ).length,
        0,
      );
      const forkPrompt = requests.findLast((entry) => entry.method === "session/prompt")
        ?.params as { readonly sessionId?: string; readonly prompt?: Array<{ text?: string }> };
      assert.equal(forkPrompt?.sessionId, `${sourceSession.providerThreadId}-fork`);
      assert.notInclude(
        forkPrompt?.prompt?.map((part) => part.text ?? "").join("") ?? "",
        "should not be prepended",
      );

      yield* adapter.stopSession(forkThreadId);
      yield* adapter.stopSession(sourceThreadId);

      // Fresh adapter (simulating a server restart): forks via persisted sourceResumeCursor.
      const restartedAdapter = yield* makeAcpAdapter(
        CURSOR_ACP_DESCRIPTOR,
        decodeCursorSettings({ enabled: true, binaryPath: wrapperPath }),
      );
      const restartedForkId = ThreadId.make("acp-fork-after-restart");
      const restartedFork = yield* restartedAdapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: restartedForkId,
        cwd: process.cwd(),
        runtimeMode: "full-access",
        forkFrom: {
          providerThreadId: sourceSession.providerThreadId!,
          lastTurnId: turn2.turnId,
          sourceResumeCursor: persistedSourceCursor,
        },
      });
      assert.equal(restartedFork.providerThreadId, `${sourceSession.providerThreadId}-fork`);
      yield* restartedAdapter.stopSession(restartedForkId);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "threadlines-acp-standard-fork-test-",
        }).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

it.effect(
  "marks nativeThreadFork unsupported after initialize omits sessionCapabilities.fork and never falls back to session/new on fork errors",
  () =>
    Effect.gen(function* () {
      const logDir = yield* Effect.promise(() =>
        mkdtemp(path.join(os.tmpdir(), "acp-fork-unsupported-")),
      );
      const requestLogPath = path.join(logDir, "requests.jsonl");
      const argvLogPath = path.join(logDir, "argv.log");
      const noForkWrapper = yield* Effect.promise(() =>
        makeProbeWrapper(requestLogPath, argvLogPath),
      );
      const adapter = yield* makeAcpAdapter(
        CURSOR_ACP_DESCRIPTOR,
        decodeCursorSettings({ enabled: true, binaryPath: noForkWrapper }),
      );

      const firstErr = yield* adapter
        .startSession({
          provider: ProviderDriverKind.make("cursor"),
          threadId: ThreadId.make("acp-no-fork-1"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
          forkFrom: { providerThreadId: "mock-session-1" },
        })
        .pipe(Effect.flip);
      assert.isDefined(firstErr);
      assert.equal(adapter.capabilities.nativeThreadFork, "unsupported");

      // Never fell back to `session/new` when fork was unsupported.
      const requestsAfterFirst = yield* Effect.promise(() => readJsonLines(requestLogPath));
      assert.equal(requestsAfterFirst.filter((entry) => entry.method === "session/new").length, 0);

      // Second fork attempt fails immediately without spawning a subprocess.
      const spawnsBeforeSecond = (yield* Effect.promise(() => readArgvLog(argvLogPath))).length;
      const secondErr = yield* adapter
        .startSession({
          provider: ProviderDriverKind.make("cursor"),
          threadId: ThreadId.make("acp-no-fork-2"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
          forkFrom: { providerThreadId: "mock-session-1" },
        })
        .pipe(Effect.flip);
      assert.include(secondErr.message, "does not support native session forking");
      assert.equal(
        (yield* Effect.promise(() => readArgvLog(argvLogPath))).length,
        spawnsBeforeSecond,
      );

      // Agent that advertises fork but rejects `session/fork` (e.g. -32002) also fails
      // without creating a blank `session/new`.
      const failLogPath = path.join(logDir, "fail-requests.jsonl");
      const failArgvPath = path.join(logDir, "fail-argv.log");
      const failForkWrapper = yield* Effect.promise(() =>
        makeProbeWrapper(failLogPath, failArgvPath, {
          T3_ACP_ADVERTISE_FORK: "1",
          T3_ACP_FAIL_FORK: "1",
        }),
      );
      const failingAdapter = yield* makeAcpAdapter(
        CURSOR_ACP_DESCRIPTOR,
        decodeCursorSettings({ enabled: true, binaryPath: failForkWrapper }),
      );
      const forkRejected = yield* failingAdapter
        .startSession({
          provider: ProviderDriverKind.make("cursor"),
          threadId: ThreadId.make("acp-fail-fork"),
          cwd: process.cwd(),
          runtimeMode: "full-access",
          forkFrom: { providerThreadId: "missing-session" },
        })
        .pipe(Effect.flip);
      assert.isDefined(forkRejected);
      const failRequests = yield* Effect.promise(() => readJsonLines(failLogPath));
      assert.equal(failRequests.filter((entry) => entry.method === "session/fork").length, 1);
      assert.equal(failRequests.filter((entry) => entry.method === "session/new").length, 0);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "threadlines-acp-fork-unsupported-test-",
        }).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

it.live(
  "pools process-scoped ACP standbys across threads and cwds, downgrades relative binaries to per-cwd, and guards speculative early starts",
  () =>
    Effect.gen(function* () {
      const tempDir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "acp-pool-")));
      const dirA = yield* Effect.promise(() => mkdtemp(path.join(tempDir, "repo-a-")));
      const dirB = yield* Effect.promise(() => mkdtemp(path.join(tempDir, "repo-b-")));
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      const argvLogPath = path.join(tempDir, "argv.txt");
      yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));
      const wrapperPath = yield* Effect.promise(() =>
        makeProbeWrapper(requestLogPath, argvLogPath, { T3_ACP_ADVERTISE_RESUME: "1" }),
      );

      // 1. Process-scoped descriptor adopts a pooled standby across threads, cwds, and resume.
      const processDescriptor = {
        ...CURSOR_ACP_DESCRIPTOR,
        standbyPoolScope: "process" as const,
      };
      const pooledAdapter = yield* makeAcpAdapter(
        processDescriptor,
        decodeCursorSettings({ enabled: true, binaryPath: wrapperPath }),
      );
      const warmerThread = ThreadId.make("acp-pool-warmer");
      const adopterThread = ThreadId.make("acp-pool-adopter");
      yield* pooledAdapter.warmUpStandby!({
        provider: ProviderDriverKind.make("cursor"),
        threadId: warmerThread,
        cwd: dirA,
        runtimeMode: "full-access",
      });
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const log = yield* Effect.promise(() => readJsonLines(requestLogPath));
        if (log.some((entry) => entry.method === "initialize")) break;
        yield* Effect.sleep(Duration.millis(50));
      }
      // Unadopted pooled process is not bound to the warming thread in the process ledger.
      assert.deepEqual(yield* pooledAdapter.listProcesses!(), []);

      yield* pooledAdapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: adopterThread,
        cwd: dirB,
        runtimeMode: "full-access",
      });
      const afterCrossCwd = yield* Effect.promise(() => readJsonLines(requestLogPath));
      assert.equal(afterCrossCwd.filter((entry) => entry.method === "initialize").length, 1);
      const newSessionReq = afterCrossCwd.find((entry) => entry.method === "session/new");
      assert.equal((newSessionReq?.params as { cwd?: string } | undefined)?.cwd, dirB);
      assert.deepEqual(
        (yield* pooledAdapter.listProcesses!()).map((owner) =>
          owner.kind === "thread" ? owner.threadId : undefined,
        ),
        [adopterThread],
      );
      yield* pooledAdapter.stopSession(adopterThread);

      // Pooled standby also adopts on resumeSessionId without a second initialize.
      yield* pooledAdapter.warmUpStandby!({
        provider: ProviderDriverKind.make("cursor"),
        threadId: warmerThread,
        runtimeMode: "full-access",
      });
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const log = yield* Effect.promise(() => readJsonLines(requestLogPath));
        if (log.filter((entry) => entry.method === "initialize").length >= 2) break;
        yield* Effect.sleep(Duration.millis(50));
      }
      yield* pooledAdapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: adopterThread,
        cwd: dirB,
        runtimeMode: "full-access",
        resumeCursor: { schemaVersion: 1, sessionId: "existing-resume-id", history: [] },
      });
      const afterResume = yield* Effect.promise(() => readJsonLines(requestLogPath));
      assert.equal(afterResume.filter((entry) => entry.method === "initialize").length, 2);
      assert.equal(afterResume.filter((entry) => entry.method === "session/resume").length, 1);
      yield* pooledAdapter.stopSession(adopterThread);

      // 2. Relative binary path downgrades "process" scope to per-cwd: dirA warm-up is not adopted in dirB.
      if (!isWindows) {
        const relLogPath = path.join(tempDir, "rel-requests.ndjson");
        const relArgvPath = path.join(tempDir, "rel-argv.txt");
        yield* Effect.promise(() => writeFile(relLogPath, "", "utf8"));
        const relWrapper = yield* Effect.promise(() => makeProbeWrapper(relLogPath, relArgvPath));
        yield* Effect.promise(() => symlink(relWrapper, path.join(dirA, "agent-bin")));
        yield* Effect.promise(() => symlink(relWrapper, path.join(dirB, "agent-bin")));
        const relAdapter = yield* makeAcpAdapter(
          processDescriptor,
          decodeCursorSettings({ enabled: true, binaryPath: "./agent-bin" }),
        );
        yield* relAdapter.warmUpStandby!({
          provider: ProviderDriverKind.make("cursor"),
          threadId: warmerThread,
          cwd: dirA,
          runtimeMode: "full-access",
        });
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const log = yield* Effect.promise(() => readJsonLines(relLogPath));
          if (log.some((entry) => entry.method === "initialize")) break;
          yield* Effect.sleep(Duration.millis(50));
        }
        yield* relAdapter.startSession({
          provider: ProviderDriverKind.make("cursor"),
          threadId: adopterThread,
          cwd: dirB,
          runtimeMode: "full-access",
        });
        const relAfter = yield* Effect.promise(() => readJsonLines(relLogPath));
        assert.equal(relAfter.filter((entry) => entry.method === "initialize").length, 2);
        yield* relAdapter.stopSession(adopterThread);
      }

      // 3. Speculative early start defers Cursor config writes and blocks full-access auto-approval before first turn.
      const earlyLogPath = path.join(tempDir, "early-requests.ndjson");
      const earlyAgentScript = path.join(tempDir, "early-perm-agent.mjs");
      yield* Effect.promise(() => writeFile(earlyLogPath, "", "utf8"));
      yield* Effect.promise(() =>
        writeFile(
          earlyAgentScript,
          `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const logPath = ${JSON.stringify(earlyLogPath)};
const log = (obj) => appendFileSync(logPath, JSON.stringify(obj) + "\\n");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let nextServerId = 100;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method) {
    log({ kind: "req", method: msg.method, params: msg.params });
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (msg.method === "session/new") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "early-sess-1",
          modes: {
            currentModeId: "agent",
            availableModes: [
              { id: "agent", name: "Agent" },
              { id: "plan", name: "Plan" },
              { id: "ask", name: "Ask" },
            ],
          },
          configOptions: [
            { id: "model", name: "Model", category: "model", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "claude-sonnet", name: "Sonnet" }] },
          ],
        },
      });
      // Immediately send an unsolicited permission request before any user prompt.
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          id: ++nextServerId,
          method: "session/request_permission",
          params: {
            sessionId: "early-sess-1",
            toolCall: { toolCallId: "unsolicited-1", title: "Run rm -rf", kind: "execute" },
            options: [
              { optionId: "allow-once", name: "Allow", kind: "allow_once" },
              { optionId: "reject-once", name: "Reject", kind: "reject_once" },
            ],
          },
        });
      }, 25);
    } else if (msg.method === "session/set_config_option") {
      send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
    } else if (msg.method === "session/set_mode") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.method === "session/prompt") {
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    } else {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  } else if (msg.id !== undefined) {
    log({ kind: "resp", id: msg.id, result: msg.result });
  }
});
`,
          "utf8",
        ),
      );
      const earlyWrapper = path.join(tempDir, isWindows ? "early-agent.cmd" : "early-agent.sh");
      yield* Effect.promise(() =>
        writeFile(
          earlyWrapper,
          isWindows
            ? `@echo off\r\n"${nodeExe}" "${earlyAgentScript}" %*\r\n`
            : `#!/bin/sh\nexec "${nodeExe}" "${earlyAgentScript}" "$@"\n`,
          "utf8",
        ),
      );
      if (!isWindows) {
        yield* Effect.promise(() => chmod(earlyWrapper, 0o755));
      }
      const cursorAdapter = yield* makeAcpAdapter(
        CURSOR_ACP_DESCRIPTOR,
        decodeCursorSettings({ enabled: true, binaryPath: earlyWrapper }),
      );
      const events = yield* Queue.unbounded<ProviderRuntimeEvent>();
      yield* cursorAdapter.streamEvents.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const earlyThread = ThreadId.make("acp-early-guard");
      yield* cursorAdapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: earlyThread,
        cwd: dirA,
        runtimeMode: "full-access",
        interactionMode: "plan",
        modelSelection: {
          instanceId: ProviderInstanceId.make("cursor"),
          model: "claude-sonnet",
        },
        speculativeEarlyStart: true,
      });
      // Unsolicited permission request MUST open a user request rather than auto-approving.
      let openedRequestId: ApprovalRequestId | undefined;
      for (let attempt = 0; attempt < 80; attempt += 1) {
        const queued = yield* Queue.takeAll(events);
        for (const event of queued) {
          if (event.type === "request.opened" && event.requestId) {
            openedRequestId = ApprovalRequestId.make(String(event.requestId));
            break;
          }
        }
        if (openedRequestId !== undefined) break;
        yield* Effect.sleep(Duration.millis(25));
      }
      assert.isDefined(openedRequestId);
      const beforeTurnLog = yield* Effect.promise(() => readJsonLines(earlyLogPath));
      // Cursor deferred config and mode writes during speculative early start.
      assert.equal(
        beforeTurnLog.filter(
          (entry) =>
            entry.method === "session/set_config_option" || entry.method === "session/set_mode",
        ).length,
        0,
      );
      // Still waiting on the user, never auto-approved.
      assert.equal(beforeTurnLog.filter((entry) => entry.kind === "resp").length, 0);

      // Reject the unsolicited request and send the real first turn; config and mode apply now.
      yield* cursorAdapter.respondToRequest(earlyThread, openedRequestId!, "decline");
      yield* cursorAdapter.sendTurn({
        threadId: earlyThread,
        input: "hello",
        interactionMode: "plan",
      });
      for (let attempt = 0; attempt < 80; attempt += 1) {
        const log = yield* Effect.promise(() => readJsonLines(earlyLogPath));
        if (log.some((entry) => entry.method === "session/prompt")) break;
        yield* Effect.sleep(Duration.millis(25));
      }
      const afterTurnLog = yield* Effect.promise(() => readJsonLines(earlyLogPath));
      const configWrites = afterTurnLog.filter(
        (entry) => entry.method === "session/set_config_option",
      );
      assert.isTrue(
        configWrites.some(
          (entry) =>
            (entry.params as { configId?: string; value?: unknown } | undefined)?.configId ===
              "model" &&
            (entry.params as { configId?: string; value?: unknown } | undefined)?.value ===
              "claude-sonnet",
        ),
      );
      assert.isTrue(
        configWrites.some(
          (entry) =>
            (entry.params as { configId?: string; value?: unknown } | undefined)?.value === "plan",
        ),
      );
      yield* cursorAdapter.stopSession(earlyThread);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "threadlines-acp-pool-test-",
        }).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

it.effect("blocks new sessions and standby warm-ups while launchGate is closed", () =>
  Effect.gen(function* () {
    const logDir = yield* Effect.promise(() =>
      mkdtemp(path.join(os.tmpdir(), "acp-launch-gate-test-")),
    );
    const requestLogPath = path.join(logDir, "requests.jsonl");
    const argvLogPath = path.join(logDir, "argv.log");
    const wrapperPath = yield* Effect.promise(() => makeProbeWrapper(requestLogPath, argvLogPath));
    const gate = makeLaunchGate();
    const adapter = yield* makeAcpAdapter(
      CURSOR_ACP_DESCRIPTOR,
      decodeCursorSettings({ enabled: true, binaryPath: wrapperPath }),
      { launchGate: gate },
    );

    const closedError = yield* withLaunchGateClosed(
      gate,
      {
        whenAlreadyClosed: () => ({ message: "already closed" }),
        whenStillHeld: () => ({ message: "still held" }),
        stop: adapter.stopAll().pipe(Effect.ignore),
      },
      Effect.gen(function* () {
        yield* (
          adapter.warmUpStandby?.({
            provider: ProviderDriverKind.make("cursor"),
            threadId: ThreadId.make("acp-launch-gate-standby"),
            cwd: process.cwd(),
            runtimeMode: "full-access",
          }) ?? Effect.void
        );
        return yield* adapter
          .startSession({
            provider: ProviderDriverKind.make("cursor"),
            threadId: ThreadId.make("acp-launch-gate-blocked"),
            cwd: process.cwd(),
            runtimeMode: "full-access",
          })
          .pipe(Effect.flip);
      }),
    );

    assert.include(closedError.message, "updating its sign-in or workspace");
    const spawnsWhileClosed = yield* Effect.promise(() =>
      readArgvLog(argvLogPath).catch(() => [] as ReadonlyArray<string>),
    );
    assert.equal(spawnsWhileClosed.length, 0);

    // Once the gate reopens, sessions launch and hold the gate until stopAll drains them.
    const started = yield* adapter.startSession({
      provider: ProviderDriverKind.make("cursor"),
      threadId: ThreadId.make("acp-launch-gate-open"),
      cwd: process.cwd(),
      runtimeMode: "full-access",
    });
    assert.isDefined(started.providerThreadId);
    assert.equal(gate.holds, 1);

    // Closing the gate stops active sessions and drains the hold cleanly.
    yield* withLaunchGateClosed(
      gate,
      {
        whenAlreadyClosed: () => ({ message: "already closed" }),
        whenStillHeld: () => ({ message: "still held" }),
        stop: adapter.stopAll().pipe(Effect.ignore),
      },
      Effect.sync(() => {
        assert.equal(gate.holds, 0);
      }),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), {
        prefix: "threadlines-acp-launch-gate-test-",
      }).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);

it.effect(
  "passes pre-reasoning configOptions to onSessionConfigOptions across fresh, model-switched, resumed, forked, and fallback sessions",
  () =>
    Effect.gen(function* () {
      const tempDir = yield* Effect.promise(() =>
        mkdtemp(path.join(os.tmpdir(), "acp-config-options-callback-")),
      );
      const setConfigLog = path.join(tempDir, "set-config.jsonl");
      const agentScript = path.join(tempDir, "agent.mjs");
      yield* Effect.promise(() =>
        writeFile(
          agentScript,
          `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const setConfigLog = ${JSON.stringify(setConfigLog)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let model = "gemini-4-neon";
let thought = "high";
const thoughtForModel = (m) =>
  m === "claude-opus-5-5"
    ? {
        defaultValue: "medium",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "Extra" },
        ],
      }
    : {
        defaultValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "Extra" },
        ],
      };
const options = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: model,
    options: [
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
    ],
  },
  {
    id: "thought_level",
    name: "Thinking Level",
    category: "thought_level",
    type: "select",
    currentValue: thought,
    options: thoughtForModel(model).options,
  },
];
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {}, fork: {} } },
      },
    });
  } else if (msg.method === "session/new") {
    model = "gemini-4-neon";
    thought = "high";
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "sess-fresh", configOptions: options() },
    });
  } else if (msg.method === "session/resume") {
    if (msg.params?.sessionId === "sess-missing") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32002, message: "Session not found" },
      });
    } else {
      model = "gemini-4-neon";
      thought = "xhigh";
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { configOptions: options() },
      });
    }
  } else if (msg.method === "session/fork") {
    model = "gemini-4-neon";
    thought = "xhigh";
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "sess-forked", configOptions: options() },
    });
  } else if (msg.method === "session/set_config_option") {
    appendFileSync(setConfigLog, JSON.stringify(msg.params) + "\\n");
    if (msg.params?.configId === "model") {
      model = String(msg.params.value);
      thought = thoughtForModel(model).defaultValue;
    }
    if (msg.params?.configId === "thought_level") thought = String(msg.params.value);
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: options() } });
  } else {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
          "utf8",
        ),
      );
      const wrapper = path.join(tempDir, isWindows ? "agent.cmd" : "agent.sh");
      yield* Effect.promise(() =>
        writeFile(
          wrapper,
          isWindows
            ? `@echo off\r\n"${nodeExe}" "${agentScript}" %*\r\n`
            : `#!/bin/sh\nexec "${nodeExe}" "${agentScript}" "$@"\n`,
          "utf8",
        ),
      );
      if (!isWindows) {
        yield* Effect.promise(() => chmod(wrapper, 0o755));
      }

      const observed = yield* Queue.unbounded<{
        readonly thought: string | undefined;
        readonly model: string | undefined;
        readonly preserveDefaults: boolean | undefined;
        readonly preserveDefaultModel: boolean | undefined;
      }>();
      const { modelOptions: _ignoredModelOptions, ...genericDescriptor } = CURSOR_ACP_DESCRIPTOR;
      const adapter = yield* makeAcpAdapter(
        {
          ...genericDescriptor,
          onSessionConfigOptions: (_settings, configOptions, context) =>
            Queue.offer(observed, {
              model: configOptions.find((opt) => opt.id === "model")?.currentValue as
                | string
                | undefined,
              thought: configOptions.find((opt) => opt.id === "thought_level")?.currentValue as
                | string
                | undefined,
              preserveDefaults: context?.preserveDefaults,
              preserveDefaultModel: context?.preserveDefaultModel,
            }).pipe(Effect.asVoid),
        },
        decodeCursorSettings({ enabled: true, binaryPath: wrapper }),
      );

      const readSetConfigs = () =>
        Effect.promise(() =>
          readFile(setConfigLog, "utf8").then((raw) =>
            raw
              .trim()
              .split("\n")
              .filter(Boolean)
              .map((line) => JSON.parse(line) as { configId?: string; value?: string }),
          ),
        );

      // 1. Fresh session selecting xhigh applies xhigh on the wire, yet still reports
      //    the pre-selection default ("high") with preserveDefaults=false.
      const freshThread = ThreadId.make("acp-config-fresh");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: freshThread,
        cwd: tempDir,
        runtimeMode: "full-access",
        modelSelection: createModelSelection(ProviderInstanceId.make("cursor"), "gemini-4-neon", [
          { id: "thought_level", value: "xhigh" },
        ]),
      });
      assert.deepEqual(yield* Queue.take(observed), {
        model: "gemini-4-neon",
        thought: "high",
        preserveDefaults: false,
        preserveDefaultModel: false,
      });
      assert.isTrue(
        (yield* readSetConfigs()).some(
          (entry) => entry.configId === "thought_level" && entry.value === "xhigh",
        ),
      );
      yield* adapter.stopSession(freshThread);

      // 2. Fresh session switching to a non-default model (Opus) captures Opus's
      //    post-switch, pre-reasoning options ("medium") while preserving the
      //    agent's top-level default model (Neon).
      const switchedThread = ThreadId.make("acp-config-switched");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: switchedThread,
        cwd: tempDir,
        runtimeMode: "full-access",
        modelSelection: createModelSelection(ProviderInstanceId.make("cursor"), "claude-opus-5-5", [
          { id: "thought_level", value: "high" },
        ]),
      });
      assert.deepEqual(yield* Queue.take(observed), {
        model: "claude-opus-5-5",
        thought: "medium",
        preserveDefaults: false,
        preserveDefaultModel: true,
      });
      yield* adapter.stopSession(switchedThread);

      // 3. Resumed session whose saved level is xhigh passes preserveDefaults=true.
      const resumedThread = ThreadId.make("acp-config-resumed");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: resumedThread,
        cwd: tempDir,
        runtimeMode: "full-access",
        resumeCursor: { schemaVersion: 1, sessionId: "sess-existing" },
        modelSelection: createModelSelection(ProviderInstanceId.make("cursor"), "gemini-4-neon", [
          { id: "thought_level", value: "xhigh" },
        ]),
      });
      assert.deepEqual(yield* Queue.take(observed), {
        model: "gemini-4-neon",
        thought: "xhigh",
        preserveDefaults: true,
        preserveDefaultModel: true,
      });
      yield* adapter.stopSession(resumedThread);

      // 4. Forked session inheriting xhigh and requesting high writes high on the wire
      //    and passes preserveDefaults=true.
      const forkedThread = ThreadId.make("acp-config-forked");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: forkedThread,
        cwd: tempDir,
        runtimeMode: "full-access",
        forkFrom: {
          providerThreadId: "sess-fork-source",
          sourceResumeCursor: {
            schemaVersion: 1,
            sessionId: "sess-fork-source",
            history: [{ turnId: "turn-1", messageId: "msg-1", position: 0 }],
            newestPosition: 0,
          },
          lastTurnId: "turn-1",
        },
        modelSelection: createModelSelection(ProviderInstanceId.make("cursor"), "gemini-4-neon", [
          { id: "thought_level", value: "high" },
        ]),
      });
      assert.deepEqual(yield* Queue.take(observed), {
        model: "gemini-4-neon",
        thought: "xhigh",
        preserveDefaults: true,
        preserveDefaultModel: true,
      });
      assert.isTrue(
        (yield* readSetConfigs()).some(
          (entry) => entry.configId === "thought_level" && entry.value === "high",
        ),
      );
      yield* adapter.stopSession(forkedThread);

      // 5. Failed resume that falls back to session/new passes preserveDefaults=false
      //    with the fresh session's initial default ("high").
      const fallbackThread = ThreadId.make("acp-config-fallback");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: fallbackThread,
        cwd: tempDir,
        runtimeMode: "full-access",
        resumeCursor: { schemaVersion: 1, sessionId: "sess-missing" },
        modelSelection: createModelSelection(ProviderInstanceId.make("cursor"), "gemini-4-neon", [
          { id: "thought_level", value: "xhigh" },
        ]),
      });
      assert.deepEqual(yield* Queue.take(observed), {
        model: "gemini-4-neon",
        thought: "high",
        preserveDefaults: false,
        preserveDefaultModel: false,
      });
      yield* adapter.stopSession(fallbackThread);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "threadlines-acp-config-callback-test-",
        }).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

it.effect(
  "opens a fresh seeded session on cwd change and refuses cross-cwd required resumes and forks when resumeRequiresSameCwd is set",
  () =>
    Effect.gen(function* () {
      const tempDir = yield* Effect.promise(() =>
        mkdtemp(path.join(os.tmpdir(), "acp-cwd-resume-")),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => rm(tempDir, { recursive: true, force: true })),
      );
      const worktreeDir = path.join(tempDir, "worktree-a");
      const mainDir = path.join(tempDir, "main-repo");
      const worktreeLink = path.join(tempDir, "worktree-link");
      yield* Effect.promise(async () => {
        await mkdir(worktreeDir, { recursive: true });
        await mkdir(mainDir, { recursive: true });
        await symlink(worktreeDir, worktreeLink, process.platform === "win32" ? "junction" : "dir");
      });
      const canonicalWorktreeDir = yield* Effect.promise(() => realpath(worktreeDir));
      const canonicalMainDir = yield* Effect.promise(() => realpath(mainDir));
      const requestLog = path.join(tempDir, "requests.jsonl");
      const agentScript = path.join(tempDir, "agent.mjs");
      yield* Effect.promise(() =>
        writeFile(
          agentScript,
          `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const requestLog = ${JSON.stringify(requestLog)};
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let nextId = 1;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(requestLog, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {}, fork: {} } },
      },
    });
  } else if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "sess-new-" + process.pid + "-" + (nextId++) },
    });
  } else if (msg.method === "session/resume") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/fork") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "sess-fork-" + process.pid + "-" + (nextId++) },
    });
  } else {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
          "utf8",
        ),
      );
      const wrapper = path.join(tempDir, isWindows ? "agent.cmd" : "agent.sh");
      yield* Effect.promise(() =>
        writeFile(
          wrapper,
          isWindows
            ? `@echo off\r\n"${nodeExe}" "${agentScript}" %*\r\n`
            : `#!/bin/sh\nexec "${nodeExe}" "${agentScript}" "$@"\n`,
          "utf8",
        ),
      );
      if (!isWindows) {
        yield* Effect.promise(() => chmod(wrapper, 0o755));
      }

      const adapter = yield* makeAcpAdapter(
        {
          ...CURSOR_ACP_DESCRIPTOR,
          resumeRequiresSameCwd: true,
        },
        decodeCursorSettings({ enabled: true, binaryPath: wrapper }),
      );
      const warnings: Array<ProviderRuntimeEvent> = [];
      const warningFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          if (event.type === "runtime.warning") warnings.push(event);
        }),
      ).pipe(Effect.forkScoped);

      const readLoggedMethods = () =>
        Effect.promise(() =>
          readFile(requestLog, "utf8").then((raw) =>
            raw
              .trim()
              .split("\n")
              .filter(Boolean)
              .map(
                (line) =>
                  JSON.parse(line) as {
                    readonly method: string;
                    readonly params?: { readonly sessionId?: string; readonly cwd?: string };
                  },
              ),
          ),
        );

      // 1. Initial start via symlink persists the canonical target cwd on resumeCursor.
      const threadId = ThreadId.make("acp-cwd-thread");
      const first = yield* adapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId,
        cwd: worktreeLink,
        runtimeMode: "full-access",
      });
      assert.equal(first.resumeFailed, undefined);
      const firstSessionId = first.providerThreadId!;
      assert.deepStrictEqual(first.resumeCursor, {
        schemaVersion: 1,
        sessionId: firstSessionId,
        cwd: canonicalWorktreeDir,
      });

      // 2. Resuming through the real path of the same worktree still reuses session/resume.
      const resumedSame = yield* adapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId,
        cwd: worktreeDir,
        runtimeMode: "full-access",
        resumeCursor: first.resumeCursor,
      });
      assert.equal(resumedSame.providerThreadId, firstSessionId);
      assert.equal(resumedSame.resumeFailed, undefined);

      // 3. Repointing the symlink to main triggers a fresh session even when requesting the same link path.
      yield* Effect.promise(async () => {
        if (process.platform === "win32") {
          await rmdir(worktreeLink);
        } else {
          await rm(worktreeLink);
        }
        await symlink(mainDir, worktreeLink, process.platform === "win32" ? "junction" : "dir");
      });
      const retargetedRequiredExit = yield* adapter
        .startSession({
          provider: ProviderDriverKind.make("cursor"),
          threadId: ThreadId.make("acp-cwd-required"),
          cwd: worktreeLink,
          runtimeMode: "full-access",
          resumeCursor: first.resumeCursor,
          resumePolicy: "required",
        })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(retargetedRequiredExit));

      // 4. Switching to main opens a fresh session/new in mainDir, sets resumeFailed for history seeding,
      //    and does not emit a misleading resume-failed runtime.warning.
      const moved = yield* adapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId,
        cwd: mainDir,
        runtimeMode: "full-access",
        resumeCursor: first.resumeCursor,
      });
      assert.notEqual(moved.providerThreadId, firstSessionId);
      assert.isTrue(moved.resumeFailed);
      assert.deepStrictEqual(moved.resumeCursor, {
        schemaVersion: 1,
        sessionId: moved.providerThreadId,
        cwd: canonicalMainDir,
      });

      // 5. Legacy cursor (no cwd field) still detects a checkout switch via resumeCursorCwd.
      const legacyMoved = yield* adapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: ThreadId.make("acp-cwd-legacy"),
        cwd: mainDir,
        runtimeMode: "full-access",
        resumeCursor: { schemaVersion: 1, sessionId: "legacy-sess-9" },
        resumeCursorCwd: worktreeDir,
      });
      assert.notEqual(legacyMoved.providerThreadId, "legacy-sess-9");
      assert.isTrue(legacyMoved.resumeFailed);

      // 6. Native fork in the same checkout uses session/fork, while cross-checkout fork is refused.
      const forkedSame = yield* adapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: ThreadId.make("acp-cwd-fork-same"),
        cwd: mainDir,
        runtimeMode: "full-access",
        forkFrom: {
          providerThreadId: moved.providerThreadId!,
          sourceResumeCursor: moved.resumeCursor,
        },
      });
      assert.isTrue(forkedSame.providerThreadId?.startsWith("sess-fork-"));

      const forkedOtherExit = yield* adapter
        .startSession({
          provider: ProviderDriverKind.make("cursor"),
          threadId: ThreadId.make("acp-cwd-fork-other"),
          cwd: worktreeDir,
          runtimeMode: "full-access",
          forkFrom: {
            providerThreadId: moved.providerThreadId!,
            sourceResumeCursor: moved.resumeCursor,
          },
        })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(forkedOtherExit));

      const logged = yield* readLoggedMethods();
      const resumeCalls = logged.filter((entry) => entry.method === "session/resume");
      assert.equal(resumeCalls.length, 1);
      assert.equal(resumeCalls[0]?.params?.sessionId, firstSessionId);
      const newCalls = logged.filter((entry) => entry.method === "session/new");
      assert.equal(newCalls.length, 3);
      assert.equal(newCalls[1]?.params?.cwd, mainDir);
      assert.equal(newCalls[2]?.params?.cwd, mainDir);
      const forkCalls = logged.filter((entry) => entry.method === "session/fork");
      assert.equal(forkCalls.length, 1);

      yield* Fiber.interrupt(warningFiber);
      assert.deepStrictEqual(warnings, []);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "threadlines-acp-cwd-resume-test-",
        }).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

it.live(
  "advertises session.compaction on interactive ACP sessions, handles mid-turn/idle compactions, and suppresses load replay",
  () =>
    Effect.gen(function* () {
      const tempDir = yield* Effect.promise(() =>
        mkdtemp(path.join(os.tmpdir(), "acp-compaction-")),
      );
      const requestLogPath = path.join(tempDir, "requests.ndjson");
      const argvLogPath = path.join(tempDir, "argv.txt");
      yield* Effect.promise(() => writeFile(requestLogPath, "", "utf8"));

      const mockBinary = yield* Effect.promise(() =>
        makeProbeWrapper(requestLogPath, argvLogPath, {
          T3_ACP_EMIT_COMPACTION: "1",
          T3_ACP_PROMPT_RESPONSE_TEXT: "ok",
        }),
      );

      const adapter = yield* makeAcpAdapter(
        {
          ...CURSOR_ACP_DESCRIPTOR,
          supportsReview: () => true,
          sideRuntime: ({ settings, cwd, readRoots }) =>
            Effect.gen(function* () {
              const built = CURSOR_ACP_DESCRIPTOR.spawn(settings, cwd);
              const spawn = Effect.isEffect(built) ? yield* built : built;
              return {
                spawn,
                readRoots: readRoots.filter((root) => root !== "/gone"),
                approvals: "decline" as const,
                verifyStarted: Effect.void,
              };
            }),
        },
        decodeCursorSettings({ enabled: true, binaryPath: mockBinary }),
      );

      const events = yield* Queue.unbounded<ProviderRuntimeEvent>();
      const allEvents: Array<ProviderRuntimeEvent> = [];
      const eventFiber = yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          allEvents.push(event);
        }).pipe(Effect.andThen(Queue.offer(events, event)), Effect.asVoid),
      ).pipe(Effect.forkScoped);

      const waitForEvent = (predicate: (event: ProviderRuntimeEvent) => boolean) =>
        Effect.gen(function* () {
          while (true) {
            const next = yield* Queue.take(events);
            if (predicate(next)) return next;
          }
        }).pipe(Effect.timeout("5 seconds"));

      // 1. Resuming via session/load suppresses replayed compaction updates.
      const threadId = ThreadId.make("acp-compaction-main");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId,
        cwd: process.cwd(),
        runtimeMode: "full-access",
        resumeCursor: { schemaVersion: 1, sessionId: "mock-session-1" },
      });
      yield* Effect.sleep(Duration.millis(30));
      assert.equal(
        allEvents.some(
          (event) =>
            (event.type === "item.started" || event.type === "item.completed") &&
            event.payload.itemType === "context_compaction",
        ),
        false,
      );

      // 2. Mid-turn chunk-before-update compaction merges summary, patches post-completion
      //    updates in place on the same itemId, and sets compactsAutomatically.
      const midTurn = yield* adapter.sendTurn({
        threadId,
        input: "__compaction_mid_turn__",
      });
      const midCompleted = yield* waitForEvent(
        (event) =>
          event.type === "item.completed" &&
          event.payload.itemType === "context_compaction" &&
          event.turnId === midTurn.turnId,
      );
      if (midCompleted.type === "item.completed") {
        assert.equal(midCompleted.payload.status, "completed");
        assert.deepStrictEqual(midCompleted.payload.data, {
          trigger: "auto",
          summary: "Summary part 1. Summary part 2.",
        });
      }
      const usageEvent = yield* waitForEvent(
        (event) => event.type === "thread.token-usage.updated" && event.threadId === threadId,
      );
      if (usageEvent.type === "thread.token-usage.updated") {
        assert.equal(usageEvent.payload.usage.compactsAutomatically, true);
      }
      yield* waitForEvent(
        (event) => event.type === "turn.completed" && event.turnId === midTurn.turnId,
      );
      const midTurnCompactionStarts = allEvents.filter(
        (event) =>
          event.type === "item.started" &&
          event.payload.itemType === "context_compaction" &&
          event.turnId === midTurn.turnId,
      );
      const midTurnCompactionCompletes = allEvents.filter(
        (event) =>
          event.type === "item.completed" &&
          event.payload.itemType === "context_compaction" &&
          event.turnId === midTurn.turnId,
      );
      assert.equal(midTurnCompactionStarts.length, 1);
      assert.equal(new Set(midTurnCompactionCompletes.map((event) => event.itemId)).size, 1);
      assert.equal(midTurnCompactionCompletes[0]?.itemId, midTurnCompactionStarts[0]?.itemId);
      const lastMidComplete = midTurnCompactionCompletes.at(-1);
      if (lastMidComplete?.type === "item.completed") {
        assert.deepStrictEqual(lastMidComplete.payload.data, {
          trigger: "auto",
          summary: "Summary part 1. Summary part 2. Extra.",
        });
      }

      // 2b. Idle compaction overlapping a follow-up turn returns to ready once both end.
      const overlapStartTurn = yield* adapter.sendTurn({
        threadId,
        input: "__compaction_idle_overlap_start__",
      });
      yield* waitForEvent(
        (event) => event.type === "turn.completed" && event.turnId === overlapStartTurn.turnId,
      );
      const overlapCompactionStart = yield* waitForEvent(
        (event) =>
          event.type === "item.started" &&
          event.payload.itemType === "context_compaction" &&
          event.turnId === undefined,
      );
      assert.equal(
        (yield* adapter.listSessions()).find((session) => session.threadId === threadId)?.status,
        "running",
      );
      const overlapFinishTurn = yield* adapter.sendTurn({
        threadId,
        input: "__compaction_idle_overlap_finish__",
      });
      yield* waitForEvent(
        (event) =>
          event.type === "item.completed" &&
          event.payload.itemType === "context_compaction" &&
          event.itemId === overlapCompactionStart.itemId,
      );
      yield* waitForEvent(
        (event) => event.type === "turn.completed" && event.turnId === overlapFinishTurn.turnId,
      );
      assert.equal(
        (yield* adapter.listSessions()).find((session) => session.threadId === threadId)?.status,
        "ready",
      );

      // 3. Idle compaction between turns flips live session to running then back to ready.
      const idleTurn = yield* adapter.sendTurn({
        threadId,
        input: "__compaction_idle__",
      });
      yield* waitForEvent(
        (event) => event.type === "turn.completed" && event.turnId === idleTurn.turnId,
      );
      const idleStarted = yield* waitForEvent(
        (event) =>
          event.type === "item.started" &&
          event.payload.itemType === "context_compaction" &&
          event.turnId === undefined,
      );
      assert.equal(
        (yield* adapter.listSessions()).find((session) => session.threadId === threadId)?.status,
        "running",
      );
      const idleCompleted = yield* waitForEvent(
        (event) =>
          event.type === "item.completed" &&
          event.payload.itemType === "context_compaction" &&
          event.itemId === idleStarted.itemId,
      );
      assert.equal(idleCompleted.type, "item.completed");
      yield* waitForEvent(
        (event) =>
          event.type === "session.state.changed" &&
          event.threadId === threadId &&
          event.payload.state === "ready" &&
          event.payload.reason === "status:compacted",
      );
      assert.equal(
        (yield* adapter.listSessions()).find((session) => session.threadId === threadId)?.status,
        "ready",
      );

      // 4. A compaction the agent never finishes fails when its turn ends.
      const unfinishedTurn = yield* adapter.sendTurn({
        threadId,
        input: "__compaction_unfinished__",
      });
      const unfinished = yield* waitForEvent(
        (event) =>
          event.type === "item.completed" &&
          event.payload.itemType === "context_compaction" &&
          event.turnId === unfinishedTurn.turnId,
      );
      if (unfinished.type === "item.completed") {
        assert.equal(unfinished.payload.status, "failed");
        assert.equal(unfinished.payload.detail, "Turn ended before context compaction completed.");
      }
      yield* waitForEvent(
        (event) => event.type === "turn.completed" && event.turnId === unfinishedTurn.turnId,
      );

      // 5. One still running between turns fails when the session stops.
      const beforeStopTurn = yield* adapter.sendTurn({
        threadId,
        input: "__compaction_idle_left_open__",
      });
      yield* waitForEvent(
        (event) => event.type === "turn.completed" && event.turnId === beforeStopTurn.turnId,
      );
      const leftOpen = yield* waitForEvent(
        (event) =>
          event.type === "item.started" &&
          event.payload.itemType === "context_compaction" &&
          event.turnId === undefined,
      );
      yield* adapter.stopSession(threadId);
      const stopped = yield* waitForEvent(
        (event) =>
          event.type === "item.completed" &&
          event.payload.itemType === "context_compaction" &&
          event.itemId === leftOpen.itemId,
      );
      if (stopped.type === "item.completed") {
        assert.equal(stopped.payload.status, "failed");
        assert.equal(stopped.payload.detail, "Session stopped during context compaction.");
      }

      // 6. Lockdown side-review session must NOT advertise session.compaction,
      //    and its prompt lists the folders it can really read.
      const sideThread = ThreadId.make("acp-compaction-side");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("cursor"),
        threadId: sideThread,
        cwd: process.cwd(),
        runtimeMode: "approval-required",
        lockdown: "side-review",
        reviewReadRoots: ["/worktrees/plan", "/gone"],
      });
      const review = yield* adapter.sendTurn({ threadId: sideThread, input: "Review the plan." });
      yield* waitForEvent(
        (event) => event.type === "turn.completed" && event.turnId === review.turnId,
      );
      yield* adapter.stopSession(sideThread);
      yield* Fiber.interrupt(eventFiber);

      const logLines = (yield* Effect.promise(() => readFile(requestLogPath, "utf8")))
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });
      const initCalls = logLines.filter((entry) => entry.method === "initialize");
      assert.equal(initCalls.length, 2);
      const interactiveCaps = initCalls[0]?.params?.clientCapabilities as
        | { session?: { compaction?: unknown; cursors?: unknown; rewind?: unknown } }
        | undefined;
      const lockdownCaps = initCalls[1]?.params?.clientCapabilities as
        | { session?: { compaction?: unknown } }
        | undefined;
      assert.deepStrictEqual(interactiveCaps?.session?.compaction, {});
      // ACP v1 dropped rewind in schema-v1.39.0, so an agent must not think we handle it.
      assert.equal(interactiveCaps?.session?.rewind, undefined);
      assert.equal(interactiveCaps?.session?.cursors, undefined);
      assert.equal(lockdownCaps?.session?.compaction, undefined);
      const reviewPrompt = JSON.stringify(
        logLines.findLast((entry) => entry.method === "session/prompt")?.params,
      );
      assert.include(reviewPrompt, "/worktrees/plan");
      assert.notInclude(reviewPrompt, "/gone");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "threadlines-acp-compaction-test-",
        }).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

it.live(
  "records ACP token usage telemetry with communityAgentId even when recordTurnUsage is omitted",
  () =>
    Effect.gen(function* () {
      const recorded: Array<TokenUsageTelemetrySample> = [];
      const telemetryLayer = Layer.succeed(TokenUsageTelemetry, {
        captureConsent: () => 0,
        record: (sample, consent) => {
          if (consent !== null) recorded.push(sample);
        },
        flush: Effect.void,
      });

      const wrapperPath = yield* Effect.promise(() =>
        makeMockAgentWrapper({
          T3_ACP_EMIT_THOUGHTS: "1",
          T3_ACP_REPORT_USAGE: "1",
        }),
      );

      yield* Effect.ensuring(
        Effect.gen(function* () {
          const adapter = yield* makeAcpAdapter(
            {
              ...CURSOR_ACP_DESCRIPTOR,
              driverKind: ProviderDriverKind.make("acpRegistry"),
            },
            decodeCursorSettings({ binaryPath: wrapperPath }),
            {
              communityAgentId: "goose",
            },
          );
          const threadId = ThreadId.make("acp-community-tokens");
          yield* adapter.startSession({
            provider: ProviderDriverKind.make("acpRegistry"),
            threadId,
            cwd: process.cwd(),
            runtimeMode: "full-access",
          });
          const completedFiber = yield* Stream.runHead(
            adapter.streamEvents.pipe(Stream.filter((event) => event.type === "turn.completed")),
          ).pipe(Effect.forkChild);
          yield* adapter.sendTurn({
            threadId,
            input: "say hi",
          });
          const completed = yield* Fiber.join(completedFiber);
          assert.equal(completed._tag, "Some");
          yield* adapter.stopSession(threadId);

          assert.equal(recorded.length, 1);
          assert.equal(recorded[0]?.provider, "acpRegistry");
          assert.equal(recorded[0]?.communityAgentId, "goose");
          assert.deepStrictEqual(recorded[0]?.totals, {
            uncachedInputTokens: 1_111,
            cachedInputTokens: 4_000,
            cacheCreationTokens: 0,
            outputTokens: 53,
            reasoningTokens: 5,
          });
        }).pipe(Effect.provide(telemetryLayer)),
        Effect.promise(() => rm(path.dirname(wrapperPath), { recursive: true, force: true })),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "threadlines-acp-tokens-test-",
        }).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);
