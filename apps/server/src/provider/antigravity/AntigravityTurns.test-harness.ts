// @effect-diagnostics nodeBuiltinImport:off
import * as os from "node:os";
import * as path from "node:path";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AntigravitySettings,
  ProviderDriverKind,
  type ProviderRuntimeEvent,
  type ThreadContextSeed,
  ThreadId,
  type TurnId,
} from "@threadlines/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../../config.ts";
import type { UsageLedgerEntry } from "../../usage/usageLedger.ts";
import { type AcpTurnMachineSeam, makeAcpAdapter } from "../acp/AcpAdapter.ts";
import { makeAntigravityDescriptor } from "../acp/AntigravityAcpSupport.ts";

export const decodeSettings = Schema.decodeSync(AntigravitySettings);
export const mockAgentPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../scripts/antigravity-mock-agent.ts",
);
export const isWindows = process.platform === "win32";
export const TEST_SETTLE_MS = 200;
export const TEST_BEYOND_SETTLE_MS = 500;
export const TEST_CANCEL_DEADLINE_MS = 800;
export const TEST_STOP_CHECK_MS = 100;
export const TEST_OUTCOME_WATCH_MS = 250;
const mockCompileCacheDir = path.join(os.tmpdir(), "threadlines-agy-mock-compile-cache");

/** An `agy` stand-in playing `scenario`: the mock behind a wrapper the descriptor launches. */
export async function makeAgyMock(scenario: string, options?: { readonly agentVersion?: string }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-acp-mock-"));
  const log = path.join(dir, "frames.jsonl");
  const wrapper = path.join(dir, isWindows ? "agy.cmd" : "agy");
  const versionLineWin = options?.agentVersion
    ? `set "AGYMOCK_VERSION=${options.agentVersion}"\r\n`
    : "";
  const versionLineUnix = options?.agentVersion
    ? `export AGYMOCK_VERSION=${JSON.stringify(options.agentVersion)}\n`
    : "";
  await writeFile(
    wrapper,
    isWindows
      ? `@echo off\r\nset "AGYMOCK_SCENARIO=${scenario}"\r\nset "AGYMOCK_LOG=${log}"\r\nset "AGYMOCK_SETTLE_MS=${TEST_SETTLE_MS}"\r\nset "NODE_COMPILE_CACHE=${mockCompileCacheDir}"\r\n${versionLineWin}"${process.execPath}" "${mockAgentPath}" %*\r\n`
      : `#!/bin/sh\nexport AGYMOCK_SCENARIO=${JSON.stringify(scenario)}\nexport AGYMOCK_LOG=${JSON.stringify(log)}\nexport AGYMOCK_SETTLE_MS=${JSON.stringify(String(TEST_SETTLE_MS))}\nexport NODE_COMPILE_CACHE=${JSON.stringify(mockCompileCacheDir)}\n${versionLineUnix}exec ${JSON.stringify(process.execPath)} ${JSON.stringify(mockAgentPath)} "$@"\n`,
    "utf8",
  );
  await chmod(wrapper, 0o755);
  return { dir, wrapper, log };
}

