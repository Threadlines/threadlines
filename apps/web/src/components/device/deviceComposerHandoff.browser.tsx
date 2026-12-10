import { scopedThreadKey, scopeThreadRef } from "@threadlines/client-runtime";
import {
  type DeviceLogsResult,
  EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  ThreadId,
} from "@threadlines/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  COMPOSER_DRAFT_STORAGE_KEY,
  type ComposerAttachment,
  composerDraftAttachmentCount,
  useComposerDraftStore,
  waitForComposerDraftHydration,
} from "~/composerDraftStore";
import {
  clearAttachmentBlobsForTest,
  drawingAttachmentBlobKey,
  readAttachmentBlob,
  setAttachmentBlobBackendForTest,
} from "~/lib/attachmentBlobStore";
import { publishComposerImageSupport } from "../chat/composerImageSupport";
import {
  attachDeviceDrawingToComposer,
  attachDeviceElementToComposer,
  attachDeviceScreenshotToComposer,
  attachDeviceTextToComposer,
  attachDeviceVisualDiffPairToComposer,
  deviceContextUrl,
  formatDeviceAxTreeForAttachment,
  formatDeviceLogsForAttachment,
} from "./deviceComposerHandoff";
import { useKeptDeviceRecordings } from "./deviceRecordingHandoff";

const threadRef = scopeThreadRef(
  EnvironmentId.make("env-handoff"),
  ThreadId.make("thread-handoff"),
);
const threadKey = scopedThreadKey(threadRef);

const pixel = {
  id: "emulator-5554",
  platform: "android" as const,
  name: "Pixel 9",
  version: "Android 15",
};

const samplePngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
const samplePngBlob = () => new Blob([samplePngBytes], { type: "image/png" });
const samplePngDataUrl = () =>
  `data:image/png;base64,${btoa(String.fromCharCode(...samplePngBytes))}`;

function existingFile(id: string): ComposerAttachment {
  const file = new File([new Uint8Array(8).fill(1)], `${id}.txt`, { type: "text/plain" });
  return {
    type: "file",
    kind: "text",
    id,
    name: file.name,
    mimeType: "text/plain",
    sizeBytes: file.size,
    file,
  };
}

const draft = () => useComposerDraftStore.getState().getComposerDraft(threadRef);

