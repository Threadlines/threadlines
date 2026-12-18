// @effect-diagnostics nodeBuiltinImport:off
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import {
  runWindowsPowerShellQuery,
  runWindowsPowerShellQueryWithStatus,
  teardownWindowsPowerShellWorker,
} from "./windowsPowerShellWorker.ts";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn,
}));

const platform = process.platform;
beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "win32" });
});

afterEach(() => {
  teardownWindowsPowerShellWorker();
  Object.defineProperty(process, "platform", { value: platform });
  vi.useRealTimers();
  spawn.mockReset();
});

function worker(reply: (payload: string) => string | undefined) {
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    exitCode: null,
    ref: vi.fn(),
    unref: vi.fn(),
    kill: vi.fn(),
    stdout,
    stdin: {
      end: vi.fn(),
      write(payload: string) {
        const response = reply(payload);
        if (response !== undefined) stdout.write(response);
      },
    },
  });
  spawn.mockReturnValue(child);
  return child;
}

it("distinguishes empty worker output from a failed script and a worker launch error", async () => {
  worker((payload) => {
    const done = payload.match(/__TL_PS_DONE_\d+_\d+__/)![0];
    const failure = payload.match(/__TL_PS_FAILED_\d+_\d+__/)?.[0];
    return payload.includes("throw") && failure ? failure + "\r\n" + done : done;
  });
  expect(await runWindowsPowerShellQueryWithStatus("", 1000)).toEqual({ status: "ok", stdout: "" });
  expect(await runWindowsPowerShellQueryWithStatus("throw", 1000)).toEqual({ status: "failed" });
  expect(await runWindowsPowerShellQuery("throw", 1000)).toBe("");
  teardownWindowsPowerShellWorker();
  spawn.mockImplementation(() => {
    throw new Error("unavailable");
  });
  expect(await runWindowsPowerShellQueryWithStatus("", 1000)).toEqual({ status: "failed" });
  expect(await runWindowsPowerShellQuery("", 1000)).toBeNull();
});

it("reports the worker timeout before the outer probe deadline", async () => {
  vi.useFakeTimers();
  const child = worker(() => undefined);
  const result = runWindowsPowerShellQueryWithStatus("", 1500);
  await vi.advanceTimersByTimeAsync(1500);
  expect(await result).toEqual({ status: "timeout" });
  expect(child.kill).toHaveBeenCalledOnce();
});
