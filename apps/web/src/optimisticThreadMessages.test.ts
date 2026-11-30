import { scopeThreadRef } from "@threadlines/client-runtime";
import { EnvironmentId, MessageId, ThreadId } from "@threadlines/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  EMPTY_ATTACHMENT_PREVIEW_HANDOFFS,
  EMPTY_OPTIMISTIC_THREAD_MESSAGES,
  resetOptimisticThreadMessagesStoreForTests,
  retainAttachmentPreviewHandoffs,
  selectAttachmentPreviewHandoffs,
  selectOptimisticThreadMessages,
  useOptimisticThreadMessagesStore,
} from "./optimisticThreadMessages";
import type { ChatMessage } from "./types";

const threadRef = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-1"));

function makeMessage(id: string, blobUrls: ReadonlyArray<string> = []): ChatMessage {
  return {
    id: MessageId.make(id),
    role: "user",
    text: `message ${id}`,
    createdAt: "2026-06-15T00:00:00.000Z",
    streaming: false,
    ...(blobUrls.length > 0
      ? {
          attachments: blobUrls.map((previewUrl, index) => ({
            type: "image" as const,
            id: `${id}-img-${index + 1}`,
            name: `image-${index + 1}.png`,
            mimeType: "image/png",
            sizeBytes: 128,
            previewUrl,
          })),
        }
      : {}),
  };
}

