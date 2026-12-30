import { scopedThreadKey, scopeThreadRef } from "@threadlines/client-runtime";
import { CommandId, EnvironmentId, MessageId, ThreadId } from "@threadlines/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { runPromptStashStartupMaintenance } from "./lib/attachmentBlobMaintenance";
import { addFilesToThreadDraft } from "./components/chat/threadDraftFiles";
import { finishDraftSend } from "./draftSend";
import { saveComposerDraftAttachments } from "./composerDraftAttachmentSave";
import { clearComposerContent } from "./composerDraftContent";
import {
  COMPOSER_DRAFT_STORAGE_KEY,
  type ComposerAttachment,
  unchangedDraftSend,
  ensureDraftAttachmentsHydrated,
  hydrateAttachmentsFromPersisted,
  useComposerDraftStore,
  waitForComposerDraftHydration,
} from "./composerDraftStore";
import {
  clearAttachmentBlobsForTest,
  createMemoryAttachmentBlobBackend,
  draftAttachmentBlobKey,
  drawingAttachmentBlobKey,
  putAttachmentBlob,
  readAttachmentBlob,
  setAttachmentBlobBackendForTest,
  sweepOrphanedAttachmentBlobs,
} from "./lib/attachmentBlobStore";

const threadRef = scopeThreadRef(EnvironmentId.make("env-save"), ThreadId.make("thread-save"));
const threadKey = scopedThreadKey(threadRef);

function file(id: string, bytes: number, mimeType = "application/zip"): ComposerAttachment {
  const data = new File([new Uint8Array(bytes).fill(id.charCodeAt(0) & 0xff)], `${id}.bin`, {
    type: mimeType,
  });
  return {
    type: "file",
    kind: "other",
    id,
    name: data.name,
    mimeType: data.type,
    sizeBytes: data.size,
    file: data,
  };
}

function imageFile(id: string, bytes: number): ComposerAttachment {
  const data = new File([new Uint8Array(bytes).fill(7)], `${id}.png`, { type: "image/png" });
  return {
    type: "image",
    id,
    name: data.name,
    mimeType: data.type,
    sizeBytes: data.size,
    previewUrl: URL.createObjectURL(data),
    file: data,
  };
}

async function savedEntries(): Promise<
  ReadonlyArray<{ id: string; dataUrl?: string; sizeBytes: number }>
> {
  await new Promise((resolve) => setTimeout(resolve, 400));
  const raw = localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY);
  const stored = raw
    ? (JSON.parse(raw) as {
        state: {
          draftsByThreadKey: Record<
            string,
            { attachments?: Array<{ id: string; dataUrl?: string; sizeBytes: number }> }
          >;
        };
      })
    : null;
  return stored?.state.draftsByThreadKey[threadKey]?.attachments ?? [];
}

async function savedIds(): Promise<ReadonlyArray<string>> {
  return (await savedEntries()).map((entry) => entry.id);
}