export async function readFrames(file: string): Promise<ReadonlyArray<Record<string, unknown>>> {
  const raw = await readFile(file, "utf8").catch(() => "");
  return raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

export type AgyDescriptor = ReturnType<typeof makeAntigravityDescriptor>;

/**
 * Starts an Antigravity session on the stand-in, collecting every runtime
 * event. `adjust` changes the real descriptor for one test (a paused outcome
 * check, a shorter limit); `newAdapter` makes another adapter on the same
 * profile and state, as a server restart would.
 */
export const startAgy = (
  scenario: string,
  adjust?: (descriptor: AgyDescriptor) => AgyDescriptor,
  runtimeMode: "full-access" | "approval-required" | "auto-accept-edits" | "auto" = "full-access",
  turnMachineSeams?: (seam: AcpTurnMachineSeam) => Effect.Effect<void>,
  contextSeed?: ThreadContextSeed,
  startOverrides?: {
    readonly roomTools?: boolean;
    /** The thread's workspace, in place of the server's folder: `"mock"` is the mock's own folder, which holds the profile. */
    readonly cwd?: "mock";
    readonly agentVersion?: string;
    readonly promptSuggestions?: Parameters<typeof makeAcpAdapter>[2] extends infer O
      ? O extends { readonly promptSuggestions?: infer P }
        ? P
        : never
      : never;
  },
) =>
  Effect.gen(function* () {
    const mock = yield* Effect.promise(() =>
      makeAgyMock(
        scenario,
        startOverrides?.agentVersion ? { agentVersion: startOverrides.agentVersion } : undefined,
      ),
    );
    const baseDescriptor = makeAntigravityDescriptor({
      paths: { profileDir: path.join(mock.dir, "profile"), tempRoot: path.join(mock.dir, "tmp") },
      runtime: undefined,
      releases: undefined,
      signIn: { method: "oauth-personal", project: "", location: "", key: "" },
    });
    const fastTurnMachineDescriptor: AgyDescriptor = baseDescriptor.turnMachine
      ? {
          ...baseDescriptor,
          turnMachine: {
            ...baseDescriptor.turnMachine,
            settleLimit: Duration.millis(TEST_SETTLE_MS),
            cancelDeadline: Duration.millis(TEST_CANCEL_DEADLINE_MS),
            stopCheckInterval: Duration.millis(TEST_STOP_CHECK_MS),
          },
        }
      : baseDescriptor;
    // `AntigravityAcpSupport` intentionally spawns shell-less (`shell: false`),
    // which rejects `.cmd` wrappers on Windows (Node EINVAL). Run the mock via
    // `process.execPath` directly on Windows while keeping the descriptor's own
    // args, env, and `shell: false`.
    const base: AgyDescriptor = isWindows
      ? {
          ...fastTurnMachineDescriptor,
          spawn: (settings, cwd, environment, launch) =>
            Effect.gen(function* () {
              const planned = fastTurnMachineDescriptor.spawn(settings, cwd, environment, launch);
              const resolved = Effect.isEffect(planned) ? yield* planned : planned;
              return {
                ...resolved,
                command: process.execPath,
                args: [mockAgentPath, ...resolved.args],
                env: {
                  ...resolved.env,
                  AGYMOCK_SCENARIO: scenario,
                  AGYMOCK_LOG: mock.log,
                  AGYMOCK_SETTLE_MS: String(TEST_SETTLE_MS),
                  NODE_COMPILE_CACHE: mockCompileCacheDir,
                  ...(startOverrides?.agentVersion
                    ? { AGYMOCK_VERSION: startOverrides.agentVersion }
                    : {}),
                },
              };
            }),
        }
      : fastTurnMachineDescriptor;
    const descriptor = adjust ? adjust(base) : base;
    const usage: Array<UsageLedgerEntry> = [];
    const events: Array<ProviderRuntimeEvent> = [];
    // What the adapter put on the provider status (`onSessionCommands`).
    const commandReports: Array<ReadonlyArray<string> | undefined> = [];
    const newAdapter = Effect.gen(function* () {
      const made = yield* makeAcpAdapter(
        descriptor,
        decodeSettings({ enabled: true, binaryPath: mock.wrapper }),
        {
          recordTurnUsage: (entry) => Effect.sync(() => void usage.push(entry)),
          onSessionCommands: (_sessionKey, commands) =>
            Effect.sync(() => void commandReports.push(commands?.map((command) => command.name))),
          // The status lists one skill.
          skillNames: Effect.succeed(new Set(["review"])),
          ...(startOverrides?.promptSuggestions !== undefined
            ? { promptSuggestions: startOverrides.promptSuggestions }
            : {}),
          ...(turnMachineSeams !== undefined ? { turnMachineSeams } : {}),
        },
      );
      yield* made.streamEvents.pipe(
        Stream.runForEach((event) => Effect.sync(() => void events.push(event))),
        Effect.forkScoped,
      );
      return made;
    });
    const adapter = yield* newAdapter;
    const threadId = ThreadId.make(`agy-${scenario}`);
    const session = yield* adapter.startSession({
      threadId,
      provider: ProviderDriverKind.make("antigravity"),
      cwd: startOverrides?.cwd === "mock" ? mock.dir : process.cwd(),
      runtimeMode,
      ...(contextSeed !== undefined ? { contextSeed } : {}),
      ...(startOverrides?.roomTools ? { roomTools: true } : {}),
    });
    const waitFor = (
      predicate: (events: ReadonlyArray<ProviderRuntimeEvent>) => boolean,
      attempts = 1_000,
    ) =>
      Effect.gen(function* () {
        for (let attempt = 0; attempt < attempts; attempt += 1) {
          if (predicate(events)) return;
          yield* Effect.sleep("10 millis");
        }
        throw new Error(`Timed out; saw ${events.map((event) => event.type).join(", ")}`);
      });
    return {
      adapter,
      events,
      usage,
      commandReports,
      threadId,
      session,
      waitFor,
      newAdapter,
      frames: () => Effect.promise(() => readFrames(mock.log)),
    };
  });

export const completedTurns = (events: ReadonlyArray<ProviderRuntimeEvent>) =>
  events.flatMap((event) => (event.type === "turn.completed" ? [event] : []));

export const replyTo = (events: ReadonlyArray<ProviderRuntimeEvent>, turnId: TurnId) =>
  events
    .flatMap((event) =>
      event.type === "content.delta" && event.turnId === turnId ? [event.payload.delta] : [],
    )
    .join("");

/** Each subagent's latest status, by its launching call. */
export const subagentStatuses = (events: ReadonlyArray<ProviderRuntimeEvent>) =>
  Object.fromEntries(
    events.flatMap((event) =>
      event.type === "subagent.metadata.updated" &&
      event.payload.callId !== undefined &&
      event.payload.status !== undefined
        ? [[event.payload.callId, event.payload.status] as const]
        : [],
    ),
  );

export const testServices = Layer.provideMerge(
  ServerConfig.layerTest(process.cwd(), { prefix: "threadlines-agy-adapter-test-" }),
  NodeServices.layer,
);

export const promptTexts = (frames: ReadonlyArray<Record<string, unknown>>) =>
  frames.flatMap((frame) => {
    if (frame.method !== "session/prompt") return [];
    const prompt = (frame.params as { prompt?: ReadonlyArray<{ type: string; text?: string }> })
      .prompt;
    return [(prompt ?? []).flatMap((block) => (block.text ? [block.text] : [])).join("\n")];
  });
