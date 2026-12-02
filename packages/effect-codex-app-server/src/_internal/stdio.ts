import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import * as CodexError from "../errors.ts";

const encoder = new TextEncoder();
const MAX_CAPTURED_STDERR_CHARS = 4_096;
const MAX_STDERR_LINE_CHARS = 16_384;
const STDERR_DRAIN_GRACE = Duration.millis(250);
const SIGNAL_EXIT_PATTERN = /receipt of signal:\s*'([^']+)'/i;
const BEARER_TOKEN_PATTERN = /Bearer\s+[^\s"'\\]+/gu;

function redactStderrSecrets(text: string): string {
  return text.includes("Bearer") ? text.replace(BEARER_TOKEN_PATTERN, "Bearer [redacted]") : text;
}

function parseChildProcessExitSignal(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (typeof current === "string") {
      const match = SIGNAL_EXIT_PATTERN.exec(current);
      if (match?.[1]) return match[1];
      break;
    }
    if (typeof current !== "object") break;
    if ("message" in current && typeof current.message === "string") {
      const match = SIGNAL_EXIT_PATTERN.exec(current.message);
      if (match?.[1]) return match[1];
    }
    if ("cause" in current && current.cause !== undefined) {
      current = current.cause;
      continue;
    }
    if (
      "reason" in current &&
      typeof current.reason === "object" &&
      current.reason !== null &&
      "cause" in current.reason
    ) {
      current = current.reason.cause;
      continue;
    }
    break;
  }
  return undefined;
}

function appendStderrTail(current: string, chunk: string): string {
  const combined = current + chunk;
  return combined.length > MAX_CAPTURED_STDERR_CHARS
    ? combined.slice(-MAX_CAPTURED_STDERR_CHARS)
    : combined;
}

export const makeChildStdio = (handle: ChildProcessSpawner.ChildProcessHandle) =>
  Stdio.make({
    args: Effect.succeed([]),
    stdin: handle.stdout,
    stdout: () =>
      Sink.mapInput(handle.stdin, (chunk: string | Uint8Array) =>
        typeof chunk === "string" ? encoder.encode(chunk) : chunk,
      ),
    stderr: () => Sink.drain,
  });

/**
 * Drains a child process's stderr in a scoped fiber while retaining a bounded
 * tail for exit diagnostics and optionally forwarding each line to a callback.
 */
export const startChildStderrCapture = (
  handle: ChildProcessSpawner.ChildProcessHandle,
  options?: {
    readonly onStderrLine?: (line: string) => Effect.Effect<void, never>;
  },
) =>
  Effect.gen(function* () {
    const stderrTailRef = yield* Ref.make("");
    const lineRemainderRef = yield* Ref.make("");
    const onStderrLine = options?.onStderrLine;

    const drainStderr = handle.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          yield* Ref.update(stderrTailRef, (current) => appendStderrTail(current, chunk));
          if (!onStderrLine) return;
          const lines = yield* Ref.modify(lineRemainderRef, (current) => {
            const newlineIndex = chunk.indexOf("\n");
            if (newlineIndex === -1) {
              const remainingCapacity = MAX_STDERR_LINE_CHARS - current.length;
              const next =
                remainingCapacity > 0 ? current + chunk.slice(0, remainingCapacity) : current;
              return [[] as ReadonlyArray<string>, next] as const;
            }
            const firstLine = (current + chunk.slice(0, newlineIndex)).replace(/\r$/, "");
            const rest = chunk.slice(newlineIndex + 1).split("\n");
            const rawRemainder = rest.pop() ?? "";
            const remainder =
              rawRemainder.length > MAX_STDERR_LINE_CHARS
                ? rawRemainder.slice(0, MAX_STDERR_LINE_CHARS)
                : rawRemainder;
            const emitted = [
              firstLine,
              ...rest.map((line) => {
                const trimmed = line.replace(/\r$/, "");
                return trimmed.length > MAX_STDERR_LINE_CHARS
                  ? trimmed.slice(0, MAX_STDERR_LINE_CHARS)
                  : trimmed;
              }),
            ];
            return [emitted, remainder] as const;
          });
          for (const line of lines) {
            yield* onStderrLine(line).pipe(Effect.ignore);
          }
        }),
      ),
      Effect.andThen(
        onStderrLine
          ? Ref.getAndSet(lineRemainderRef, "").pipe(
              Effect.flatMap((remainder) => {
                const line = remainder.replace(/\r$/, "");
                return line.length > 0 ? onStderrLine(line).pipe(Effect.ignore) : Effect.void;
              }),
            )
          : Effect.void,
      ),
      Effect.ignore,
    );

    const stderrFiber = yield* Effect.forkScoped(drainStderr);

    const readStderr: Effect.Effect<string | undefined> = Fiber.await(stderrFiber).pipe(
      Effect.timeoutOption(STDERR_DRAIN_GRACE),
      Effect.andThen(Ref.get(stderrTailRef)),
      Effect.map((text) => {
        const trimmed = redactStderrSecrets(text).trim();
        return trimmed.length > 0 ? trimmed : undefined;
      }),
    );

    return { readStderr } as const;
  });

export const makeInMemoryStdio = Effect.fn("makeInMemoryStdio")(function* () {
  const input = yield* Queue.unbounded<Uint8Array, Cause.Done<void>>();
  const output = yield* Queue.unbounded<string>();
  const decoder = new TextDecoder();

  return {
    stdio: Stdio.make({
      args: Effect.succeed([]),
      stdin: Stream.fromQueue(input),
      stdout: () =>
        Sink.forEach((chunk: string | Uint8Array) =>
          Queue.offer(
            output,
            typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true }),
          ),
        ),
      stderr: () => Sink.drain,
    }),
    input,
    output,
  };
});

export const makeTerminationError = (
  handle: ChildProcessSpawner.ChildProcessHandle,
  readStderr?: Effect.Effect<string | undefined>,
): Effect.Effect<CodexError.CodexAppServerError> =>
  Effect.gen(function* () {
    const exitResult = yield* Effect.result(handle.exitCode);
    const stderr = readStderr ? yield* readStderr : undefined;
    if (Result.isSuccess(exitResult)) {
      return new CodexError.CodexAppServerProcessExitedError({
        code: Number(exitResult.success),
        ...(stderr ? { stderr } : {}),
      });
    }
    const cause = exitResult.failure;
    const signal = parseChildProcessExitSignal(cause);
    if (signal) {
      return new CodexError.CodexAppServerProcessExitedError({
        signal,
        ...(stderr ? { stderr } : {}),
        cause,
      });
    }
    return new CodexError.CodexAppServerTransportError({
      detail: stderr
        ? `Failed to determine Codex App Server process exit status: ${stderr}`
        : "Failed to determine Codex App Server process exit status",
      cause,
    });
  });
