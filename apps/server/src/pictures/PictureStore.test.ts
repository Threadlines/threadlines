import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { CommandId, ThreadId, type OrchestrationCommand } from "@threadlines/contracts";
import { storedToolPictures } from "@threadlines/shared/chatMedia";
import * as Effect from "effect/Effect";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import {
  generatedPicturePayload,
  screenshotPayload,
  testPng,
  toolStep,
} from "../testUtils/pictures.ts";
import { makePictureStore } from "./PictureStore.ts";

const makeStore = async (writeTimeoutMs?: number) => {
  const folder = await NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "picture-store-"));
  onTestFinished(() => NodeFs.rm(folder, { recursive: true, force: true, maxRetries: 5 }));
  return Effect.runPromise(makePictureStore(folder, writeTimeoutMs));
};

const append = (payload: unknown) =>
  ({
    type: "thread.activity.append",
    commandId: CommandId.make("append"),
    threadId: ThreadId.make("thread-a"),
    activity: toolStep("step-1", payload),
    createdAt: "2026-01-01T00:00:00.000Z",
  }) satisfies OrchestrationCommand;

const payloadOf = (command: OrchestrationCommand) =>
  command.type === "thread.activity.append"
    ? (command.activity.payload as Record<string, unknown>)
    : null;

it("gives an older client the step it would have had, in both shapes", async () => {
  const store = await makeStore();
  for (const payload of [
    screenshotPayload(testPng(1), testPng(2)),
    generatedPicturePayload(testPng(3)),
  ]) {
    const prepared = store.prepare(append(payload))!;
    const { command, failure } = await prepared.ready;
    prepared.settle();
    expect(failure).toBeUndefined();
    expect(JSON.stringify(command).length).toBeLessThan(2_000);
    const [step] = await Effect.runPromise(
      store.withBytes([toolStep("step-1", payloadOf(command))]),
    );
    expect(step!.payload).toEqual(payload);
  }
});

it("lets the step through with its bytes when the disk is too slow", async () => {
  const store = await makeStore(0);
  const payload = screenshotPayload(testPng(1));
  // The time runs out before the write gets a turn, however fast the disk is.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  const prepared = store.prepare(append(payload))!;
  vi.runAllTimers();
  const { command, failure } = await prepared.ready;
  expect(failure).toBeDefined();
  expect(payloadOf(command)).toEqual(payload);
});

it("keeps only references to the thread's own files", async () => {
  const store = await makeStore();
  const prepared = store.prepare(append(screenshotPayload(testPng(1))))!;
  const stored = payloadOf((await prepared.ready).command);
  prepared.settle();
  expect(storedToolPictures(stored)).toHaveLength(1);
  // The step as it is, sent again: the sweep must not take its file meanwhile.
  await new Promise((resolve) => setTimeout(resolve, 0));
  store.beginSweep();
  const { id } = storedToolPictures(stored)[0]!;
  expect(store.inUse(id)).toBe(false);
  const again = store.prepare(append(stored))!;
  expect(store.inUse(id)).toBe(true);
  expect(payloadOf((await again.ready).command)).toBe(stored);
  again.settle();

  const elsewhere = await store.prepare({
    ...append(stored),
    threadId: ThreadId.make("thread-b"),
  })!.ready;
  expect(storedToolPictures(payloadOf(elsewhere.command))).toEqual([]);

  // A moved thread's steps come from another computer, so any reference in
  // them names a file nobody checked, whatever its folder.
  const imported = store.prepare({
    type: "thread.import",
    threadId: ThreadId.make("thread-a"),
    activities: [toolStep("step-1", stored), toolStep("step-2", screenshotPayload(testPng(2)))],
  } as unknown as OrchestrationCommand)!;
  const { command } = await imported.ready;
  imported.settle();
  expect(
    command.type === "thread.import" &&
      command.activities.map(
        (step) => storedToolPictures(step.payload as Record<string, unknown>).length,
      ),
  ).toEqual([0, 1]);
});
