// @effect-diagnostics nodeBuiltinImport:off - exercise the real Chrome pipe transport.
/** Checks Windows preview launch isolation with a disposable Node child in place of Chrome. */
import { subscribe, unsubscribe } from "node:diagnostics_channel";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { spawnPreview } from "./spawnPreview.ts";

/** Echo the command on the other Chrome pipe, then exit with a distinctive status. */
const echo = `
  const fs = require("node:fs");
  const input = fs.createReadStream(null, { fd: 3, autoClose: false });
  const output = fs.createWriteStream(null, { fd: 4, autoClose: false });
  input.once("data", data => {
    process.stderr.write("diagnostic");
    output.write(data, () => process.exit(17));
  });
`;

describe("preview browser process", () => {
  it.live("keeps the launch off the server and returns CDP, diagnostics and exit separately", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const channel = "tracing:child_process.spawn:start";
      const record = () => calls.push("spawn");
      // Node 22 has no spawn trace. Require positive evidence that a worker started, too.
      const recordWorker = () => calls.push("worker");
      const request = "hello\0world\0";
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          process.once("worker", recordWorker);
          subscribe(channel, record);
        }),
        () =>
          Effect.sync(() => {
            process.off("worker", recordWorker);
            unsubscribe(channel, record);
          }),
      );

      const child = yield* spawnPreview(
        process.execPath,
        ["-e", echo],
        Stream.make(new TextEncoder().encode(request)),
        "win32",
      );
      const [reply, stderr, status] = yield* Effect.all(
        [
          child.output.pipe(Stream.decodeText(), Stream.mkString),
          child.stderr.pipe(Stream.decodeText(), Stream.mkString),
          child.status,
        ],
        { concurrency: "unbounded" },
      );

      assert.deepStrictEqual(calls, ["worker"]);
      assert.strictEqual(reply, request);
      assert.strictEqual(stderr, "diagnostic");
      assert.strictEqual(status, "exit code 17");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("10 seconds")),
  );

  it.live("refuses to look up a bare browser name in the working folder", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(
        spawnPreview("preview-test-app.exe", [], Stream.empty, "win32"),
      );
      assert.match(String(failure.cause), /must be absolute/);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("fails the preview when the executable is missing", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(
        spawnPreview(process.execPath + ".no-preview", [], Stream.empty, "win32"),
      );

      assert.match(String(failure.cause), /ENOENT/);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("10 seconds")),
  );

  it("reaps a late launch when cancellation arrives before the worker is ready", async () => {
    const cancel = new AbortController();
    const interrupt = () => cancel.abort();
    const children: Array<number> = [];
    const launch = spawnPreview(
      process.execPath,
      ["-e", "setTimeout(() => process.exit(91), 15000)"],
      Stream.never,
      "win32",
      async (pid) => {
        children.push(pid);
        return { gone: false, launchMs: 0 };
      },
    ).pipe(Effect.andThen(Effect.never), Effect.scoped, Effect.provide(NodeServices.layer));

    // Node announces worker construction before the host can receive its first message.
    process.once("worker", interrupt);
    try {
      const result = await Effect.runPromiseExit(launch, { signal: cancel.signal });

      assert.strictEqual(result._tag, "Failure");
      assert.lengthOf(children, 1);
      assert.throws(() => process.kill(children[0]!, 0), /ESRCH/);
    } finally {
      process.off("worker", interrupt);
    }
  });

  it.live("closing the scope interrupts a full input pipe even when Chrome never reads it", () =>
    Effect.gen(function* () {
      const bytes = new Uint8Array(2_048_000);
      const status = yield* Effect.scoped(
        Effect.gen(function* () {
          const child = yield* spawnPreview(
            process.execPath,
            [
              "-e",
              "require('node:fs').writeSync(4, 'ready'); setTimeout(() => process.exit(91), 15000)",
            ],
            Stream.make(bytes, bytes, bytes).pipe(Stream.concat(Stream.never)),
            "win32",
            async () => ({ gone: false, launchMs: 0 }),
          );
          yield* child.output.pipe(Stream.runHead);
          return child.status;
        }),
      );

      const result = yield* status;
      assert.match(result, /^(signal |exit code (?!91))/);
    }).pipe(Effect.provide(NodeServices.layer), Effect.timeout("10 seconds")),
  );

  it.live("releases waiting readers when the browser closes only its command pipe", () =>
    Effect.gen(function* () {
      const status = yield* Effect.scoped(
        Effect.gen(function* () {
          const child = yield* spawnPreview(
            process.execPath,
            ["-e", "require('node:fs').closeSync(3); setTimeout(() => process.exit(91), 5000)"],
            Stream.never,
            "win32",
            async () => ({ gone: false, launchMs: 0 }),
          );
          yield* child.output.pipe(Stream.runDrain);
          return child.status;
        }),
      );

      const result = yield* status;
      assert.match(result, /^(signal |exit code (?!91))/);
    }).pipe(Effect.provide(NodeServices.layer), Effect.timeout("10 seconds")),
  );
});