describe("deviceComposerHandoff", () => {
  beforeEach(() => {
    useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
    useKeptDeviceRecordings.setState({}, true);
    publishComposerImageSupport(threadKey, true);
  });

  afterEach(async () => {
    setAttachmentBlobBackendForTest(null);
    useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
    useKeptDeviceRecordings.setState({}, true);
    localStorage.removeItem(COMPOSER_DRAFT_STORAGE_KEY);
    await clearAttachmentBlobsForTest();
  });

  it("attaches a device screenshot, persists it to IndexedDB, and triggers composer handoff", async () => {
    const onHandoff = vi.fn();
    const result = await attachDeviceScreenshotToComposer({
      threadKey,
      threadRef,
      blob: samplePngBlob(),
      device: pixel,
      onComposerHandoff: onHandoff,
    });

    expect(result.status).toBe("attached");
    if (result.status !== "attached") return;
    expect(result.ids).toHaveLength(1);
    expect(onHandoff).toHaveBeenCalledTimes(1);
    expect(draft()?.attachments).toHaveLength(1);
    expect(draft()?.attachments[0]?.name).toMatch(/^pixel-9-\d{6}\.png$/);
    expect(draft()?.nonPersistedAttachmentIds).toEqual([]);
    expect(useKeptDeviceRecordings.getState()[threadKey]).toBeUndefined();
  });

  it("refuses screenshots and drawings when the selected model does not support images", async () => {
    publishComposerImageSupport(threadKey, false);

    const shot = await attachDeviceScreenshotToComposer({
      threadKey,
      threadRef,
      blob: samplePngBlob(),
      device: pixel,
    });
    expect(shot).toEqual({ status: "declined", reason: "images_unsupported" });

    const drawing = await attachDeviceDrawingToComposer({
      threadKey,
      threadRef,
      device: pixel,
      imageDataUrl: samplePngDataUrl(),
      note: "misaligned",
    });
    expect(drawing).toEqual({ status: "declined", reason: "images_unsupported" });

    const pair = await attachDeviceVisualDiffPairToComposer({
      threadKey,
      threadRef,
      device: pixel,
      beforeDataUrl: samplePngDataUrl(),
      afterDataUrl: samplePngDataUrl(),
    });
    expect(pair).toEqual({ status: "declined", reason: "images_unsupported" });
    expect(draft()).toBeNull();
  });

  it("keeps a downloadable fallback when IndexedDB rejects screenshot persistence", async () => {
    setAttachmentBlobBackendForTest({
      put: async () => false,
      get: async () => ({ status: "error" }),
      deleteMany: async () => {},
      listMeta: async () => null,
    });

    const result = await attachDeviceScreenshotToComposer({
      threadKey,
      threadRef,
      blob: samplePngBlob(),
      device: pixel,
    });

    expect(result.status).toBe("unsaved");
    expect(draft()?.attachments).toHaveLength(1);
    const kept = useKeptDeviceRecordings.getState()[threadKey] ?? [];
    expect(kept).toHaveLength(1);
    expect(kept[0]?.files).toHaveLength(1);
    expect(kept[0]?.message).toContain("reload");
  });

  it("persists a marked-up device drawing to IndexedDB and restores it cleanly after reload", async () => {
    const result = await attachDeviceDrawingToComposer({
      threadKey,
      threadRef,
      device: pixel,
      foregroundApp: { id: "com.example.shop", name: "Shop" },
      imageDataUrl: samplePngDataUrl(),
      note: "Button overlaps badge",
      circledElements: [
        {
          id: "ax-1",
          label: "Checkout",
          role: "Button",
          resourceId: "com.example.shop:id/checkout",
          x: 0.1,
          y: 0.8,
          width: 0.8,
          height: 0.08,
        },
      ],
    });

    expect(result.status).toBe("attached");
    if (result.status !== "attached") return;
    const drawingId = result.ids[0]!;
    expect(draft()?.drawingContexts).toHaveLength(1);
    expect(draft()?.drawingContexts[0]?.url).toBe(
      deviceContextUrl(pixel, { id: "com.example.shop", name: "Shop" }),
    );
    expect(draft()?.nonPersistedDrawingContextIds).toEqual([]);
    expect((await readAttachmentBlob(drawingAttachmentBlobKey(drawingId))).status).toBe("ok");

    // Simulate reload: wipe in-memory drafts, rehydrate from localStorage + IndexedDB.
    useComposerDraftStore.setState({ draftsByThreadKey: {} });
    await useComposerDraftStore.persist.rehydrate();
    await waitForComposerDraftHydration();

    const restored = draft()?.drawingContexts ?? [];
    expect(restored).toHaveLength(1);
    expect(restored[0]?.id).toBe(drawingId);
    expect(restored[0]?.note).toBe("Button overlaps badge");
    expect(restored[0]?.imageDataUrl).toBe(samplePngDataUrl());
    expect(restored[0]?.elements[0]?.testId).toBe("com.example.shop:id/checkout");
  });

  it("keeps a downloadable copy when IndexedDB rejects drawing persistence", async () => {
    setAttachmentBlobBackendForTest({
      put: async () => false,
      get: async () => ({ status: "error" }),
      deleteMany: async () => {},
      listMeta: async () => null,
    });

    const result = await attachDeviceDrawingToComposer({
      threadKey,
      threadRef,
      device: pixel,
      imageDataUrl: samplePngDataUrl(),
      note: "check padding",
    });

    expect(result.status).toBe("unsaved");
    expect(draft()?.drawingContexts).toHaveLength(1);
    const kept = useKeptDeviceRecordings.getState()[threadKey] ?? [];
    expect(kept).toHaveLength(1);
    expect(kept[0]?.files[0]?.fileName).toMatch(/^markup-pixel-9-\d{6}\.png$/);
  });

  it("counts drawings toward the 8-item attachment limit and reserves 2 slots atomically for before/after pairs", async () => {
    // 6 files + 1 drawing = 7 slots taken -> 1 slot left.
    useComposerDraftStore
      .getState()
      .addAttachments(threadRef, ["a", "b", "c", "d", "e", "f"].map(existingFile));
    const drawing = await attachDeviceDrawingToComposer({
      threadKey,
      threadRef,
      device: pixel,
      imageDataUrl: samplePngDataUrl(),
    });
    expect(drawing.status).toBe("attached");
    expect(composerDraftAttachmentCount(draft())).toBe(PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1);

    // Pair needs 2 slots: must fail atomically and attach neither image.
    const pair = await attachDeviceVisualDiffPairToComposer({
      threadKey,
      threadRef,
      device: pixel,
      beforeDataUrl: samplePngDataUrl(),
      afterDataUrl: samplePngDataUrl(),
    });
    expect(pair).toEqual({ status: "declined", reason: "attachment_limit" });
    expect(draft()?.attachments).toHaveLength(6);

    // One single screenshot fits in the final slot.
    const single = await attachDeviceScreenshotToComposer({
      threadKey,
      threadRef,
      blob: samplePngBlob(),
      device: pixel,
    });
    expect(single.status).toBe("attached");
    expect(composerDraftAttachmentCount(draft())).toBe(PROVIDER_SEND_TURN_MAX_ATTACHMENTS);

    // Next drawing or text attachment is declined at the cap.
    const overCap = await attachDeviceTextToComposer({
      threadKey,
      threadRef,
      name: "logs.txt",
      text: "hello",
    });
    expect(overCap).toEqual({ status: "declined", reason: "attachment_limit" });
  });

  it("attaches before/after pairs cleanly when 2 slots are free", async () => {
    const pair = await attachDeviceVisualDiffPairToComposer({
      threadKey,
      threadRef,
      device: pixel,
      beforeDataUrl: samplePngDataUrl(),
      afterDataUrl: samplePngDataUrl(),
    });
    expect(pair.status).toBe("attached");
    expect(draft()?.attachments).toHaveLength(2);
    expect(draft()?.attachments.map((entry) => entry.name)).toEqual([
      expect.stringMatching(/^before-pixel-9-\d{6}\.png$/),
      expect.stringMatching(/^after-pixel-9-\d{6}\.png$/),
    ]);
  });

  it("attaches inspected device elements with device:// URL and deduplicates repeats", () => {
    const element = {
      id: "btn-1",
      label: "Continue",
      role: "Button",
      resourceId: "com.example.app:id/continue",
      text: "Continue",
      x: 0.2,
      y: 0.7,
      width: 0.6,
      height: 0.08,
      bounds: { x: 200, y: 1400, width: 600, height: 160 },
    };

    const first = attachDeviceElementToComposer({
      threadRef,
      device: pixel,
      element,
      foregroundApp: { id: "com.example.app", name: "App" },
      note: "Too close to bottom bar",
    });
    const duplicate = attachDeviceElementToComposer({
      threadRef,
      device: pixel,
      element,
      foregroundApp: { id: "com.example.app", name: "App" },
      note: "Too close to bottom bar",
    });

    expect(duplicate.id).toBe(first.id);
    const picked = draft()?.pickedElementContexts ?? [];
    expect(picked).toHaveLength(1);
    expect(picked[0]?.url).toBe("device://android/emulator-5554/com.example.app");
    expect(picked[0]?.selector).toBe(
      'android:com.example.app:id/continue[label="Continue"]@(20%,70%)',
    );
    expect(picked[0]?.testId).toBe("com.example.app:id/continue");
    expect(picked[0]?.width).toBe(600);
    expect(picked[0]?.height).toBe(160);

    // Two distinct list rows sharing the same resourceId attach as separate chips.
    const row2 = attachDeviceElementToComposer({
      threadRef,
      device: pixel,
      element: {
        ...element,
        id: "btn-2",
        label: "Remove",
        text: "Remove",
        y: 0.82,
      },
      foregroundApp: { id: "com.example.app", name: "App" },
    });
    expect(row2.id).not.toBe(first.id);
    expect(draft()?.pickedElementContexts).toHaveLength(2);
  });

  it("preserves inspected device elements and their notes across a full reload", async () => {
    attachDeviceElementToComposer({
      threadRef,
      device: pixel,
      foregroundApp: { id: "com.example.app", name: "App" },
      note: "Padding is tight",
      element: {
        id: "ax-reload",
        label: "Save",
        role: "Button",
        resourceId: "com.example.app:id/save",
        x: 0.1,
        y: 0.9,
        width: 0.8,
        height: 0.06,
      },
    });
    // Wait for debounced localStorage persistence before reloading.
    await new Promise((resolve) => setTimeout(resolve, 450));

    useComposerDraftStore.setState({ draftsByThreadKey: {} });
    await useComposerDraftStore.persist.rehydrate();
    await waitForComposerDraftHydration();

    const restored = draft()?.pickedElementContexts ?? [];
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({
      name: "Save",
      note: "Padding is tight",
      url: "device://android/emulator-5554/com.example.app",
      testId: "com.example.app:id/save",
    });
  });

  it("allows removing a drawing whose IndexedDB hydration failed so sending is never permanently blocked", async () => {
    const attached = await attachDeviceDrawingToComposer({
      threadKey,
      threadRef,
      device: pixel,
      imageDataUrl: samplePngDataUrl(),
      note: "broken blob test",
    });
    expect(attached.status).toBe("attached");
    if (attached.status !== "attached") return;
    const drawingId = attached.ids[0]!;

    // Simulate persistent IndexedDB read error on reload.
    setAttachmentBlobBackendForTest({
      put: async () => false,
      get: async () => ({ status: "error" }),
      deleteMany: async () => {},
      listMeta: async () => null,
    });
    useComposerDraftStore.setState({ draftsByThreadKey: {} });
    await useComposerDraftStore.persist.rehydrate();
    await waitForComposerDraftHydration();

    expect(draft()?.failedHydrationDrawingContextIds).toEqual([drawingId]);
    expect(draft()?.drawingContexts).toEqual([]);

    // Removing the failed drawing clears the failed-hydration blocker completely.
    useComposerDraftStore.getState().removeDrawingContext(threadRef, drawingId);
    expect(draft()?.failedHydrationDrawingContextIds ?? []).toEqual([]);
    expect(draft()?.persistedDrawingContexts ?? []).toEqual([]);
  });

  it("formats logs and UI trees cleanly and attaches them as text files", async () => {
    const logsResult: DeviceLogsResult = {
      deviceId: pixel.id,
      platform: pixel.platform,
      source: "logcat",
      entries: [
        {
          timestamp: "12-10 10:01:02.123",
          level: "error",
          tag: "AuthRepo",
          pid: 4321,
          message: "Token refresh failed (401)",
        },
      ],
      truncated: false,
      foregroundApp: { id: "com.example.app", name: "App" },
      readAt: "2026-12-10T10:01:02.123Z",
    };
    const formattedLogs = formatDeviceLogsForAttachment(logsResult, pixel);
    expect(formattedLogs.name).toMatch(/^pixel-9-logs-\d{6}\.txt$/);
    expect(formattedLogs.text).toContain("Pixel 9 (Android 15)");
    expect(formattedLogs.text).toContain("Token refresh failed (401)");

    const treeFile = formatDeviceAxTreeForAttachment(
      {
        screenWidth: 1080,
        screenHeight: 2400,
        nodes: [
          {
            id: "n0",
            depth: 0,
            role: "ScrollView",
            label: "",
            x: 0,
            y: 0,
            width: 1,
            height: 1,
            scrollable: true,
            resourceId: "com.example.app:id/feed",
          },
          {
            id: "n1",
            depth: 1,
            role: "Button",
            label: "Refresh",
            x: 0.1,
            y: 0.1,
            width: 0.8,
            height: 0.1,
            clickable: true,
          },
        ],
        totalCount: 2,
        truncated: false,
      },
      pixel,
      { id: "com.example.app", name: "App" },
    );
    expect(treeFile.name).toMatch(/^pixel-9-ui-tree-\d{6}\.txt$/);
    expect(treeFile.text).toContain("com.example.app:id/feed");
    expect(treeFile.text).toContain("Refresh");

    const attached = await attachDeviceTextToComposer({
      threadKey,
      threadRef,
      ...formattedLogs,
      label: "the device logs",
    });
    expect(attached.status).toBe("attached");
    expect(draft()?.attachments[0]?.type).toBe("file");
  });
});
