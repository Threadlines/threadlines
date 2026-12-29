/** Preview scope cleanup must survive a briefly busy Windows file without retrying forever. */
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import { removePreviewDirectory } from "./headlessChrome.ts";

const cases = [
  {
    name: "retries until a busy file is released",
    platform: "win32",
    tag: "Busy",
    failures: 2,
    attempts: 3,
    ok: true,
  },
  {
    name: "gives up after three retries",
    platform: "win32",
    tag: "Busy",
    failures: 10,
    attempts: 4,
    ok: false,
  },
  {
    name: "does not retry a permission failure",
    platform: "win32",
    tag: "PermissionDenied",
    failures: 1,
    attempts: 1,
    ok: false,
  },
  {
    name: "keeps one attempt on Linux",
    platform: "linux",
    tag: "Busy",
    failures: 1,
    attempts: 1,
    ok: false,
  },
] as const;

describe("preview profile cleanup", () => {
  for (const { name, platform, tag, failures, attempts, ok } of cases) {
    it.effect(name, () =>
      Effect.gen(function* () {
        let count = 0;
        const error = PlatformError.systemError({
          _tag: tag,
          module: "FileSystem",
          method: "remove",
        });
        const remove = () =>
          Effect.suspend(() => (++count <= failures ? Effect.fail(error) : Effect.void));

        const cleanup = yield* removePreviewDirectory({ remove }, "fixture", platform).pipe(
          Effect.isSuccess,
          Effect.forkChild,
        );
        yield* TestClock.adjust("1 second");

        assert.strictEqual(yield* Fiber.join(cleanup), ok);
        assert.strictEqual(count, attempts);
      }),
    );
  }
});
