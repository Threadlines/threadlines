/**
 * The billing and isolation check for a Codex eval session, in the session
 * itself: the process Threadlines starts asks Codex for its sign-in, model
 * provider and MCP servers right after it initializes, and our code's first
 * `turn/start` (the first model request) waits until every answer passes.
 * Its own requests and their answers never reach our code.
 */
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { ChildProcessSpawner } from "effect/process";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import { EvalSetupError } from "./isolation.ts";

type SpawnerService = ChildProcessSpawner.ChildProcessSpawner["Service"];

/** The tool servers Threadlines itself adds to an eval session (pages and commands are off). */
const THREADLINES_SERVERS: ReadonlySet<string> = new Set([
  "threadlines_browser",
  "threadlines_computer",
  "threadlines_room",
  "threadlines_pages",
  "threadlines_commands",
]);

const CHECKS = {
  "eval-gate-account": "account/read",
  "eval-gate-providers": "modelProvider/list",
  "eval-gate-servers": "mcpServerStatus/list",
} as const;
type CheckId = keyof typeof CHECKS;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Why `answer` to `id` fails the session, or null when it passes. */
function checkProblem(
  id: CheckId,
  answer: { result?: unknown; error?: unknown },
  standInServer: string | undefined,
): string | null {
  if (answer.error !== undefined || answer.result === undefined) {
    const { message } = (answer.error ?? {}) as { message?: unknown };
    return `Codex couldn't answer ${CHECKS[id]}, so the session can't be checked (${String(message ?? "no reason given")}).`;
  }
  switch (id) {
    case "eval-gate-account": {
      const type = (answer.result as { account?: { type?: string } | null }).account?.type;
      return type === "chatgpt"
        ? null
        : `Codex isn't signed in with ChatGPT (${type ?? "signed out"}).`;
    }
    case "eval-gate-providers": {
      const provider = (answer.result as { defaultProviderId?: string }).defaultProviderId;
      return provider === "openai"
        ? null
        : `Codex uses the model provider ${provider}, not OpenAI.`;
    }
    case "eval-gate-servers": {
      const servers = (answer.result as { data?: unknown }).data;
      if (!Array.isArray(servers)) return "Codex didn't list its MCP servers.";
      const foreign = servers
        .map((server: { name?: unknown }) => String(server.name))
        .filter((name) => !THREADLINES_SERVERS.has(name) && name !== standInServer);
      return foreign.length === 0
        ? null
        : `Codex has MCP servers besides Threadlines' (${foreign.join(", ")}).`;
    }
  }
}

/** What an eval may change about a Codex session. */
export interface CodexSessionChanges {
  /** Rewrites one entry of the application context Threadlines sends with each turn. */
  readonly editCodexContext?: (key: string, text: string) => string;
  /** A tool server the case itself runs, in place of a real connector. */
  readonly standInServer?: string;
}

type ContextEntries = Record<string, { readonly kind: string; readonly value: string }>;

/** A `turn/start` line with its application context rewritten; any other line as it is. */
function editTurnStart(line: string, changes: CodexSessionChanges): string {
  if (changes.editCodexContext === undefined || !line.includes('"method":"turn/start"'))
    return line;
  const message = JSON.parse(line) as { params: { additionalContext?: ContextEntries } };
  const context = message.params.additionalContext ?? {};
  // An entry of its own for text a setup adds.
  const entries = Object.entries({ ...context, eval_extra: { kind: "application", value: "" } });
  message.params.additionalContext = Object.fromEntries(
    entries.flatMap(([key, entry]) => {
      const value = changes.editCodexContext!(key, entry.value);
      return value.length === 0 ? [] : [[key, { ...entry, value }]];
    }),
  );
  return JSON.stringify(message);
}

/**
 * Wraps the real spawner: each `codex app-server` it starts is checked before
 * its first turn. `onBlocked` hears why a session was stopped.
 */
export function makeGatedCodexSpawner(
  real: SpawnerService,
  onBlocked: (reason: string) => void,
  changes: CodexSessionChanges = {},
): SpawnerService {
  return ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const handle = yield* real.spawn(command);
      const args = (command as unknown as { readonly args?: ReadonlyArray<string> }).args ?? [];
      if (!args.includes("app-server")) return handle;

      const gate = yield* Deferred.make<void, EvalSetupError>();
      const passed = new Set<CheckId>();
      let provider: string | undefined;
      const fail = (reason: string) => {
        onBlocked(reason);
        Deferred.doneUnsafe(gate, Effect.fail(new EvalSetupError(reason)));
      };
      const settle = () => {
        if (passed.size === Object.keys(CHECKS).length && provider !== undefined) {
          if (provider === "openai") Deferred.doneUnsafe(gate, Effect.void);
          else fail(`Codex started the thread on the model provider ${provider}, not OpenAI.`);
        }
      };

      /** Our own answers are read and dropped; a thread's start says its provider. */
      const keep = (line: string): boolean => {
        let message: { id?: unknown; result?: unknown; error?: unknown };
        try {
          message = JSON.parse(line) as typeof message;
        } catch {
          return true;
        }
        if (typeof message.id === "string" && message.id in CHECKS) {
          const id = message.id as CheckId;
          const problem = checkProblem(id, message, changes.standInServer);
          if (problem !== null) fail(problem);
          else passed.add(id);
          settle();
          return false;
        }
        const started = message.result as { thread?: unknown; modelProvider?: unknown } | undefined;
        if (started?.thread !== undefined && typeof started.modelProvider === "string") {
          provider = started.modelProvider;
          settle();
        }
        return true;
      };

      const checks = Object.entries(CHECKS)
        .map(([id, method]) => `${JSON.stringify({ id, method, params: {} })}\n`)
        .join("");
      const stdin = Sink.mapInputEffect(handle.stdin, (chunk: Uint8Array) =>
        Effect.gen(function* () {
          const text = decoder.decode(chunk);
          // The first model request waits for the checks.
          if (text.includes('"method":"turn/start"')) yield* Deferred.await(gate);
          // Right after the session initializes, ask for what the checks need.
          return text.includes('"method":"initialized"')
            ? encoder.encode(`${text.endsWith("\n") ? text : `${text}\n`}${checks}`)
            : changes.editCodexContext === undefined
              ? chunk
              : encoder.encode(
                  text
                    .split("\n")
                    .map((line) => editTurnStart(line, changes))
                    .join("\n"),
                );
        }).pipe(Effect.orDie),
      );
      const stdout = handle.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.filter(keep),
        Stream.map((line) => encoder.encode(`${line}\n`)),
      );
      return ChildProcessSpawner.makeHandle({
        pid: handle.pid,
        exitCode: handle.exitCode,
        isRunning: handle.isRunning,
        kill: handle.kill,
        unref: handle.unref,
        stderr: handle.stderr,
        all: handle.all,
        getInputFd: handle.getInputFd,
        getOutputFd: handle.getOutputFd,
        stdin,
        stdout,
      });
    }),
  );
}
