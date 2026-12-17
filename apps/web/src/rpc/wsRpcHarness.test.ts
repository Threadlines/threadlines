import { ApprovalRequestId, ORCHESTRATION_WS_METHODS, ThreadId } from "@threadlines/contracts";
import { RpcSerialization } from "effect/rpc";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { BrowserWsRpcHarness } from "../../test/wsRpcHarness";

function collectChunksByRequestId(frames: readonly string[]) {
  const parser = RpcSerialization.json.makeUnsafe();
  const byRequestId = new Map<string, unknown[]>();
  for (const frame of frames) {
    for (const message of parser.decode(frame) as Array<{
      _tag?: string;
      requestId?: string;
      values?: unknown[];
    }>) {
      if (message._tag !== "Chunk" || !message.requestId || !Array.isArray(message.values)) {
        continue;
      }
      const existing = byRequestId.get(message.requestId) ?? [];
      existing.push(...message.values);
      byRequestId.set(message.requestId, existing);
    }
  }
  return byRequestId;
}

describe("BrowserWsRpcHarness", () => {
  const harness = new BrowserWsRpcHarness();

  afterEach(async () => {
    await harness.disconnect();
  });

  it("delivers updates emitted while initial stream values are read and filters by match predicate", async () => {
    const parser = RpcSerialization.json.makeUnsafe();
    const sentFrames: string[] = [];

    await harness.reset({
      getInitialStreamValues: (request) => {
        if (request._tag !== ORCHESTRATION_WS_METHODS.subscribeChoiceDraft) {
          return [];
        }
        if (request.threadId === "thread-a") {
          // Simulate a live update firing while the initial snapshot is still
          // being built for thread-a. It must queue strictly behind revision 0
          // on thread-a and never leak to thread-b.
          harness.emitStreamValue(
            ORCHESTRATION_WS_METHODS.subscribeChoiceDraft,
            { revision: 1, answers: {} },
            (candidate) => candidate.threadId === "thread-a",
          );
        }
        return [{ revision: 0, answers: {} }];
      },
    });
    harness.connect({
      send: (data) => {
        sentFrames.push(data);
        for (const message of parser.decode(data) as Array<{
          _tag?: string;
          requestId?: string | number;
        }>) {
          if (message._tag === "Chunk" && message.requestId !== undefined) {
            const ack = parser.encode({ _tag: "Ack", requestId: message.requestId });
            if (typeof ack === "string") {
              void harness.onMessage(ack);
            }
          }
        }
      },
    });

    const subscribe = (id: string, threadId: string) =>
      parser.encode({
        _tag: "Request",
        id,
        tag: ORCHESTRATION_WS_METHODS.subscribeChoiceDraft,
        payload: {
          threadId: ThreadId.make(threadId),
          requestId: ApprovalRequestId.make("req-1"),
        },
        headers: [],
      }) as string;

    await harness.onMessage(subscribe("1", "thread-a"));
    await harness.onMessage(subscribe("2", "thread-b"));

    await vi.waitFor(() => {
      const byId = collectChunksByRequestId(sentFrames);
      expect(byId.get("1")).toEqual([
        { revision: 0, answers: {} },
        { revision: 1, answers: {} },
      ]);
      expect(byId.get("2")).toEqual([{ revision: 0, answers: {} }]);
    });

    harness.emitStreamValue(
      ORCHESTRATION_WS_METHODS.subscribeChoiceDraft,
      { revision: 2, answers: {} },
      (candidate) => candidate.threadId === "thread-b",
    );

    await vi.waitFor(() => {
      const byId = collectChunksByRequestId(sentFrames);
      expect(byId.get("1")).toEqual([
        { revision: 0, answers: {} },
        { revision: 1, answers: {} },
      ]);
      expect(byId.get("2")).toEqual([
        { revision: 0, answers: {} },
        { revision: 2, answers: {} },
      ]);
    });
  });
});