describe("saveComposerDraftAttachments", () => {
  afterEach(async () => {
    setAttachmentBlobBackendForTest(null);
    useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
    localStorage.removeItem(COMPOSER_DRAFT_STORAGE_KEY);
    localStorage.removeItem("t3code:composer-drafts:v1");
    await clearAttachmentBlobsForTest();
  });

  const send = {
    commandId: CommandId.make("command"),
    messageId: MessageId.make("message"),
    threadKey,
  };

  async function reloadDrafts() {
    window.dispatchEvent(new Event("beforeunload"));
    useComposerDraftStore.setState({ draftsByThreadKey: {} });
    await useComposerDraftStore.persist.rehydrate();
    await waitForComposerDraftHydration();
  }

  it("joins interrupted and later drafts after reload, keeping both files", async () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, "Explain the charts");
    store.addAttachments(threadRef, [file("notes", 512)]);
    const saving = saveComposerDraftAttachments(threadRef);
    clearComposerContent(threadRef, send);
    store.setPrompt(threadRef, "Check the source too");
    store.addAttachments(threadRef, [file("source", 256)]);
    await saveComposerDraftAttachments(threadRef);
    await saving;
    await reloadDrafts();
    finishDraftSend(send, "missing");
    await ensureDraftAttachmentsHydrated(threadRef);
    const recovered = store.getComposerDraft(threadRef);
    expect(recovered?.prompt).toBe("Explain the charts\n\nCheck the source too");
    expect(recovered?.attachments.map((item) => item.file.size).sort()).toEqual([256, 512]);
    expect(unchangedDraftSend(recovered)).toBeUndefined();
    expect(Object.keys(useComposerDraftStore.getState().draftsByThreadKey)).toEqual([threadKey]);
  });

  it("keeps both files when one is replaced mid-save and the message is sent at once", async () => {
    const backend = createMemoryAttachmentBlobBackend();
    let release!: () => void;
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    setAttachmentBlobBackendForTest({
      ...backend,
      put: async (...args) => {
        await slow;
        return backend.put(...args);
      },
    });
    const store = useComposerDraftStore.getState();
    store.addAttachments(threadRef, [file("one", 128), file("two", 128)]);
    const older = saveComposerDraftAttachments(threadRef);
    store.removeAttachment(threadRef, "two");
    store.addAttachments(threadRef, [file("three", 128)]);
    const newer = saveComposerDraftAttachments(threadRef);
    clearComposerContent(threadRef, send);
    release();
    await Promise.all([older, newer]);
    await vi.waitFor(async () =>
      expect((await readAttachmentBlob(draftAttachmentBlobKey("two"))).status).toBe("not-found"),
    );
    await reloadDrafts();
    finishDraftSend(send, "missing");
    await ensureDraftAttachmentsHydrated(threadRef);
    expect(store.getComposerDraft(threadRef)?.attachments.map((item) => item.id)).toEqual([
      "one",
      "three",
    ]);
  });

  it("keeps a recovered draft and its file days later even if an older client rewrote storage", async () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, "Explain the charts");
    store.addAttachments(threadRef, [file("notes", 512)]);
    await saveComposerDraftAttachments(threadRef);
    clearComposerContent(threadRef, send);
    // An older client writes only the draft fields it knows.
    const stored = JSON.parse(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY)!);
    for (const draft of Object.values(stored.state.draftsByThreadKey)) {
      delete (draft as { send?: unknown }).send;
    }
    localStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(stored));
    await reloadDrafts();
    finishDraftSend(send, "missing");
    expect(unchangedDraftSend(store.getComposerDraft(threadRef))).toEqual(send);
    vi.setSystemTime(Date.now() + 7 * 86_400_000);
    try {
      await reloadDrafts();
      finishDraftSend(send, "missing");
      await ensureDraftAttachmentsHydrated(threadRef);
      const recovered = store.getComposerDraft(threadRef);
      expect(recovered?.prompt).toBe("Explain the charts");
      expect(recovered?.attachments[0]?.file.size).toBe(512);
      expect(unchangedDraftSend(recovered)).toEqual(send);
      store.removeAttachment(threadRef, "notes");
      expect(unchangedDraftSend(store.getComposerDraft(threadRef))).toBeUndefined();
      finishDraftSend(send, "accepted");
      expect(store.getComposerDraft(threadRef)?.prompt).toBe("Explain the charts");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a pending send through the startup sweep and releases its bytes on acceptance", async () => {
    const backend = createMemoryAttachmentBlobBackend();
    setAttachmentBlobBackendForTest(backend);
    const store = useComposerDraftStore.getState();
    store.addAttachments(threadRef, [file("old", 512)]);
    await saveComposerDraftAttachments(threadRef);
    const key = draftAttachmentBlobKey("old");
    await backend.put(key, new Blob(["kept"]), 1);
    await backend.put("draft:unused", new Blob(["unused"]), 1);
    clearComposerContent(threadRef, send);
    await runPromptStashStartupMaintenance({
      getEntries: () => [],
      setEntries: () => {},
      readPersistedEntries: () => [],
      persistEntries: () => {},
      hydratePersistedComposerAttachment: () => null,
      collectLiveStashKeys: () => new Set(),
      waitForDraftHydration: waitForComposerDraftHydration,
    });
    expect((await readAttachmentBlob("draft:unused")).status).toBe("not-found");
    expect((await readAttachmentBlob(key)).status).toBe("ok");
    finishDraftSend(send, "accepted");
    await vi.waitFor(async () => expect((await readAttachmentBlob(key)).status).toBe("not-found"));
  });

  it("saves large multi-MB attachments in IndexedDB without storing base64 in localStorage, and restores them after reload", async () => {
    // Two 4 MB images (8 MB total): would overflow both the old 3.5 MB cap and
    // the ~5 MB origin localStorage quota.
    const first = imageFile("retina-1", 4_000_000);
    const second = imageFile("retina-2", 4_000_000);
    useComposerDraftStore.getState().addAttachments(threadRef, [first, second]);

    expect(await saveComposerDraftAttachments(threadRef)).toBe("saved");
    expect(
      useComposerDraftStore.getState().getComposerDraft(threadRef)?.nonPersistedAttachmentIds,
    ).toEqual([]);

    const entries = await savedEntries();
    expect(entries.map((entry) => entry.id)).toEqual(["retina-1", "retina-2"]);
    expect(entries.every((entry) => entry.dataUrl === undefined)).toBe(true);
    // localStorage only holds lightweight metadata.
    expect((localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "").length).toBeLessThan(2_000);

    // Simulate a full page reload: clear memory, rehydrate from localStorage + IndexedDB.
    useComposerDraftStore.setState({ draftsByThreadKey: {} });
    await useComposerDraftStore.persist.rehydrate();
    await waitForComposerDraftHydration();

    const restored = useComposerDraftStore.getState().getComposerDraft(threadRef)?.attachments;
    expect(restored?.map((attachment) => [attachment.id, attachment.sizeBytes])).toEqual([
      ["retina-1", 4_000_000],
      ["retina-2", 4_000_000],
    ]);
    expect(restored?.[0]?.type === "image" && restored[0].previewUrl.startsWith("blob:")).toBe(
      true,
    );
  });

  it("marks attachments unsaved when IndexedDB rejects the write, while preserving a working legacy inline copy", async () => {
    const legacy = file("legacy-inline", 16, "text/plain");
    const fresh = file("fresh-file", 1_000);
    const store = useComposerDraftStore.getState();
    store.addAttachments(threadRef, [legacy]);
    await store.syncPersistedAttachments(threadRef, [
      {
        id: legacy.id,
        name: legacy.name,
        mimeType: legacy.mimeType,
        sizeBytes: legacy.sizeBytes,
        dataUrl: `data:text/plain;base64,${btoa("0123456789abcdef")}`,
      },
    ]);

    // Simulate IndexedDB being unavailable or over quota.
    setAttachmentBlobBackendForTest({
      put: async () => false,
      get: async () => ({ status: "error" }),
      deleteMany: async () => {},
      listMeta: async () => null,
    });

    store.addAttachments(threadRef, [fresh]);
    await saveComposerDraftAttachments(threadRef);

    // Legacy inline copy stays intact; only the new file is flagged unsaved.
    const entries = await savedEntries();
    expect(entries.map((entry) => entry.id)).toEqual(["legacy-inline"]);
    expect(entries[0]?.dataUrl).toContain("data:text/plain;base64,");
    expect(
      useComposerDraftStore.getState().getComposerDraft(threadRef)?.nonPersistedAttachmentIds,
    ).toEqual(["fresh-file"]);
  });

  it("migrates legacy inline dataUrl drafts (including t3code legacy key) into IndexedDB and retires the legacy key", async () => {
    const legacyPayload = JSON.stringify({
      version: 6,
      state: {
        draftsByThreadKey: {
          [threadKey]: {
            prompt: "keep my prompt",
            attachments: [
              {
                id: "legacy-shot",
                name: "shot.png",
                mimeType: "image/png",
                sizeBytes: 4,
                dataUrl: `data:image/png;base64,${btoa("PNG!")}`,
              },
            ],
          },
        },
        draftThreadsByThreadKey: {},
        logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      },
    });
    localStorage.setItem("t3code:composer-drafts:v1", legacyPayload);

    useComposerDraftStore.setState({ draftsByThreadKey: {} });
    await useComposerDraftStore.persist.rehydrate();
    await waitForComposerDraftHydration();

    // Primary key now holds compact metadata without dataUrl, and legacy key is retired.
    const entries = await savedEntries();
    expect(entries).toEqual([
      { id: "legacy-shot", name: "shot.png", mimeType: "image/png", sizeBytes: 4 },
    ]);
    expect(localStorage.getItem("t3code:composer-drafts:v1")).toBeNull();
    const blob = await readAttachmentBlob(draftAttachmentBlobKey("legacy-shot"));
    expect(blob.status).toBe("ok");
  });

  it("never lets a stale empty mount snapshot clear IndexedDB attachments that are hydrating", async () => {
    const item = file("hydrated-file", 256);
    useComposerDraftStore.getState().addAttachments(threadRef, [item]);
    await saveComposerDraftAttachments(threadRef);

    // Delay IndexedDB reads so a mount effect fires with attachments: [] mid-hydration.
    let releaseRead: () => void = () => {};
    const readBlocked = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const backing = createMemoryAttachmentBlobBackend();
    await backing.put(
      draftAttachmentBlobKey("hydrated-file"),
      new Blob([new Uint8Array(256).fill(1)], { type: "application/zip" }),
      Date.now(),
    );
    setAttachmentBlobBackendForTest({
      ...backing,
      get: async (key) => {
        await readBlocked;
        return backing.get(key);
      },
    });

    useComposerDraftStore.setState({ draftsByThreadKey: {} });
    await useComposerDraftStore.persist.rehydrate();
    // Simulate ChatComposer mounting before IDB finishes: passes stale empty list.
    const mountSave = saveComposerDraftAttachments(threadRef, { attachments: [] });
    releaseRead();

    expect(await mountSave).toBe("stale");
    await waitForComposerDraftHydration();
    expect(await savedIds()).toEqual(["hydrated-file"]);
    expect(
      useComposerDraftStore
        .getState()
        .getComposerDraft(threadRef)
        ?.attachments.map((a) => a.id),
    ).toEqual(["hydrated-file"]);
  });

  it("preserves metadata on transient IndexedDB read errors and recovers on retry, while pruning missing blobs", async () => {
    const kept = file("transient-error", 128);
    const gone = file("truly-missing", 64);
    useComposerDraftStore.getState().addAttachments(threadRef, [kept, gone]);
    await saveComposerDraftAttachments(threadRef);

    let failReads = true;
    const backing = createMemoryAttachmentBlobBackend();
    await backing.put(
      draftAttachmentBlobKey("transient-error"),
      new Blob([new Uint8Array(128).fill(9)], { type: "application/zip" }),
      Date.now(),
    );
    // `truly-missing` is intentionally absent from backing.
    setAttachmentBlobBackendForTest({
      ...backing,
      get: async (key) => {
        if (key === draftAttachmentBlobKey("transient-error") && failReads) {
          return { status: "error" };
        }
        return backing.get(key);
      },
    });

    useComposerDraftStore.setState({ draftsByThreadKey: {} });
    await useComposerDraftStore.persist.rehydrate();
    await waitForComposerDraftHydration();

    const afterFirstHydrate = useComposerDraftStore.getState().getComposerDraft(threadRef);
    // Missing blob metadata was pruned; transient error metadata was preserved.
    expect(afterFirstHydrate?.persistedAttachments.map((a) => a.id)).toEqual(["transient-error"]);
    expect(afterFirstHydrate?.failedHydrationAttachmentIds).toEqual(["transient-error"]);

    // Once IndexedDB recovers, retry loads the preserved attachment.
    failReads = false;
    await ensureDraftAttachmentsHydrated(threadRef, { retryFailed: true });
    const recovered = useComposerDraftStore.getState().getComposerDraft(threadRef);
    expect(recovered?.failedHydrationAttachmentIds).toEqual([]);
    expect(recovered?.attachments.map((a) => a.id)).toEqual(["transient-error"]);
  });

  it("never writes a list older than the draft's own when the draft changed during its reads", async () => {
    let release: () => void = () => {};
    const slow = file("recording", 1_000);
    const realRead = slow.file.arrayBuffer.bind(slow.file);
    Object.defineProperty(slow.file, "arrayBuffer", {
      value: () =>
        new Promise<ArrayBuffer>((resolve) => {
          release = () => void realRead().then(resolve);
        }),
    });
    const store = useComposerDraftStore.getState();
    store.addAttachments(threadRef, [slow]);
    const first = saveComposerDraftAttachments(threadRef);

    // While it reads: the user removes it and pastes another file, which saves.
    store.removeAttachment(threadRef, "recording");
    store.addAttachments(threadRef, [file("pasted", 1_000)]);
    expect(await saveComposerDraftAttachments(threadRef)).toBe("saved");

    release();
    expect(await first).toBe("stale");
    expect(await savedIds()).toEqual(["pasted"]);
    expect(
      useComposerDraftStore.getState().getComposerDraft(threadRef)?.nonPersistedAttachmentIds,
    ).toEqual([]);
    // Stale blob was cleaned up rather than leaked in IndexedDB.
    expect((await readAttachmentBlob(draftAttachmentBlobKey("recording"))).status).toBe(
      "not-found",
    );
  });

  it("reuses an in-flight save when called concurrently for the same attachment list", async () => {
    let reads = 0;
    const item = file("shared", 1_000);
    const realRead = item.file.arrayBuffer.bind(item.file);
    Object.defineProperty(item.file, "arrayBuffer", {
      value: () => {
        reads += 1;
        return realRead();
      },
    });
    useComposerDraftStore.getState().addAttachments(threadRef, [item]);
    const [a, b] = await Promise.all([
      saveComposerDraftAttachments(threadRef),
      saveComposerDraftAttachments(threadRef),
    ]);
    expect([a, b]).toEqual(["saved", "saved"]);
    expect(reads).toBe(1);
    expect(await savedIds()).toEqual(["shared"]);
  });

  it("sweeps only unreferenced IndexedDB blobs past the grace period", async () => {
    const now = Date.now();
    await putAttachmentBlob("draft:old-orphan", new Blob(["old"]), {
      updatedAt: now - 20 * 60_000,
    });
    await putAttachmentBlob("draft:fresh-orphan", new Blob(["fresh"]), { updatedAt: now - 30_000 });
    await putAttachmentBlob("draft:live-item", new Blob(["live"]), {
      updatedAt: now - 20 * 60_000,
    });

    const swept = await sweepOrphanedAttachmentBlobs(() => new Set(["draft:live-item"]), {
      graceMs: 10 * 60_000,
      now,
    });
    expect(swept).toBe(1);
    expect((await readAttachmentBlob("draft:old-orphan")).status).toBe("not-found");
    expect((await readAttachmentBlob("draft:fresh-orphan")).status).toBe("ok");
    expect((await readAttachmentBlob("draft:live-item")).status).toBe("ok");
  });
});