describe("optimistic thread messages", () => {
  beforeEach(() => {
    resetOptimisticThreadMessagesStoreForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    resetOptimisticThreadMessagesStoreForTests();
  });

  it("keeps pending messages keyed by scoped thread", () => {
    const message = makeMessage("message-1");

    useOptimisticThreadMessagesStore.getState().addMessage(threadRef, message);

    expect(
      selectOptimisticThreadMessages(useOptimisticThreadMessagesStore.getState(), threadRef),
    ).toEqual([message]);
  });

  it("deduplicates repeated optimistic adds for the same message id", () => {
    const message = makeMessage("message-1");

    useOptimisticThreadMessagesStore.getState().addMessage(threadRef, message);
    useOptimisticThreadMessagesStore.getState().addMessage(threadRef, {
      ...message,
      text: "duplicate",
    });

    expect(
      selectOptimisticThreadMessages(useOptimisticThreadMessagesStore.getState(), threadRef),
    ).toEqual([message]);
  });

  it("removes acknowledged messages and returns the shared empty value", () => {
    const first = makeMessage("message-1");
    const second = makeMessage("message-2");

    useOptimisticThreadMessagesStore.getState().addMessage(threadRef, first);
    useOptimisticThreadMessagesStore.getState().addMessage(threadRef, second);
    useOptimisticThreadMessagesStore
      .getState()
      .removeMessages(threadRef, new Set([first.id, second.id]));

    expect(
      selectOptimisticThreadMessages(useOptimisticThreadMessagesStore.getState(), threadRef),
    ).toBe(EMPTY_OPTIMISTIC_THREAD_MESSAGES);
  });

  it("atomically hands off blob preview URLs when messages are acknowledged and revokes only on clear", () => {
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const message = makeMessage("message-1", [
      "blob:http://localhost/one",
      "blob:http://localhost/two",
    ]);

    useOptimisticThreadMessagesStore.getState().addMessage(threadRef, message);
    useOptimisticThreadMessagesStore
      .getState()
      .acknowledgeMessages(threadRef, new Set([message.id]));

    expect(
      selectOptimisticThreadMessages(useOptimisticThreadMessagesStore.getState(), threadRef),
    ).toBe(EMPTY_OPTIMISTIC_THREAD_MESSAGES);
    expect(
      selectAttachmentPreviewHandoffs(useOptimisticThreadMessagesStore.getState(), threadRef),
    ).toEqual({
      [message.id]: ["blob:http://localhost/one", "blob:http://localhost/two"],
    });
    expect(revokeSpy).not.toHaveBeenCalled();

    useOptimisticThreadMessagesStore.getState().clearPreviewHandoff(threadRef, message.id);

    expect(
      selectAttachmentPreviewHandoffs(useOptimisticThreadMessagesStore.getState(), threadRef),
    ).toBe(EMPTY_ATTACHMENT_PREVIEW_HANDOFFS);
    expect(revokeSpy).toHaveBeenCalledTimes(2);
    expect(revokeSpy).toHaveBeenCalledWith("blob:http://localhost/one");
    expect(revokeSpy).toHaveBeenCalledWith("blob:http://localhost/two");
  });

  it("preserves handed-off blob URLs across same-thread remounts and revokes after leaving the thread", () => {
    vi.useFakeTimers();
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const message = makeMessage("message-1", ["blob:http://localhost/survives"]);

    const releaseDraftView = retainAttachmentPreviewHandoffs(threadRef);
    useOptimisticThreadMessagesStore.getState().addMessage(threadRef, message);
    useOptimisticThreadMessagesStore
      .getState()
      .acknowledgeMessages(threadRef, new Set([message.id]));

    // Simulate draft -> server route unmount followed immediately by remount.
    releaseDraftView();
    const releaseServerView = retainAttachmentPreviewHandoffs(threadRef);
    vi.advanceTimersByTime(500);

    expect(revokeSpy).not.toHaveBeenCalled();
    expect(
      selectAttachmentPreviewHandoffs(useOptimisticThreadMessagesStore.getState(), threadRef),
    ).toEqual({
      [message.id]: ["blob:http://localhost/survives"],
    });

    // Navigating away to another thread lets the grace timer revoke and clear.
    releaseServerView();
    vi.advanceTimersByTime(500);

    expect(
      selectAttachmentPreviewHandoffs(useOptimisticThreadMessagesStore.getState(), threadRef),
    ).toBe(EMPTY_ATTACHMENT_PREVIEW_HANDOFFS);
    expect(revokeSpy).toHaveBeenCalledTimes(1);
    expect(revokeSpy).toHaveBeenCalledWith("blob:http://localhost/survives");
  });

  it("revokes both optimistic and handed-off blob URLs when a thread is cleared", () => {
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const handedOff = makeMessage("message-1", ["blob:http://localhost/handed-off"]);
    const pending = makeMessage("message-2", ["blob:http://localhost/pending"]);

    useOptimisticThreadMessagesStore.getState().addMessage(threadRef, handedOff);
    useOptimisticThreadMessagesStore
      .getState()
      .acknowledgeMessages(threadRef, new Set([handedOff.id]));
    useOptimisticThreadMessagesStore.getState().addMessage(threadRef, pending);

    useOptimisticThreadMessagesStore.getState().clearThread(threadRef);

    expect(
      selectOptimisticThreadMessages(useOptimisticThreadMessagesStore.getState(), threadRef),
    ).toBe(EMPTY_OPTIMISTIC_THREAD_MESSAGES);
    expect(
      selectAttachmentPreviewHandoffs(useOptimisticThreadMessagesStore.getState(), threadRef),
    ).toBe(EMPTY_ATTACHMENT_PREVIEW_HANDOFFS);
    expect(revokeSpy).toHaveBeenCalledWith("blob:http://localhost/handed-off");
    expect(revokeSpy).toHaveBeenCalledWith("blob:http://localhost/pending");
  });

  it("preserves image slot positions when mixing non-blob and blob previews", () => {
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const message = makeMessage("message-1", [
      "data:image/png;base64,AAAA",
      "blob:http://localhost/second",
    ]);

    useOptimisticThreadMessagesStore.getState().addMessage(threadRef, message);
    useOptimisticThreadMessagesStore
      .getState()
      .acknowledgeMessages(threadRef, new Set([message.id]));

    expect(
      selectAttachmentPreviewHandoffs(useOptimisticThreadMessagesStore.getState(), threadRef),
    ).toEqual({
      [message.id]: [undefined, "blob:http://localhost/second"],
    });

    useOptimisticThreadMessagesStore.getState().clearPreviewHandoff(threadRef, message.id);

    expect(revokeSpy).toHaveBeenCalledTimes(1);
    expect(revokeSpy).toHaveBeenCalledWith("blob:http://localhost/second");
  });
});