describe("drafts kept across tabs and reloads", () => {
  const otherThread = scopeThreadRef(EnvironmentId.make("env-save"), ThreadId.make("thread-other"));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 500));
  interface StoredDraft {
    prompt: string;
    attachments?: Array<{ id: string; name: string; mimeType: string; sizeBytes: number }>;
    terminalContexts?: Array<{ lineEnd: number }>;
    transcriptHighlightContexts?: Array<{ note: string | null }>;
    drawingContexts?: Array<{ id: string; note: string | null }>;
  }
  const storedDrafts = () =>
    (
      JSON.parse(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "{}") as {
        state?: { draftsByThreadKey?: Record<string, StoredDraft> };
      }
    ).state?.draftsByThreadKey ?? {};

  afterEach(async () => {
    setAttachmentBlobBackendForTest(null);
    useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
    localStorage.removeItem(COMPOSER_DRAFT_STORAGE_KEY);
    await clearAttachmentBlobsForTest();
  });

  /** Another tab's write: it changes storage and leaves its own writer stamp. */
  function writeFromAnotherTab(edit: (drafts: Record<string, StoredDraft>) => void) {
    const raw = JSON.parse(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "{}") as {
      state: { draftsByThreadKey: Record<string, StoredDraft> };
    };
    edit(raw.state.draftsByThreadKey);
    localStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(raw));
    localStorage.setItem(`${COMPOSER_DRAFT_STORAGE_KEY}:writer`, "another-tab:1");
  }

  /** What the browser tells every window but the one that saved. */
  function tellOfSave() {
    window.dispatchEvent(new StorageEvent("storage", { key: COMPOSER_DRAFT_STORAGE_KEY }));
  }

  it("keeps a draft another tab changed when this tab saves a different one", async () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, "first draft, from this tab");
    store.setPrompt(otherThread, "second draft, from this tab");
    await settle();

    // Another tab edits the first draft and writes every draft it holds. No
    // storage event is needed: this tab sees the other writer's stamp.
    writeFromAnotherTab((drafts) => {
      drafts[scopedThreadKey(threadRef)]!.prompt = "first draft, other tab";
    });

    // This tab still holds its old copy of the first draft, and edits the second.
    store.setPrompt(otherThread, "second draft, edited here");
    await settle();

    const drafts = storedDrafts();
    expect(drafts[scopedThreadKey(threadRef)]?.prompt).toBe("first draft, other tab");
    expect(drafts[scopedThreadKey(otherThread)]?.prompt).toBe("second draft, edited here");
  });

  it("keeps a draft another tab filled when this tab cleans it up as empty", async () => {
    const store = useComposerDraftStore.getState();
    // Empty here: only a mode, which is kept but holds nothing the user wrote.
    store.setRuntimeMode(threadRef, "full-access");
    store.setPrompt(otherThread, "unrelated");
    await settle();

    writeFromAnotherTab((drafts) => {
      drafts[scopedThreadKey(threadRef)]!.prompt = "typed in the other tab";
    });

    // This tab drops the draft it sees as empty (as starting a new thread does).
    useComposerDraftStore.setState((state) => {
      const { [scopedThreadKey(threadRef)]: _dropped, ...rest } = state.draftsByThreadKey;
      return { draftsByThreadKey: rest };
    });
    store.setPrompt(otherThread, "unrelated, edited");
    await settle();

    expect(storedDrafts()[scopedThreadKey(threadRef)]?.prompt).toBe("typed in the other tab");
  });

  it("does not overwrite another tab's newer prompt when background hydration completes", async () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, "initial prompt");
    store.addAttachments(threadRef, [file("pic", 32)]);
    await saveComposerDraftAttachments(threadRef);
    await settle();

    // Hold hydration so another tab edits the same draft's prompt while we hydrate.
    let releaseRead: () => void = () => {};
    const readHeld = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const backing = createMemoryAttachmentBlobBackend();
    await backing.put(
      draftAttachmentBlobKey("pic"),
      new Blob([new Uint8Array(32)], { type: "application/zip" }),
      Date.now(),
    );
    setAttachmentBlobBackendForTest({
      ...backing,
      get: async (key) => {
        await readHeld;
        return backing.get(key);
      },
    });

    useComposerDraftStore.setState({ draftsByThreadKey: {} });
    await useComposerDraftStore.persist.rehydrate();

    writeFromAnotherTab((drafts) => {
      drafts[threadKey]!.prompt = "newer prompt from other tab";
    });

    releaseRead();
    await waitForComposerDraftHydration();
    // Simulate a mounted composer effect calling saveComposerDraftAttachments
    // right after hydration completes: already-persisted attachments must not
    // mark the draft dirty and overwrite the other tab's newer prompt.
    const hydratedAttachments =
      useComposerDraftStore.getState().getComposerDraft(threadRef)?.attachments ?? [];
    expect(
      await saveComposerDraftAttachments(threadRef, { attachments: hydratedAttachments }),
    ).toBe("saved");
    // Edit a different thread in this tab; the hydrated draft must NOT be marked dirty.
    store.setPrompt(otherThread, "unrelated edit");
    await settle();

    expect(storedDrafts()[threadKey]?.prompt).toBe("newer prompt from other tab");
  });

  it("adds a picture beside what another window put in the draft since, not to the copy held here", async () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, "first words");
    await settle();
    // The other window goes on writing, and adds a picture of its own.
    await putAttachmentBlob(
      draftAttachmentBlobKey("theirs"),
      new Blob([new Uint8Array(8)], { type: "image/png" }),
    );
    writeFromAnotherTab((drafts) => {
      drafts[threadKey]!.prompt = "first words and more";
      drafts[threadKey]!.attachments = [
        { id: "theirs", name: "theirs.png", mimeType: "image/png", sizeBytes: 8 },
      ];
    });

    expect(
      await addFilesToThreadDraft(threadRef, [
        new File([new Uint8Array(16)], "ours.png", { type: "image/png" }),
      ]),
    ).toBe(true);
    await settle();

    const names = (attachments?: ReadonlyArray<{ readonly name: string }>) =>
      attachments?.map(({ name }) => name);
    const shown = useComposerDraftStore.getState().getComposerDraft(threadRef);
    expect([shown?.prompt, names(shown?.attachments)]).toEqual([
      "first words and more",
      ["theirs.png", "ours.png"],
    ]);
    const saved = storedDrafts()[threadKey];
    expect([saved?.prompt, names(saved?.attachments)]).toEqual([
      "first words and more",
      ["theirs.png", "ours.png"],
    ]);
  });

  it("keeps a picture another window adds while this one is changing the same draft", async () => {
    const store = useComposerDraftStore.getState();
    const shown = () => useComposerDraftStore.getState().getComposerDraft(threadRef);
    const names = () => ({
      shown: shown()?.attachments.map(({ id }) => id),
      saved: storedDrafts()[threadKey]?.attachments?.map(({ id }) => id),
    });
    const addFromAnotherWindow = async (id: string) => {
      await putAttachmentBlob(
        draftAttachmentBlobKey(id),
        new Blob([new Uint8Array(8)], { type: "image/png" }),
      );
      writeFromAnotherTab((drafts) => {
        const { prompt, attachments = [] } = drafts[threadKey]!;
        const added = { id, name: `${id}.png`, mimeType: "image/png", sizeBytes: 8 };
        drafts[threadKey] = { prompt, attachments: [...attachments, added] };
      });
      tellOfSave();
      await waitForComposerDraftHydration();
      await settle();
    };
    store.setPrompt(threadRef, "first words");
    store.addAttachments(threadRef, [imageFile("ours", 16)]);
    await saveComposerDraftAttachments(threadRef);
    await settle();

    // Typed here, not written yet.
    store.setPrompt(threadRef, "first words, and more typed here");
    await addFromAnotherWindow("added-there");
    expect(shown()?.prompt).toBe("first words, and more typed here");
    expect(storedDrafts()[threadKey]?.prompt).toBe("first words, and more typed here");
    expect(names()).toEqual({ shown: ["ours", "added-there"], saved: ["ours", "added-there"] });

    // One removed here stays removed.
    store.removeAttachment(threadRef, "ours");
    await addFromAnotherWindow("second");
    expect(names()).toEqual({ shown: ["added-there", "second"], saved: ["added-there", "second"] });

    // Sent here: what went out with the message is gone, the newcomer waits in the draft.
    clearComposerContent(threadRef);
    await addFromAnotherWindow("late");
    expect(shown()?.prompt).toBe("");
    expect(names()).toEqual({ shown: ["late"], saved: ["late"] });
  });

  it("undoes nothing another window did while a picture added here was being saved", async () => {
    const names = () => ({
      shown: useComposerDraftStore
        .getState()
        .getComposerDraft(threadRef)
        ?.attachments.map(({ name }) => name),
      saved: storedDrafts()[threadKey]?.attachments?.map(({ name }) => name),
    });
    const changeFromAnotherWindow = (edit: (draft: StoredDraft) => void) => {
      writeFromAnotherTab((drafts) => edit(drafts[threadKey]!));
      tellOfSave();
    };
    useComposerDraftStore.getState().setPrompt(threadRef, "first words");
    await settle();
    // A drop on the thread's row leaves a second save waiting for a moment.
    const shot = new File([new Uint8Array(16)], "shot.png", { type: "image/png" });
    await addFilesToThreadDraft(threadRef, [shot]);
    changeFromAnotherWindow((draft) => {
      draft.prompt = "first words, and more typed there";
    });
    await settle();
    expect(storedDrafts()[threadKey]?.prompt).toBe("first words, and more typed there");
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe(
      "first words, and more typed there",
    );
    expect(names()).toEqual({ shown: ["shot.png"], saved: ["shot.png"] });

    const second = new File([new Uint8Array(24)], "second.png", { type: "image/png" });
    await addFilesToThreadDraft(threadRef, [second]);
    changeFromAnotherWindow((draft) => {
      draft.attachments = draft.attachments!.filter(({ name }) => name !== "second.png");
    });
    await settle();
    expect(names()).toEqual({ shown: ["shot.png"], saved: ["shot.png"] });
  });

  it("shows both pictures another window adds one right after the other", async () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, "two of them");
    await settle();
    const ids = ["quick-one", "quick-two"];
    for (const id of ids) {
      await putAttachmentBlob(
        draftAttachmentBlobKey(id),
        new Blob([new Uint8Array(8)], { type: "image/png" }),
      );
    }
    for (const count of [1, 2]) {
      writeFromAnotherTab((drafts) => {
        drafts[threadKey]!.attachments = ids
          .slice(0, count)
          .map((id) => ({ id, name: `${id}.png`, mimeType: "image/png", sizeBytes: 8 }));
      });
      tellOfSave();
    }
    await expect
      .poll(() =>
        useComposerDraftStore
          .getState()
          .getComposerDraft(threadRef)
          ?.attachments.map(({ id }) => id),
      )
      .toEqual(ids);
  });

  it("says who wrote before other windows hear of the save", async () => {
    // One that heard first would write its old copy of every draft over it.
    const written: string[] = [];
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation((key) => {
      written.push(key);
    });
    try {
      useComposerDraftStore.getState().setPrompt(threadRef, "saved");
      await settle();
    } finally {
      setItem.mockRestore();
    }
    expect(written).toEqual([`${COMPOSER_DRAFT_STORAGE_KEY}:writer`, COMPOSER_DRAFT_STORAGE_KEY]);
  });

  it("keeps what storage doesn't have when another window changes the draft", async () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, "first words");
    store.addTerminalContexts(threadRef, [
      {
        id: "terminal-1",
        threadId: threadRef.threadId,
        createdAt: "2026-12-25T00:00:00.000Z",
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 1,
        lineEnd: 1,
        text: "error: it broke",
      },
    ]);
    // Still on its way to storage: nothing has saved it yet.
    store.addAttachments(threadRef, [imageFile("fresh", 16)]);
    await settle();

    writeFromAnotherTab((drafts) => {
      drafts[threadKey]!.prompt = "words from the other window";
    });
    tellOfSave();

    const draft = useComposerDraftStore.getState().getComposerDraft(threadRef);
    expect(draft?.prompt).toBe("words from the other window");
    expect(draft?.terminalContexts.map(({ text }) => text)).toEqual(["error: it broke"]);
    expect(draft?.attachments.map(({ id }) => id)).toEqual(["fresh"]);

    // The chip covers more lines there now: the output held here is not theirs.
    writeFromAnotherTab((drafts) => {
      drafts[threadKey]!.terminalContexts![0]!.lineEnd = 3;
    });
    tellOfSave();
    const [chip] =
      useComposerDraftStore.getState().getComposerDraft(threadRef)?.terminalContexts ?? [];
    expect([chip?.lineEnd, chip?.text]).toEqual([3, ""]);
  });

  /** Holds writes and reads of files until each is released, as large ones would take. */
  function holdFiles() {
    const backing = createMemoryAttachmentBlobBackend();
    const gate = () => {
      let release: () => void = () => {};
      const opened = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { opened, release };
    };
    const [writes, reads] = [gate(), gate()];
    setAttachmentBlobBackendForTest({
      ...backing,
      get: async (key) => {
        await reads.opened;
        return backing.get(key);
      },
      put: async (key, blob, updatedAt) => {
        await writes.opened;
        return backing.put(key, blob, updatedAt);
      },
    });
    return { backing, releaseWrites: writes.release, releaseReads: reads.release };
  }

  it("keeps what another window saves while the first picture here is on its way", async () => {
    const shown = () => useComposerDraftStore.getState().getComposerDraft(threadRef);
    useComposerDraftStore.getState().setPrompt(otherThread, "unrelated");
    await settle();
    const { backing, releaseWrites, releaseReads } = holdFiles();
    const added = addFilesToThreadDraft(threadRef, [
      new File([new Uint8Array(16)], "shot.png", { type: "image/png" }),
    ]);
    await vi.waitFor(() => expect(shown()?.attachments).toHaveLength(1));
    await backing.put(
      draftAttachmentBlobKey("theirs"),
      new Blob([new Uint8Array(8)], { type: "image/png" }),
      Date.now(),
    );
    writeFromAnotherTab((drafts) => {
      drafts[threadKey] = {
        prompt: "typed there",
        attachments: [{ id: "theirs", name: "theirs.png", mimeType: "image/png", sizeBytes: 8 }],
      };
    });
    tellOfSave();
    expect([shown()?.prompt, storedDrafts()[threadKey]?.prompt]).toEqual([
      "typed there",
      "typed there",
    ]);

    // Ours is saved before theirs has loaded here.
    releaseWrites();
    await settle();
    expect(storedDrafts()[threadKey]?.attachments?.map(({ name }) => name)).toContain("theirs.png");
    releaseReads();
    await added;
    await settle();
    for (const draft of [shown(), storedDrafts()[threadKey]]) {
      expect(draft?.attachments?.map(({ name }) => name)).toEqual(["theirs.png", "shot.png"]);
    }
  });

  it("leaves the order another window saved alone, so two windows never take turns", async () => {
    const store = useComposerDraftStore.getState();
    store.addAttachments(threadRef, [imageFile("one", 16), imageFile("two", 24)]);
    await saveComposerDraftAttachments(threadRef);
    await settle();
    writeFromAnotherTab((drafts) => {
      drafts[threadKey]!.attachments!.reverse();
    });
    tellOfSave();
    // What the open message box does once the draft changes.
    expect(await saveComposerDraftAttachments(threadRef)).toBe("saved");
    expect(await savedIds()).toEqual(["two", "one"]);
  });

  it("keeps both notes when two windows write one on different chips", async () => {
    const chip = (id: string) => ({
      id,
      threadId: threadRef.threadId,
      createdAt: "2026-12-25T00:00:00.000Z",
      sourceMessageId: MessageId.make(`message-${id}`),
      sourceRole: "assistant" as const,
      selectedText: `text ${id}`,
      note: "old",
    });
    const store = useComposerDraftStore.getState();
    store.addTranscriptHighlightContext(threadRef, chip("one"));
    store.addTranscriptHighlightContext(threadRef, chip("two"));
    await settle();
    store.updateTranscriptHighlightContextNote(threadRef, "one", "written here");
    writeFromAnotherTab((drafts) => {
      drafts[threadKey]!.transcriptHighlightContexts![1]!.note = "written there";
    });
    tellOfSave();
    const notes = (chips?: ReadonlyArray<{ readonly note: string | null }>) =>
      chips?.map(({ note }) => note);
    const shown = useComposerDraftStore.getState().getComposerDraft(threadRef);
    expect(notes(shown?.transcriptHighlightContexts)).toEqual(["written here", "written there"]);
    expect(notes(storedDrafts()[threadKey]?.transcriptHighlightContexts)).toEqual([
      "written here",
      "written there",
    ]);
  });

  it("shows the note another window gave a drawing while it was loading here", async () => {
    const { backing, releaseReads } = holdFiles();
    await backing.put(
      drawingAttachmentBlobKey("sketch"),
      new Blob([new Uint8Array(8)], { type: "image/png" }),
      Date.now(),
    );
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, "with a drawing");
    await settle();
    const drawing = {
      id: "sketch",
      threadId: threadRef.threadId,
      createdAt: "2026-12-25T00:00:00.000Z",
      note: "old",
      url: "http://localhost/",
      elements: [],
    };
    for (const note of ["old", "new"]) {
      writeFromAnotherTab((drafts) => {
        drafts[threadKey]!.drawingContexts = [{ ...drawing, note }];
      });
      tellOfSave();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    releaseReads();
    await expect
      .poll(() =>
        useComposerDraftStore
          .getState()
          .getComposerDraft(threadRef)
          ?.drawingContexts.map(({ note }) => note),
      )
      .toEqual(["new"]);
  });

  it("keeps a message that failed to send in the box after a reload, whatever another tab saves", async () => {
    const send = {
      commandId: CommandId.make("failed"),
      messageId: MessageId.make("failed-message"),
      threadKey,
    };
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, "Explain the charts");
    clearComposerContent(threadRef, send);
    finishDraftSend(send, "missing");
    await settle();

    useComposerDraftStore.setState({ draftsByThreadKey: {} });
    await useComposerDraftStore.persist.rehydrate();
    // The chat hasn't loaded yet, so nothing has checked whether the message arrived.
    expect(store.getComposerDraft(threadRef)?.prompt).toBe("Explain the charts");
    expect(unchangedDraftSend(store.getComposerDraft(threadRef))).toEqual(send);

    writeFromAnotherTab((drafts) => {
      drafts[scopedThreadKey(otherThread)] = { prompt: "from the other tab", attachments: [] };
    });
    store.setPrompt(threadRef, "Explain the charts and the tables");
    await settle();
    expect(storedDrafts()).toMatchObject({
      [threadKey]: { prompt: "Explain the charts and the tables" },
      [scopedThreadKey(otherThread)]: { prompt: "from the other tab" },
    });
    expect(Object.keys(storedDrafts())).toHaveLength(2);
  });

  it("brings an empty file back after a reload", async () => {
    const store = useComposerDraftStore.getState();
    const empty = file("empty", 0);
    store.addAttachments(threadRef, [empty]);
    await saveComposerDraftAttachments(threadRef);
    await settle();

    // A reload: the draft comes back from storage + IndexedDB.
    useComposerDraftStore.setState({ draftsByThreadKey: {} });
    await useComposerDraftStore.persist.rehydrate();
    await waitForComposerDraftHydration();

    const restored = useComposerDraftStore.getState().getComposerDraft(threadRef)?.attachments;
    expect(restored?.map((attachment) => [attachment.id, attachment.sizeBytes])).toEqual([
      ["empty", 0],
    ]);
    // A broken legacy record of size 0 is still not a file.
    expect(
      hydrateAttachmentsFromPersisted([
        { id: "broken", name: "x", mimeType: "text/plain", sizeBytes: 0, dataUrl: "garbage," },
      ]),
    ).toEqual([]);
  });
});
