import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@threadlines/client-runtime";
import * as Schema from "effect/Schema";
import {
  defaultInstanceIdForDriver,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  ThreadParticipantId,
  type ModelSelection,
  type ProviderOptionSelection,
} from "@threadlines/contracts";
import { createModelSelection } from "@threadlines/shared/model";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

// The composer draft's `modelSelectionByProvider` and
// `stickyModelSelectionByProvider` maps are keyed by `ProviderInstanceId`
// in production; these aliases keep the legacy-key migration tests concise.
const CODEX_INSTANCE = ProviderInstanceId.make("codex");
const CODEX_SECONDARY_INSTANCE = ProviderInstanceId.make("codex_secondary");
const CLAUDE_AGENT_INSTANCE = ProviderInstanceId.make("claudeAgent");
const CURSOR_INSTANCE = ProviderInstanceId.make("cursor");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_AGENT_DRIVER = ProviderDriverKind.make("claudeAgent");
const CURSOR_DRIVER = ProviderDriverKind.make("cursor");

type ProviderOptionSelectionBag = ReadonlyArray<ProviderOptionSelection>;
type ProviderOptionSelectionsByProvider = Partial<Record<string, ProviderOptionSelectionBag>>;

function toSelections(
  options: Record<string, string | boolean | undefined> | undefined,
): ReadonlyArray<ProviderOptionSelection> {
  const result: Array<ProviderOptionSelection> = [];
  if (!options) return result;
  for (const [id, value] of Object.entries(options)) {
    if (typeof value === "string" || typeof value === "boolean") {
      result.push({ id, value });
    }
  }
  return result;
}

function selectionsByProvider(
  options: Partial<Record<ProviderDriverKind, Record<string, string | boolean | undefined>>>,
): ProviderOptionSelectionsByProvider {
  const result: ProviderOptionSelectionsByProvider = {};
  for (const [provider, bag] of Object.entries(options) as Array<
    [ProviderDriverKind, Record<string, string | boolean | undefined>]
  >) {
    result[provider] = toSelections(bag);
  }
  return result;
}

// The draft seeder asks the git status the client already holds whether an
// inherited checkout still exists. Narrow module, stubbed per test.
const missingCheckoutPaths = new Set<string>();
vi.mock("./lib/gitStatusState", () => ({
  getGitStatusSnapshot: (target: { readonly cwd: string | null }) => ({
    data:
      target.cwd !== null && missingCheckoutPaths.has(target.cwd)
        ? { isRepo: false, pathMissing: true }
        : null,
    error: null,
    cause: null,
    isPending: false,
  }),
}));

import {
  COMPOSER_DRAFT_STORAGE_KEY,
  composerDraftHasUserContent,
  finalizePromotedDraftThreadByRef,
  markPromotedDraftThread,
  markPromotedDraftThreadByRef,
  markPromotedDraftThreads,
  markPromotedDraftThreadsByRef,
  useComposerDraftStore,
  DraftId,
  type ComposerImageAttachment,
} from "./composerDraftStore";
import { removeLocalStorageItem, setLocalStorageItem } from "./hooks/useLocalStorage";
import {
  INLINE_TERMINAL_CONTEXT_PLACEHOLDER,
  insertInlineTerminalContextPlaceholder,
  type TerminalContextDraft,
} from "./lib/terminalContext";
import type { TranscriptHighlightContextDraft } from "./lib/transcriptHighlightContext";
import { createDebouncedJSONStorage } from "./lib/storage";

function makeImage(input: {
  id: string;
  previewUrl: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
  lastModified?: number;
}): ComposerImageAttachment {
  const name = input.name ?? "image.png";
  const mimeType = input.mimeType ?? "image/png";
  const sizeBytes = input.sizeBytes ?? 4;
  const lastModified = input.lastModified ?? 1_700_000_000_000;
  const file = new File([new Uint8Array(sizeBytes).fill(1)], name, {
    type: mimeType,
    lastModified,
  });
  return {
    type: "image",
    id: input.id,
    name,
    mimeType,
    sizeBytes: file.size,
    previewUrl: input.previewUrl,
    file,
  };
}

function makeTerminalContext(input: {
  id: string;
  text?: string;
  terminalId?: string;
  terminalLabel?: string;
  lineStart?: number;
  lineEnd?: number;
}): TerminalContextDraft {
  return {
    id: input.id,
    threadId: ThreadId.make("thread-dedupe"),
    terminalId: input.terminalId ?? "default",
    terminalLabel: input.terminalLabel ?? "Terminal 1",
    lineStart: input.lineStart ?? 4,
    lineEnd: input.lineEnd ?? 5,
    text: input.text ?? "git status\nOn branch main",
    createdAt: "2026-03-13T12:00:00.000Z",
  };
}

function makeTranscriptHighlightContext(input: {
  id: string;
  selectedText?: string;
  note?: string;
  sourceMessageId?: string;
  sourceRole?: "assistant" | "user";
}): TranscriptHighlightContextDraft {
  return {
    id: input.id,
    threadId: ThreadId.make("thread-dedupe"),
    sourceMessageId: MessageId.make(input.sourceMessageId ?? "assistant-message-1"),
    sourceRole: input.sourceRole ?? "assistant",
    selectedText: input.selectedText ?? "selected assistant text",
    note: input.note ?? "this is my reply",
    createdAt: "2026-03-13T12:00:00.000Z",
  };
}

function resetComposerDraftStore() {
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    stickyModelSelectionByProvider: {},
    stickyActiveProvider: null,
  });
}

function modelSelection(
  provider: ProviderDriverKind,
  model: string,
  options?: Record<string, string | boolean | undefined>,
): ModelSelection {
  return createModelSelection(defaultInstanceIdForDriver(provider), model, toSelections(options));
}

function providerModelOptions(
  options: Partial<Record<string, Record<string, string | boolean | undefined>>>,
): ProviderOptionSelectionsByProvider {
  return selectionsByProvider(options);
}

const TEST_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const OTHER_TEST_ENVIRONMENT_ID = EnvironmentId.make("environment-remote");
const LEGACY_TEST_ENVIRONMENT_ID = EnvironmentId.make("__legacy__");

function threadKeyFor(
  threadId: ThreadId,
  environmentId: EnvironmentId = LEGACY_TEST_ENVIRONMENT_ID,
): string {
  if (environmentId === LEGACY_TEST_ENVIRONMENT_ID) {
    return threadId;
  }
  return scopedThreadKey(scopeThreadRef(environmentId, threadId));
}

function draftFor(threadId: ThreadId, environmentId: EnvironmentId = LEGACY_TEST_ENVIRONMENT_ID) {
  const store = useComposerDraftStore.getState().draftsByThreadKey;
  return store[threadKeyFor(threadId, environmentId)] ?? store[threadId] ?? undefined;
}

function draftByKey(key: string) {
  return useComposerDraftStore.getState().draftsByThreadKey[key] ?? undefined;
}

describe("composerDraftStore addAttachments", () => {
  const threadId = ThreadId.make("thread-dedupe");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
  let originalRevokeObjectUrl: typeof URL.revokeObjectURL;
  let revokeSpy: ReturnType<typeof vi.fn<(url: string) => void>>;

  beforeEach(() => {
    resetComposerDraftStore();
    originalRevokeObjectUrl = URL.revokeObjectURL;
    revokeSpy = vi.fn();
    URL.revokeObjectURL = revokeSpy;
  });

  afterEach(() => {
    URL.revokeObjectURL = originalRevokeObjectUrl;
  });

  it("deduplicates identical images in one batch by file signature", () => {
    const first = makeImage({
      id: "img-1",
      previewUrl: "blob:first",
      name: "same.png",
      mimeType: "image/png",
      sizeBytes: 12,
      lastModified: 12345,
    });
    const duplicate = makeImage({
      id: "img-2",
      previewUrl: "blob:duplicate",
      name: "same.png",
      mimeType: "image/png",
      sizeBytes: 12,
      lastModified: 12345,
    });

    useComposerDraftStore.getState().addAttachments(threadRef, [first, duplicate]);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.attachments.map((image) => image.id)).toEqual(["img-1"]);
    expect(revokeSpy).toHaveBeenCalledWith("blob:duplicate");
  });

  it("deduplicates against existing images across calls by file signature", () => {
    const first = makeImage({
      id: "img-a",
      previewUrl: "blob:a",
      name: "same.png",
      mimeType: "image/png",
      sizeBytes: 9,
      lastModified: 777,
    });
    const duplicateLater = makeImage({
      id: "img-b",
      previewUrl: "blob:b",
      name: "same.png",
      mimeType: "image/png",
      sizeBytes: 9,
      lastModified: 999,
    });

    useComposerDraftStore.getState().addAttachment(threadRef, first);
    useComposerDraftStore.getState().addAttachment(threadRef, duplicateLater);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.attachments.map((image) => image.id)).toEqual(["img-a"]);
    expect(revokeSpy).toHaveBeenCalledWith("blob:b");
  });

  it("does not revoke blob URLs that are still used by an accepted duplicate image", () => {
    const first = makeImage({
      id: "img-shared",
      previewUrl: "blob:shared",
    });
    const duplicateSameUrl = makeImage({
      id: "img-shared",
      previewUrl: "blob:shared",
    });

    useComposerDraftStore.getState().addAttachments(threadRef, [first, duplicateSameUrl]);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.attachments.map((image) => image.id)).toEqual(["img-shared"]);
    expect(revokeSpy).not.toHaveBeenCalledWith("blob:shared");
  });

  it("stores file attachments alongside images and dedupes them by signature", () => {
    const pdfFile = new File([new Uint8Array(24).fill(1)], "report.pdf", {
      type: "application/pdf",
    });
    const pdf = {
      type: "file" as const,
      kind: "pdf" as const,
      id: "file-1",
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: pdfFile.size,
      file: pdfFile,
    };
    const duplicatePdf = { ...pdf, id: "file-2" };
    const image = makeImage({ id: "img-1", previewUrl: "blob:img" });

    useComposerDraftStore.getState().addAttachments(threadRef, [pdf, duplicatePdf, image]);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.attachments.map((attachment) => attachment.id)).toEqual(["file-1", "img-1"]);
    expect(draft?.attachments[0]?.type).toBe("file");
  });
});

describe("composerDraftStore clearComposerContent", () => {
  const threadId = ThreadId.make("thread-clear");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
  let originalRevokeObjectUrl: typeof URL.revokeObjectURL;
  let revokeSpy: ReturnType<typeof vi.fn<(url: string) => void>>;

  beforeEach(() => {
    resetComposerDraftStore();
    originalRevokeObjectUrl = URL.revokeObjectURL;
    revokeSpy = vi.fn();
    URL.revokeObjectURL = revokeSpy;
  });

  afterEach(() => {
    URL.revokeObjectURL = originalRevokeObjectUrl;
  });

  it("does not revoke blob preview URLs when clearing composer content", () => {
    const first = makeImage({
      id: "img-optimistic",
      previewUrl: "blob:optimistic",
    });
    useComposerDraftStore.getState().addAttachment(threadRef, first);

    useComposerDraftStore.getState().clearComposerContent(threadRef);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft).toBeUndefined();
    expect(revokeSpy).not.toHaveBeenCalledWith("blob:optimistic");
  });

  it("clears attached drawings along with every other chip", () => {
    // Sending clears through here; a list this misses stays in the composer
    // as chips for a message that already went out.
    useComposerDraftStore.getState().setDrawingContexts(threadRef, [
      {
        id: "drawing-1",
        threadId,
        createdAt: "2026-07-29T00:00:00.000Z",
        note: "make the brick wall take up this entire area",
        imageDataUrl: "data:image/png;base64,AAAA",
        url: "http://localhost:4321/",
        elements: [],
      },
    ]);

    useComposerDraftStore.getState().clearComposerContent(threadRef);

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toBeUndefined();
  });
});

describe("composerDraftStore syncPersistedAttachments", () => {
  const threadId = ThreadId.make("thread-sync-persisted");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

  beforeEach(() => {
    removeLocalStorageItem(COMPOSER_DRAFT_STORAGE_KEY);
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      stickyModelSelectionByProvider: {},
      stickyActiveProvider: null,
    });
  });

  afterEach(() => {
    removeLocalStorageItem(COMPOSER_DRAFT_STORAGE_KEY);
  });

  it("treats malformed persisted draft storage as empty", async () => {
    const image = makeImage({
      id: "img-persisted",
      previewUrl: "blob:persisted",
    });
    useComposerDraftStore.getState().addAttachment(threadRef, image);
    setLocalStorageItem(
      COMPOSER_DRAFT_STORAGE_KEY,
      {
        version: 2,
        state: {
          draftsByThreadId: {
            [threadId]: {
              attachments: "not-an-array",
            },
          },
        },
      },
      Schema.Unknown,
    );

    useComposerDraftStore.getState().syncPersistedAttachments(threadRef, [
      {
        id: image.id,
        name: image.name,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
        dataUrl: image.previewUrl,
      },
    ]);
    await Promise.resolve();

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.persistedAttachments).toEqual([]);
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.nonPersistedAttachmentIds).toEqual([image.id]);
  });

  it("verifies saved attachment ids even when another thread's persisted draft has malformed fields", async () => {
    const image = makeImage({
      id: "img-ok",
      previewUrl: "blob:ok",
    });
    const activeKey = scopedThreadKey(threadRef);
    useComposerDraftStore.getState().addAttachment(threadRef, image);
    setLocalStorageItem(
      COMPOSER_DRAFT_STORAGE_KEY,
      {
        version: 6,
        state: {
          draftsByThreadKey: {
            "other-env:broken-thread": {
              prompt: "old draft",
              attachments: [],
              activeProvider: "123-invalid-slug",
            },
            [activeKey]: {
              prompt: "",
              attachments: [
                {
                  id: image.id,
                  name: image.name,
                  mimeType: image.mimeType,
                  sizeBytes: image.sizeBytes,
                },
              ],
            },
          },
          draftThreadsByThreadKey: {},
          logicalProjectDraftThreadKeyByLogicalProjectKey: {},
        },
      },
      Schema.Unknown,
    );

    await useComposerDraftStore.getState().syncPersistedAttachments(threadRef, [
      {
        id: image.id,
        name: image.name,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
      },
    ]);

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.persistedAttachments.map((a) => a.id)).toEqual([
      image.id,
    ]);
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.nonPersistedAttachmentIds).toEqual([]);
  });
});

describe("composerDraftStore pasted text", () => {
  const threadId = ThreadId.make("thread-pasted");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
  const pastedTexts = () => draftFor(threadId, TEST_ENVIRONMENT_ID)?.pastedTexts;

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("remembers what the user did not write through edits and a reload, until the send", () => {
    const comment = "> Please also delete the old table.";
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, `Fix this:\n${comment}`, [comment]);
    store.setPrompt(threadRef, `Fix this today:\n${comment}`);
    expect(pastedTexts()).toEqual([comment]);

    const { partialize, merge } = (
      useComposerDraftStore.persist as unknown as {
        getOptions: () => {
          partialize: (state: ReturnType<typeof useComposerDraftStore.getState>) => unknown;
          merge: (
            persistedState: unknown,
            currentState: ReturnType<typeof useComposerDraftStore.getState>,
          ) => ReturnType<typeof useComposerDraftStore.getState>;
        };
      }
    ).getOptions();
    const saved = JSON.parse(JSON.stringify(partialize(useComposerDraftStore.getState())));
    resetComposerDraftStore();
    useComposerDraftStore.setState(merge(saved, useComposerDraftStore.getInitialState()));
    expect(pastedTexts()).toEqual([comment]);

    // The next message starts with nothing of anybody else's in it.
    store.clearComposerContent(threadRef);
    store.setPrompt(threadRef, "Thanks");
    expect(pastedTexts()).toBeUndefined();
  });

  it("forgets what is gone from the box once the user starts over, not before an undo", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, "/compact", ["/compact"]);
    store.setPrompt(threadRef, "");
    store.setPrompt(threadRef, "/compact");
    expect(pastedTexts()).toEqual(["/compact"]);

    store.setPrompt(threadRef, "");
    store.setPrompt(threadRef, "/");
    store.setPrompt(threadRef, "/compact");
    expect(pastedTexts()).toBeUndefined();
  });

  it("keeps only what still stands when other text takes the place of the old", () => {
    const store = useComposerDraftStore.getState();
    const first = "> Rename this before the release.";
    const second = "> It shadows the outer one here.";
    store.setPrompt(threadRef, first, [first]);
    store.setPrompt(threadRef, `${first}\n\n${second}`, [second]);
    expect(pastedTexts()).toEqual([first, second]);
    store.setPrompt(threadRef, "What I asked earlier", []);
    expect(pastedTexts()).toBeUndefined();
  });
});

describe("composerDraftStore prefillEmptyPrompt", () => {
  const threadId = ThreadId.make("thread-prefill");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      stickyModelSelectionByProvider: {},
      stickyActiveProvider: null,
    });
  });

  it("fills an empty composer with the provided prompt", () => {
    useComposerDraftStore.getState().prefillEmptyPrompt(threadRef, "restored message");

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("restored message");
  });

  it("never clobbers text the user already typed", () => {
    useComposerDraftStore.getState().setPrompt(threadRef, "half-typed thought");
    useComposerDraftStore.getState().prefillEmptyPrompt(threadRef, "restored message");

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("half-typed thought");
  });

  it("treats whitespace-only drafts as empty and ignores empty prefills", () => {
    useComposerDraftStore.getState().setPrompt(threadRef, "   ");
    useComposerDraftStore.getState().prefillEmptyPrompt(threadRef, "restored message");
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("restored message");

    useComposerDraftStore.getState().prefillEmptyPrompt(threadRef, "   ");
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("restored message");
  });
});

describe("composerDraftStore terminal contexts", () => {
  const threadId = ThreadId.make("thread-dedupe");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      stickyModelSelectionByProvider: {},
      stickyActiveProvider: null,
    });
  });

  it("deduplicates identical terminal contexts by selection signature", () => {
    const first = makeTerminalContext({ id: "ctx-1" });
    const duplicate = makeTerminalContext({ id: "ctx-2" });

    useComposerDraftStore.getState().addTerminalContexts(threadRef, [first, duplicate]);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.prompt).toBe("");
    expect(draft?.terminalContexts.map((context) => context.id)).toEqual(["ctx-1"]);
  });

  it("updates same-line terminal contexts to the latest selected text", () => {
    useComposerDraftStore.getState().addTerminalContext(
      threadRef,
      makeTerminalContext({
        id: "ctx-initial",
        lineStart: 7,
        lineEnd: 7,
        text: "received",
      }),
    );
    useComposerDraftStore.getState().addTerminalContext(
      threadRef,
      makeTerminalContext({
        id: "ctx-latest",
        lineStart: 7,
        lineEnd: 7,
        text: "received: test text",
      }),
    );

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.terminalContexts).toMatchObject([
      {
        id: "ctx-initial",
        lineStart: 7,
        lineEnd: 7,
        text: "received: test text",
      },
    ]);
  });

  it("replaces overlapping terminal ranges with the latest selection", () => {
    useComposerDraftStore.getState().addTerminalContexts(threadRef, [
      makeTerminalContext({ id: "ctx-before", lineStart: 2, lineEnd: 3 }),
      makeTerminalContext({ id: "ctx-overlap-a", lineStart: 7, lineEnd: 7 }),
      makeTerminalContext({
        id: "ctx-other-terminal",
        terminalId: "terminal-2",
        terminalLabel: "Terminal 2",
        lineStart: 8,
        lineEnd: 8,
      }),
      makeTerminalContext({ id: "ctx-overlap-b", lineStart: 9, lineEnd: 10 }),
      makeTerminalContext({ id: "ctx-after", lineStart: 12, lineEnd: 13 }),
    ]);

    useComposerDraftStore.getState().addTerminalContext(
      threadRef,
      makeTerminalContext({
        id: "ctx-latest",
        lineStart: 7,
        lineEnd: 10,
        text: "expanded selected output",
      }),
    );

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.terminalContexts.map((context) => context.id)).toEqual([
      "ctx-before",
      "ctx-overlap-a",
      "ctx-other-terminal",
      "ctx-after",
    ]);
    expect(draft?.terminalContexts[1]).toMatchObject({
      lineStart: 7,
      lineEnd: 10,
      text: "expanded selected output",
    });
  });

  it("keeps non-overlapping terminal ranges as separate attachments", () => {
    useComposerDraftStore
      .getState()
      .addTerminalContexts(threadRef, [
        makeTerminalContext({ id: "ctx-first", lineStart: 7, lineEnd: 7 }),
        makeTerminalContext({ id: "ctx-second", lineStart: 9, lineEnd: 9 }),
      ]);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.terminalContexts.map((context) => context.id)).toEqual([
      "ctx-first",
      "ctx-second",
    ]);
  });

  it("removes pending terminal contexts for a closed terminal", () => {
    useComposerDraftStore.getState().addTerminalContexts(threadRef, [
      makeTerminalContext({ id: "ctx-terminal-1", terminalId: "terminal-1", lineStart: 7 }),
      makeTerminalContext({
        id: "ctx-terminal-2",
        terminalId: "terminal-2",
        terminalLabel: "Terminal 2",
        lineStart: 7,
      }),
    ]);

    useComposerDraftStore.getState().removeTerminalContextsForTerminal(threadRef, "terminal-1");

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.terminalContexts.map((context) => context.id)).toEqual(["ctx-terminal-2"]);
  });

  it("removes empty drafts when a closed terminal owned the only terminal context", () => {
    useComposerDraftStore
      .getState()
      .addTerminalContext(
        threadRef,
        makeTerminalContext({ id: "ctx-terminal-1", terminalId: "terminal-1" }),
      );

    useComposerDraftStore.getState().removeTerminalContextsForTerminal(threadRef, "terminal-1");

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toBeUndefined();
  });

  it("adds terminal contexts as removable attachments without inline prompt placeholders", () => {
    useComposerDraftStore
      .getState()
      .addTerminalContext(threadRef, makeTerminalContext({ id: "ctx-1" }));

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.prompt).toBe("");
    expect(draft?.terminalContexts.map((context) => context.id)).toEqual(["ctx-1"]);
  });

  it("sets terminal contexts without rewriting the prompt", () => {
    useComposerDraftStore.getState().setPrompt(threadRef, "please review");
    useComposerDraftStore
      .getState()
      .setTerminalContexts(threadRef, [makeTerminalContext({ id: "ctx-1" })]);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.prompt).toBe("please review");
    expect(draft?.terminalContexts.map((context) => context.id)).toEqual(["ctx-1"]);
  });

  it("clears terminal contexts when clearing composer content", () => {
    useComposerDraftStore
      .getState()
      .addTerminalContext(threadRef, makeTerminalContext({ id: "ctx-1" }));

    useComposerDraftStore.getState().clearComposerContent(threadRef);

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toBeUndefined();
  });

  it("inserts terminal contexts at the requested inline prompt position", () => {
    const firstInsertion = insertInlineTerminalContextPlaceholder("alpha beta", 6);
    const secondInsertion = insertInlineTerminalContextPlaceholder(firstInsertion.prompt, 0);

    expect(
      useComposerDraftStore
        .getState()
        .insertTerminalContext(
          threadRef,
          firstInsertion.prompt,
          makeTerminalContext({ id: "ctx-1" }),
          firstInsertion.contextIndex,
        ),
    ).toBe(true);
    expect(
      useComposerDraftStore.getState().insertTerminalContext(
        threadRef,
        secondInsertion.prompt,
        makeTerminalContext({
          id: "ctx-2",
          terminalLabel: "Terminal 2",
          lineStart: 9,
          lineEnd: 10,
        }),
        secondInsertion.contextIndex,
      ),
    ).toBe(true);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.prompt).toBe(
      `${INLINE_TERMINAL_CONTEXT_PLACEHOLDER} alpha ${INLINE_TERMINAL_CONTEXT_PLACEHOLDER} beta`,
    );
    expect(draft?.terminalContexts.map((context) => context.id)).toEqual(["ctx-2", "ctx-1"]);
  });

  it("omits terminal context text from persisted drafts", () => {
    useComposerDraftStore
      .getState()
      .addTerminalContext(threadRef, makeTerminalContext({ id: "ctx-persist" }));

    const persistApi = useComposerDraftStore.persist as unknown as {
      getOptions: () => {
        partialize: (state: ReturnType<typeof useComposerDraftStore.getState>) => unknown;
      };
    };
    const persistedState = persistApi.getOptions().partialize(useComposerDraftStore.getState()) as {
      draftsByThreadKey?: Record<string, { terminalContexts?: Array<Record<string, unknown>> }>;
    };

    expect(
      persistedState.draftsByThreadKey?.[threadKeyFor(threadId, TEST_ENVIRONMENT_ID)]
        ?.terminalContexts?.[0],
      "Expected terminal context metadata to be persisted.",
    ).toMatchObject({
      id: "ctx-persist",
      terminalId: "default",
      terminalLabel: "Terminal 1",
      lineStart: 4,
      lineEnd: 5,
    });
    expect(
      persistedState.draftsByThreadKey?.[threadKeyFor(threadId, TEST_ENVIRONMENT_ID)]
        ?.terminalContexts?.[0]?.text,
    ).toBeUndefined();
  });

  it("hydrates persisted terminal contexts without in-memory snapshot text", () => {
    const persistApi = useComposerDraftStore.persist as unknown as {
      getOptions: () => {
        merge: (
          persistedState: unknown,
          currentState: ReturnType<typeof useComposerDraftStore.getState>,
        ) => ReturnType<typeof useComposerDraftStore.getState>;
      };
    };
    const mergedState = persistApi.getOptions().merge(
      {
        draftsByThreadId: {
          [threadId]: {
            prompt: INLINE_TERMINAL_CONTEXT_PLACEHOLDER,
            attachments: [],
            terminalContexts: [
              {
                id: "ctx-rehydrated",
                threadId,
                createdAt: "2026-03-13T12:00:00.000Z",
                terminalId: "default",
                terminalLabel: "Terminal 1",
                lineStart: 4,
                lineEnd: 5,
              },
            ],
          },
        },
        draftThreadsByThreadId: {},
        projectDraftThreadIdByProjectKey: {},
      },
      useComposerDraftStore.getInitialState(),
    );

    const mergedDraft = mergedState.draftsByThreadKey[threadKeyFor(threadId)];
    expect(mergedDraft?.prompt).toBe("");
    expect(mergedDraft?.terminalContexts).toMatchObject([
      {
        id: "ctx-rehydrated",
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 4,
        lineEnd: 5,
        text: "",
      },
    ]);
  });

  it("sanitizes malformed persisted drafts during merge", () => {
    const persistApi = useComposerDraftStore.persist as unknown as {
      getOptions: () => {
        merge: (
          persistedState: unknown,
          currentState: ReturnType<typeof useComposerDraftStore.getState>,
        ) => ReturnType<typeof useComposerDraftStore.getState>;
      };
    };
    const mergedState = persistApi.getOptions().merge(
      {
        draftsByThreadId: {
          [threadId]: {
            prompt: "",
            attachments: "not-an-array",
            terminalContexts: "not-an-array",
            provider: "bogus-provider",
            modelOptions: "not-an-object",
          },
        },
        draftThreadsByThreadId: "not-an-object",
        projectDraftThreadIdByProjectKey: "not-an-object",
      },
      useComposerDraftStore.getInitialState(),
    );

    expect(mergedState.draftsByThreadKey[threadKeyFor(threadId)]).toBeUndefined();
    expect(mergedState.draftThreadsByThreadKey).toEqual({});
    expect(mergedState.logicalProjectDraftThreadKeyByLogicalProjectKey).toEqual({});
  });
});

describe("composerDraftStore transcript highlight contexts", () => {
  const threadId = ThreadId.make("thread-highlight");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("deduplicates identical transcript highlight contexts", () => {
    const first = makeTranscriptHighlightContext({ id: "highlight-1" });
    const duplicate = makeTranscriptHighlightContext({ id: "highlight-2" });

    useComposerDraftStore.getState().addTranscriptHighlightContexts(threadRef, [first, duplicate]);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.transcriptHighlightContexts.map((context) => context.id)).toEqual([
      "highlight-1",
    ]);
  });

  it("clears transcript highlight contexts when clearing composer content", () => {
    useComposerDraftStore
      .getState()
      .addTranscriptHighlightContext(
        threadRef,
        makeTranscriptHighlightContext({ id: "highlight-1" }),
      );

    useComposerDraftStore.getState().clearComposerContent(threadRef);

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toBeUndefined();
  });

  it("persists transcript highlight context text and note", () => {
    useComposerDraftStore.getState().addTranscriptHighlightContext(
      threadRef,
      makeTranscriptHighlightContext({
        id: "highlight-persist",
        selectedText: "selected quote",
        note: "my note",
      }),
    );

    const persistApi = useComposerDraftStore.persist as unknown as {
      getOptions: () => {
        partialize: (state: ReturnType<typeof useComposerDraftStore.getState>) => unknown;
      };
    };
    const persistedState = persistApi.getOptions().partialize(useComposerDraftStore.getState()) as {
      draftsByThreadKey?: Record<
        string,
        { transcriptHighlightContexts?: Array<Record<string, unknown>> }
      >;
    };

    expect(
      persistedState.draftsByThreadKey?.[threadKeyFor(threadId, TEST_ENVIRONMENT_ID)]
        ?.transcriptHighlightContexts?.[0],
    ).toMatchObject({
      id: "highlight-persist",
      sourceRole: "assistant",
      sourceMessageId: "assistant-message-1",
      selectedText: "selected quote",
      note: "my note",
    });
  });

  it("updates a transcript highlight context note in place", () => {
    useComposerDraftStore
      .getState()
      .addTranscriptHighlightContext(
        threadRef,
        makeTranscriptHighlightContext({ id: "highlight-edit", note: "first note" }),
      );

    useComposerDraftStore
      .getState()
      .updateTranscriptHighlightContextNote(threadRef, "highlight-edit", "\nrevised note\n");

    const updated = draftFor(threadId, TEST_ENVIRONMENT_ID)?.transcriptHighlightContexts.find(
      (context) => context.id === "highlight-edit",
    );
    expect(updated?.note).toBe("revised note");
  });

  it("ignores empty transcript highlight note edits", () => {
    useComposerDraftStore
      .getState()
      .addTranscriptHighlightContext(
        threadRef,
        makeTranscriptHighlightContext({ id: "highlight-edit", note: "keep me" }),
      );

    useComposerDraftStore
      .getState()
      .updateTranscriptHighlightContextNote(threadRef, "highlight-edit", "   ");

    const updated = draftFor(threadId, TEST_ENVIRONMENT_ID)?.transcriptHighlightContexts.find(
      (context) => context.id === "highlight-edit",
    );
    expect(updated?.note).toBe("keep me");
  });

  it("hydrates persisted transcript highlight contexts", () => {
    const persistApi = useComposerDraftStore.persist as unknown as {
      getOptions: () => {
        merge: (
          persistedState: unknown,
          currentState: ReturnType<typeof useComposerDraftStore.getState>,
        ) => ReturnType<typeof useComposerDraftStore.getState>;
      };
    };
    const mergedState = persistApi.getOptions().merge(
      {
        draftsByThreadId: {
          [threadId]: {
            prompt: "",
            attachments: [],
            transcriptHighlightContexts: [
              {
                id: "highlight-rehydrated",
                threadId,
                createdAt: "2026-03-13T12:00:00.000Z",
                sourceMessageId: "assistant-message-1",
                sourceRole: "assistant",
                selectedText: "selected quote",
                note: "my note",
              },
            ],
          },
        },
        draftThreadsByThreadId: {},
        projectDraftThreadIdByProjectKey: {},
      },
      useComposerDraftStore.getInitialState(),
    );

    expect(
      mergedState.draftsByThreadKey[threadKeyFor(threadId)]?.transcriptHighlightContexts,
    ).toMatchObject([
      {
        id: "highlight-rehydrated",
        sourceMessageId: MessageId.make("assistant-message-1"),
        sourceRole: "assistant",
        selectedText: "selected quote",
        note: "my note",
      },
    ]);
  });
});

describe("composerDraftHasUserContent", () => {
  const draftId = DraftId.make("draft-content");
  const threadId = ThreadId.make("thread-content");
  const projectRef = scopeProjectRef(TEST_ENVIRONMENT_ID, ProjectId.make("project-content"));

  beforeEach(() => {
    resetComposerDraftStore();
    // The context setters resolve their target through the draft session, so
    // the draft has to exist before anything can be attached to it.
    useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, draftId, { threadId });
  });

  const currentDraft = () => useComposerDraftStore.getState().getComposerDraft(draftId);

  it("counts typed text and every context kind, but never settings alone", () => {
    const store = useComposerDraftStore.getState();
    expect(composerDraftHasUserContent(currentDraft())).toBe(false);

    // Ambient defaults, not work in progress: a draft carrying only a model,
    // runtime or interaction choice is still an empty draft.
    store.setModelSelection(draftId, modelSelection(CODEX_DRIVER, "gpt-5.1-codex"));
    store.setRuntimeMode(draftId, "approval-required");
    store.setInteractionMode(draftId, "plan");
    expect(composerDraftHasUserContent(currentDraft())).toBe(false);

    store.setPrompt(draftId, "  \n  ");
    expect(composerDraftHasUserContent(currentDraft())).toBe(false);
    store.setPrompt(draftId, "half a thought");
    expect(composerDraftHasUserContent(currentDraft())).toBe(true);
    store.setPrompt(draftId, "");
    expect(composerDraftHasUserContent(currentDraft())).toBe(false);

    // Each chip kind stands on its own, with no prompt at all.
    store.addAttachments(draftId, [makeImage({ id: "image-1", previewUrl: "blob:image-1" })]);
    expect(composerDraftHasUserContent(currentDraft())).toBe(true);
    store.removeAttachment(draftId, "image-1");
    expect(composerDraftHasUserContent(currentDraft())).toBe(false);

    store.setTerminalContexts(draftId, [makeTerminalContext({ id: "terminal-1" })]);
    expect(composerDraftHasUserContent(currentDraft())).toBe(true);
    store.setTerminalContexts(draftId, []);
    expect(composerDraftHasUserContent(currentDraft())).toBe(false);

    store.setTranscriptHighlightContexts(draftId, [
      makeTranscriptHighlightContext({ id: "highlight-1" }),
    ]);
    expect(composerDraftHasUserContent(currentDraft())).toBe(true);
    store.setTranscriptHighlightContexts(draftId, []);
    expect(composerDraftHasUserContent(currentDraft())).toBe(false);

    store.addFileSelectionContext(draftId, {
      id: "file-1",
      threadId: draftId,
      createdAt: "2026-03-13T12:00:00.000Z",
      relativePath: "apps/web/src/app.tsx",
      startLine: 12,
      endLine: 18,
      selectedText: "return <App />;",
    });
    expect(composerDraftHasUserContent(currentDraft())).toBe(true);
    store.clearFileSelectionContexts(draftId);
    expect(composerDraftHasUserContent(currentDraft())).toBe(false);

    store.setPickedElementContexts(draftId, [
      {
        id: "element-1",
        threadId: ThreadId.make("thread-content"),
        createdAt: "2026-03-13T12:00:00.000Z",
        note: null,
        styleChanges: [],
        tagName: "button",
        role: "button",
        name: "Send",
        selector: "#send",
        text: "Send",
        width: 64,
        height: 24,
        url: "http://localhost:5173/",
      },
    ]);
    expect(composerDraftHasUserContent(currentDraft())).toBe(true);
    store.setPickedElementContexts(draftId, []);
    expect(composerDraftHasUserContent(currentDraft())).toBe(false);

    store.setDrawingContexts(draftId, [
      {
        id: "drawing-1",
        threadId: ThreadId.make("thread-content"),
        createdAt: "2026-03-13T12:00:00.000Z",
        note: "this bit",
        imageDataUrl: "data:image/png;base64,AAAA",
        url: "http://localhost:5173/",
        elements: [],
      },
    ]);
    expect(composerDraftHasUserContent(currentDraft())).toBe(true);
    store.setDrawingContexts(draftId, []);
    expect(composerDraftHasUserContent(currentDraft())).toBe(false);
  });
});

describe("composerDraftStore project draft thread mapping", () => {
  const projectId = ProjectId.make("project-a");
  const otherProjectId = ProjectId.make("project-b");
  const projectRef = scopeProjectRef(TEST_ENVIRONMENT_ID, projectId);
  const otherProjectRef = scopeProjectRef(TEST_ENVIRONMENT_ID, otherProjectId);
  const remoteProjectRef = scopeProjectRef(OTHER_TEST_ENVIRONMENT_ID, projectId);
  const threadId = ThreadId.make("thread-a");
  const otherThreadId = ThreadId.make("thread-b");
  const draftId = DraftId.make("draft-a");
  const otherDraftId = DraftId.make("draft-b");
  const sharedDraftId = DraftId.make("draft-shared");
  const localDraftId = DraftId.make("draft-local");
  const remoteDraftId = DraftId.make("draft-remote");

  beforeEach(() => {
    resetComposerDraftStore();
    missingCheckoutPaths.clear();
  });

  // Reusing an empty draft for a new thread carries its checkout forward. When
  // that folder has been deleted the carried-over path spread one broken thread
  // across the project: no git status, no source control, and a checkout picker
  // that had hidden itself, so there was no way back to the project root.
  it("drops a carried-over checkout that is known to be gone", () => {
    const deadWorktree = "/tmp/worktree-deleted";
    useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: "feature/x",
      worktreePath: deadWorktree,
    });
    missingCheckoutPaths.add(deadWorktree);

    // Reusing the draft for a new thread: no checkout stated, so it inherits.
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(projectRef, draftId, { threadId: otherThreadId });

    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      worktreePath: null,
      branch: null,
      envMode: "local",
    });
  });

  it("still carries over a checkout that is still on disk", () => {
    const liveWorktree = "/tmp/worktree-live";
    useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: "feature/x",
      worktreePath: liveWorktree,
    });

    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(projectRef, draftId, { threadId: otherThreadId });

    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      worktreePath: liveWorktree,
      branch: "feature/x",
      envMode: "worktree",
    });
  });

  // A new thread set up as a room keeps its agents until the first message
  // creates the thread with them.
  it("keeps a draft's agents across a reload, and not across projects or a send", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    const room = {
      agents: [
        {
          id: ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d"),
          handle: "GPT-6-Astra",
          role: "Reviewer",
          modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-6-astra" },
        },
      ],
      agentRole: "Builder",
    };
    store.setDraftRoom(draftId, room);

    const persistApi = useComposerDraftStore.persist as unknown as {
      getOptions: () => {
        partialize: (state: ReturnType<typeof useComposerDraftStore.getState>) => unknown;
        merge: (
          persistedState: unknown,
          currentState: ReturnType<typeof useComposerDraftStore.getState>,
        ) => ReturnType<typeof useComposerDraftStore.getState>;
      };
    };
    const persisted = JSON.parse(
      JSON.stringify(persistApi.getOptions().partialize(useComposerDraftStore.getState())),
    );
    resetComposerDraftStore();
    useComposerDraftStore.setState(
      persistApi.getOptions().merge(persisted, useComposerDraftStore.getState()),
    );
    expect(useComposerDraftStore.getState().getDraftThread(draftId)?.room).toEqual(room);

    // Once it is being sent, the server thread owns its agents.
    useComposerDraftStore.getState().markDraftThreadPromoting(draftId);
    useComposerDraftStore.getState().setDraftRoom(draftId, null);
    expect(useComposerDraftStore.getState().getDraftThread(draftId)?.room).toEqual(room);

    // Another project: its agents' models belonged to the first one.
    resetComposerDraftStore();
    useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, draftId, { threadId });
    useComposerDraftStore.getState().setDraftRoom(draftId, room);
    useComposerDraftStore
      .getState()
      .setDraftThreadContext(draftId, { projectRef: otherProjectRef });
    expect(useComposerDraftStore.getState().getDraftThread(draftId)?.room).toBeUndefined();
  });

  it("atomically swaps a draft's main model and room, clearing stale options on the new main", () => {
    const claudeInstance = ProviderInstanceId.make("claudeAgent");
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setModelSelection(draftId, {
      instanceId: CODEX_INSTANCE,
      model: "gpt-6-astra",
      options: [{ id: "reasoningEffort", value: "low" }],
    });
    store.setModelSelection(draftId, {
      instanceId: claudeInstance,
      model: "claude-opus-5-5",
      options: [{ id: "reasoningEffort", value: "high" }],
    });
    const swappedRoom = {
      agents: [
        {
          id: ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d"),
          handle: "Opus 5.5",
          role: "Builder",
          modelSelection: {
            instanceId: claudeInstance,
            model: "claude-opus-5-5",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
        },
      ],
      agentRole: "Reviewer",
    };
    store.setDraftMainModelAndRoom(
      draftId,
      { instanceId: CODEX_INSTANCE, model: "gpt-6-astra" },
      swappedRoom,
    );
    const updated = useComposerDraftStore.getState();
    const draft = updated.getComposerDraft(draftId);
    expect(draft?.activeProvider).toBe(CODEX_INSTANCE);
    expect(draft?.modelPicked).toBe(true);
    // Incoming agent had no options, so stale options for codex are cleared.
    expect(draft?.modelSelectionByProvider[CODEX_INSTANCE]).toEqual({
      instanceId: CODEX_INSTANCE,
      model: "gpt-6-astra",
    });
    expect(updated.getDraftThread(draftId)?.room).toEqual(swappedRoom);
  });

  // A project with no repository is filed under its folder, so the key a
  // draft is filed under is not always the project's id.
  it("keeps a draft's project across a reload when it is filed under a folder", () => {
    const folderKey = `${TEST_ENVIRONMENT_ID}:/users/me/notes`;
    useComposerDraftStore
      .getState()
      .setLogicalProjectDraftThreadId(folderKey, projectRef, draftId, { threadId });

    const persistApi = useComposerDraftStore.persist as unknown as {
      getOptions: () => {
        partialize: (state: ReturnType<typeof useComposerDraftStore.getState>) => unknown;
        merge: (
          persistedState: unknown,
          currentState: ReturnType<typeof useComposerDraftStore.getState>,
        ) => ReturnType<typeof useComposerDraftStore.getState>;
      };
    };
    const persisted = JSON.parse(
      JSON.stringify(persistApi.getOptions().partialize(useComposerDraftStore.getState())),
    );
    resetComposerDraftStore();
    useComposerDraftStore.setState(
      persistApi.getOptions().merge(persisted, useComposerDraftStore.getState()),
    );

    const reloaded = useComposerDraftStore.getState();
    expect(reloaded.getDraftThread(draftId)?.projectId).toBe(projectId);
    expect(reloaded.getDraftSessionByLogicalProjectKey(folderKey)?.draftId).toBe(draftId);
  });

  it("still takes an older draft's environment from the project key it was saved under", () => {
    const persistApi = useComposerDraftStore.persist as unknown as {
      getOptions: () => {
        merge: (
          persistedState: unknown,
          currentState: ReturnType<typeof useComposerDraftStore.getState>,
        ) => ReturnType<typeof useComposerDraftStore.getState>;
      };
    };
    const projectKey = scopedProjectKey(projectRef);
    const mergedState = persistApi.getOptions().merge(
      {
        draftsByThreadId: {},
        draftThreadsByThreadId: {
          [`environment-old:${threadId}`]: {
            projectId,
            environmentId: TEST_ENVIRONMENT_ID,
            logicalProjectKey: projectKey,
          },
        },
        projectDraftThreadIdByProjectKey: { [projectKey]: `environment-old:${threadId}` },
      },
      useComposerDraftStore.getInitialState(),
    );

    expect(Object.values(mergedState.draftThreadsByThreadKey)).toMatchObject([
      { threadId, environmentId: TEST_ENVIRONMENT_ID, projectId },
    ]);
  });

  it("stores and reads project draft thread ids via actions", () => {
    const store = useComposerDraftStore.getState();
    expect(store.getDraftThreadByProjectRef(projectRef)).toBeNull();
    expect(store.getDraftThread(draftId)).toBeNull();

    store.setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: "feature/test",
      worktreePath: "/tmp/worktree-test",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toMatchObject({
      threadId,
      environmentId: TEST_ENVIRONMENT_ID,
      projectId,
      logicalProjectKey: scopedProjectKey(projectRef),
      branch: "feature/test",
      worktreePath: "/tmp/worktree-test",
      envMode: "worktree",
      runtimeMode: "auto",
      interactionMode: "default",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      environmentId: TEST_ENVIRONMENT_ID,
      projectId,
      logicalProjectKey: scopedProjectKey(projectRef),
      branch: "feature/test",
      worktreePath: "/tmp/worktree-test",
      envMode: "worktree",
      runtimeMode: "auto",
      interactionMode: "default",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
  });

  it("adopts a placeholder-keyed draft instead of leaving it behind for a duplicate", () => {
    const repositoryProjectKey = "github.com/acme/app";
    const store = useComposerDraftStore.getState();
    // A draft opened before the project's repository identity arrived.
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "half-written prompt");

    const adopted = useComposerDraftStore
      .getState()
      .adoptDraftSessionForLogicalProjectKey(projectRef, repositoryProjectKey);

    expect(adopted?.draftId).toBe(draftId);
    const afterAdoption = useComposerDraftStore.getState();
    expect(afterAdoption.getDraftSessionByLogicalProjectKey(repositoryProjectKey)?.draftId).toBe(
      draftId,
    );
    expect(
      afterAdoption.getDraftSessionByLogicalProjectKey(scopedProjectKey(projectRef)),
    ).toBeNull();
    expect(afterAdoption.getDraftThread(draftId)?.logicalProjectKey).toBe(repositoryProjectKey);
    expect(draftByKey(draftId)?.prompt).toBe("half-written prompt");

    // The draft is already reachable under its real identity, so a second call
    // must not re-key anything.
    expect(
      useComposerDraftStore
        .getState()
        .adoptDraftSessionForLogicalProjectKey(projectRef, repositoryProjectKey),
    ).toBeNull();
  });

  it("clears only matching project draft mapping entries", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "hello");

    store.clearProjectDraftThreadById(projectRef, otherDraftId);
    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)?.threadId).toBe(
      threadId,
    );

    store.clearProjectDraftThreadById(projectRef, draftId);
    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toBeNull();
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toBeNull();
    expect(draftByKey(draftId)).toBeUndefined();
  });

  it("clears project draft mapping by project id", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "hello");
    store.clearProjectDraftThreadId(projectRef);
    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toBeNull();
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toBeNull();
    expect(draftByKey(draftId)).toBeUndefined();
  });

  it("revokes draft image blob URLs when clearing a project's draft thread", () => {
    const store = useComposerDraftStore.getState();
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    const revokeSpy = vi.fn<(url: string) => void>();
    URL.revokeObjectURL = revokeSpy;

    try {
      store.setProjectDraftThreadId(projectRef, draftId, { threadId });
      store.addAttachment(
        draftId,
        makeImage({ id: "img-project-clear", previewUrl: "blob:clear" }),
      );

      store.clearProjectDraftThreadId(projectRef);

      expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toBeNull();
      expect(useComposerDraftStore.getState().getDraftThread(draftId)).toBeNull();
      expect(revokeSpy).toHaveBeenCalledWith("blob:clear");
    } finally {
      URL.revokeObjectURL = originalRevokeObjectUrl;
    }
  });

  it("revokes draft image blob URLs when clearing a matching project draft thread by id", () => {
    const store = useComposerDraftStore.getState();
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    const revokeSpy = vi.fn<(url: string) => void>();
    URL.revokeObjectURL = revokeSpy;

    try {
      store.setProjectDraftThreadId(projectRef, draftId, { threadId });
      store.addAttachment(
        draftId,
        makeImage({ id: "img-project-clear-by-id", previewUrl: "blob:clear-by-id" }),
      );

      store.clearProjectDraftThreadById(projectRef, draftId);

      expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toBeNull();
      expect(useComposerDraftStore.getState().getDraftThread(draftId)).toBeNull();
      expect(revokeSpy).toHaveBeenCalledWith("blob:clear-by-id");
    } finally {
      URL.revokeObjectURL = originalRevokeObjectUrl;
    }
  });

  it("clears empty composer drafts when remapping a project to a new draft thread", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });

    store.setProjectDraftThreadId(projectRef, otherDraftId, { threadId: otherThreadId });

    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)?.threadId).toBe(
      otherThreadId,
    );
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toBeNull();
    expect(draftByKey(draftId)).toBeUndefined();
  });

  it("keeps invested composer drafts alive unmapped when remapping a project", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "keep me around");

    store.setProjectDraftThreadId(projectRef, otherDraftId, { threadId: otherThreadId });

    // The mapping moved to the fresh draft...
    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)?.threadId).toBe(
      otherThreadId,
    );
    // ...but the invested draft survives with its content for the sidebar
    // draft rows to surface.
    expect(useComposerDraftStore.getState().getDraftThread(draftId)?.threadId).toBe(threadId);
    expect(draftByKey(draftId)?.prompt).toBe("keep me around");
  });

  it("clears every session for a project, including unmapped invested drafts", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "invested");
    // The remap leaves the invested draft alive unmapped; project removal must
    // still sweep it, or its sidebar row outlives the project.
    store.setProjectDraftThreadId(projectRef, otherDraftId, { threadId: otherThreadId });

    store.clearProjectDraftThreadId(projectRef);

    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toBeNull();
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toBeNull();
    expect(useComposerDraftStore.getState().getDraftThread(otherDraftId)).toBeNull();
    expect(draftByKey(draftId)).toBeUndefined();
  });

  it("keeps composer drafts when the thread is still mapped by another project", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setProjectDraftThreadId(otherProjectRef, sharedDraftId, { threadId });
    store.setPrompt(sharedDraftId, "keep me");

    store.clearProjectDraftThreadId(projectRef);

    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toBeNull();
    expect(
      useComposerDraftStore.getState().getDraftThreadByProjectRef(otherProjectRef)?.threadId,
    ).toBe(threadId);
    expect(draftByKey(sharedDraftId)?.prompt).toBe("keep me");
  });

  it("clears draft registration independently", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "remove me");
    store.clearDraftThread(draftId);
    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toBeNull();
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toBeNull();
    expect(draftByKey(draftId)).toBeUndefined();
  });

  it("marks a promoted draft by thread id without deleting composer state", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "promote me");

    markPromotedDraftThread(threadId);

    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toBeNull();
    expect(useComposerDraftStore.getState().getDraftThread(draftId)?.promotedTo).toEqual(
      scopeThreadRef(TEST_ENVIRONMENT_ID, threadId),
    );
    expect(draftByKey(draftId)?.prompt).toBe("promote me");
  });

  it("reads local draft composer state through a scoped thread ref", () => {
    const store = useComposerDraftStore.getState();
    const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "scoped access");

    expect(store.getComposerDraft(draftId)?.prompt).toBe("scoped access");
    expect(store.getComposerDraft(threadRef)?.prompt).toBe("scoped access");
  });

  it("does not clear composer drafts for existing server threads during promotion cleanup", () => {
    const store = useComposerDraftStore.getState();
    const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
    store.setPrompt(threadRef, "keep me");

    markPromotedDraftThread(threadId);

    expect(useComposerDraftStore.getState().getDraftThread(threadRef)).toBeNull();
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("keep me");
  });

  it("marks promoted drafts from an iterable of server thread ids", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "promote me");
    store.setProjectDraftThreadId(otherProjectRef, otherDraftId, { threadId: otherThreadId });
    store.setPrompt(otherDraftId, "keep me");

    markPromotedDraftThreads([threadId]);

    expect(useComposerDraftStore.getState().getDraftThread(draftId)?.promotedTo).toEqual(
      scopeThreadRef(TEST_ENVIRONMENT_ID, threadId),
    );
    expect(draftByKey(draftId)?.prompt).toBe("promote me");
    expect(
      useComposerDraftStore.getState().getDraftThreadByProjectRef(otherProjectRef)?.threadId,
    ).toBe(otherThreadId);
    expect(draftByKey(otherDraftId)?.prompt).toBe("keep me");
  });

  it("marks every matching scoped draft when multiple environments share a thread id", () => {
    const store = useComposerDraftStore.getState();
    const localThreadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
    const remoteThreadRef = scopeThreadRef(OTHER_TEST_ENVIRONMENT_ID, threadId);

    store.setProjectDraftThreadId(projectRef, localDraftId, { threadId });
    store.setPrompt(localDraftId, "local draft");
    store.setProjectDraftThreadId(remoteProjectRef, remoteDraftId, { threadId });
    store.setPrompt(remoteDraftId, "remote draft");

    markPromotedDraftThread(threadId);

    expect(store.getDraftThreadByProjectRef(projectRef)).toBeNull();
    expect(store.getDraftThreadByProjectRef(remoteProjectRef)).toBeNull();
    expect(store.getDraftThreadByRef(localThreadRef)?.promotedTo).toEqual(localThreadRef);
    expect(store.getDraftThreadByRef(remoteThreadRef)?.promotedTo).toEqual(remoteThreadRef);
    expect(draftByKey(localDraftId)?.prompt).toBe("local draft");
    expect(draftByKey(remoteDraftId)?.prompt).toBe("remote draft");
  });

  it("only marks promoted drafts for the matching environment ref", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "promote me");

    markPromotedDraftThreadByRef(scopeThreadRef(OTHER_TEST_ENVIRONMENT_ID, threadId));

    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)?.threadId).toBe(
      threadId,
    );
    expect(draftByKey(draftId)?.prompt).toBe("promote me");
  });

  it("only marks iterable promotion cleanup entries for the matching environment refs", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "promote me");

    markPromotedDraftThreadsByRef([scopeThreadRef(OTHER_TEST_ENVIRONMENT_ID, threadId)]);

    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)?.threadId).toBe(
      threadId,
    );
    expect(draftByKey(draftId)?.prompt).toBe("promote me");
  });

  it("keeps existing server-thread composer drafts during iterable promotion cleanup", () => {
    const store = useComposerDraftStore.getState();
    const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
    store.setPrompt(threadRef, "keep me");

    markPromotedDraftThreads([threadId]);

    expect(useComposerDraftStore.getState().getDraftThread(threadRef)).toBeNull();
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("keep me");
  });

  it("finalizes a promoted draft after the canonical thread route is active", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "promote me");
    markPromotedDraftThread(threadId);

    finalizePromotedDraftThreadByRef(scopeThreadRef(TEST_ENVIRONMENT_ID, threadId));

    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toBeNull();
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toBeNull();
    expect(draftByKey(draftId)).toBeUndefined();
  });

  it("updates branch context on an existing draft thread", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: "main",
      worktreePath: null,
    });
    store.setDraftThreadContext(draftId, {
      branch: "feature/next",
      worktreePath: "/tmp/feature-next",
    });
    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)?.threadId).toBe(
      threadId,
    );
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      environmentId: TEST_ENVIRONMENT_ID,
      projectId,
      branch: "feature/next",
      worktreePath: "/tmp/feature-next",
      envMode: "worktree",
    });
  });

  it("resets envMode to local when clearing a concrete worktree path back to local", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: "main",
      worktreePath: null,
    });
    // Entering a concrete worktree switches envMode to worktree.
    store.setDraftThreadContext(draftId, {
      branch: "smoke/handoff",
      worktreePath: "/tmp/smoke-handoff",
    });
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      branch: "smoke/handoff",
      worktreePath: "/tmp/smoke-handoff",
      envMode: "worktree",
    });

    // Returning to local (worktreePath: null without an explicit envMode) lands
    // back in local mode instead of creating a new worktree on the next send.
    store.setDraftThreadContext(draftId, {
      branch: "main",
      worktreePath: null,
    });
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      branch: "main",
      worktreePath: null,
      envMode: "local",
    });

    // A draft already configured to start in a new worktree keeps worktree mode
    // when its base branch changes.
    store.setDraftThreadContext(draftId, {
      branch: "main",
      worktreePath: null,
      envMode: "worktree",
    });
    store.setDraftThreadContext(draftId, {
      branch: "feat/base",
      worktreePath: null,
    });
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      branch: "feat/base",
      worktreePath: null,
      envMode: "worktree",
    });

    // Explicit envMode: "worktree" wins even when leaving an existing worktree.
    store.setDraftThreadContext(draftId, {
      branch: "smoke/handoff",
      worktreePath: "/tmp/smoke-handoff",
    });
    store.setDraftThreadContext(draftId, {
      branch: null,
      worktreePath: null,
      envMode: "worktree",
    });
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      branch: null,
      worktreePath: null,
      envMode: "worktree",
    });

    // setProjectDraftThreadId applies the same rule when clearing a worktree path.
    store.setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: "smoke/handoff",
      worktreePath: "/tmp/smoke-handoff",
    });
    store.setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: "main",
      worktreePath: null,
    });
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      branch: "main",
      worktreePath: null,
      envMode: "local",
    });
  });

  it("remembers a worktree made outside Threadlines until the draft is pointed elsewhere", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setDraftThreadContext(draftId, {
      branch: "fix/checkout-retry",
      worktreePath: "/code/shop-checkout-retry",
      existingWorktree: true,
    });
    // Changes that leave the worktree alone keep it: another setting, and a
    // branch made or switched inside it (the branch picker names the folder
    // again).
    store.setDraftThreadContext(draftId, { runtimeMode: "full-access" });
    store.setDraftThreadContext(draftId, {
      branch: "fix/checkout-retry-2",
      worktreePath: "/code/shop-checkout-retry",
      envMode: "worktree",
    });
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      worktreePath: "/code/shop-checkout-retry",
      existingWorktree: true,
    });
    // Another worktree named without it is one of Threadlines' own.
    store.setDraftThreadContext(draftId, {
      branch: "feature/next",
      worktreePath: "/tmp/feature-next",
    });
    expect(
      useComposerDraftStore.getState().getDraftThread(draftId)?.existingWorktree,
    ).toBeUndefined();
  });

  it("preserves existing branch and worktree when setProjectDraftThreadId receives undefined", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: "main",
      worktreePath: "/tmp/main-worktree",
    });
    const runtimeUndefinedOptions = {
      branch: undefined,
      worktreePath: undefined,
    } as unknown as {
      branch?: string | null;
      worktreePath?: string | null;
    };
    store.setProjectDraftThreadId(projectRef, draftId, runtimeUndefinedOptions);

    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      environmentId: TEST_ENVIRONMENT_ID,
      projectId,
      branch: "main",
      worktreePath: "/tmp/main-worktree",
      envMode: "worktree",
    });
  });

  it("preserves worktree env mode without a worktree path", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: "feature/base",
      worktreePath: null,
      envMode: "worktree",
    });
    const runtimeUndefinedOptions = {
      branch: undefined,
      worktreePath: undefined,
      envMode: undefined,
    } as unknown as {
      branch?: string | null;
      worktreePath?: string | null;
      envMode?: "local" | "worktree";
    };
    store.setProjectDraftThreadId(projectRef, draftId, runtimeUndefinedOptions);

    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      environmentId: TEST_ENVIRONMENT_ID,
      projectId,
      branch: "feature/base",
      worktreePath: null,
      envMode: "worktree",
    });
  });

  it("clears branch and worktree context when remapping a draft to another environment", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: "feature/local-only",
      worktreePath: "/tmp/local-worktree",
      envMode: "worktree",
    });

    store.setLogicalProjectDraftThreadId(scopedProjectKey(projectRef), remoteProjectRef, draftId, {
      threadId,
    });

    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      environmentId: OTHER_TEST_ENVIRONMENT_ID,
      projectId,
      branch: null,
      worktreePath: null,
      envMode: "local",
    });

    // A place named with the move is kept: the new computer's own "Start in".
    store.setLogicalProjectDraftThreadId(scopedProjectKey(projectRef), projectRef, draftId, {
      threadId,
      branch: null,
      worktreePath: null,
      envMode: "worktree",
    });

    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      environmentId: TEST_ENVIRONMENT_ID,
      worktreePath: null,
      envMode: "worktree",
    });
  });

  it("clears branch and worktree context when changing a draft thread project ref", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: "feature/local-only",
      worktreePath: "/tmp/local-worktree",
      envMode: "worktree",
    });

    store.setDraftThreadContext(draftId, {
      projectRef: remoteProjectRef,
    });

    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      environmentId: OTHER_TEST_ENVIRONMENT_ID,
      projectId,
      branch: null,
      worktreePath: null,
      envMode: "local",
    });
  });
});

describe("composerDraftStore modelSelection", () => {
  const threadId = ThreadId.make("thread-model-options");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("stores a model selection in the draft", () => {
    const store = useComposerDraftStore.getState();
    store.setModelSelection(
      threadRef,
      modelSelection(CODEX_DRIVER, "gpt-5.3-codex", {
        reasoningEffort: "xhigh",
        fastMode: true,
      }),
    );

    expect(
      draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider[CODEX_INSTANCE],
    ).toEqual(
      modelSelection(CODEX_DRIVER, "gpt-5.3-codex", {
        reasoningEffort: "xhigh",
        fastMode: true,
      }),
    );
  });

  it("replaces only the targeted provider options on the current model selection", () => {
    const store = useComposerDraftStore.getState();

    store.setModelSelection(
      threadRef,
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", {
        effort: "max",
        fastMode: true,
      }),
    );
    store.setStickyModelSelection(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", {
        effort: "max",
        fastMode: true,
      }),
    );

    store.setProviderModelOptions(
      threadRef,
      CLAUDE_AGENT_DRIVER,
      toSelections({ thinking: false }),
      {
        persistSticky: true,
      },
    );

    expect(
      draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider[CLAUDE_AGENT_INSTANCE],
    ).toEqual(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", {
        thinking: false,
      }),
    );
    expect(
      useComposerDraftStore.getState().stickyModelSelectionByProvider[CLAUDE_AGENT_INSTANCE],
    ).toEqual(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", {
        thinking: false,
      }),
    );
  });

  it("keeps explicit default-state overrides on the selection", () => {
    const store = useComposerDraftStore.getState();

    store.setModelSelection(
      threadRef,
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", {
        effort: "max",
      }),
    );

    store.setProviderModelOptions(threadRef, CLAUDE_AGENT_DRIVER, toSelections({ thinking: true }));

    expect(
      draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider[CLAUDE_AGENT_INSTANCE],
    ).toEqual(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", {
        thinking: true,
      }),
    );
    expect(useComposerDraftStore.getState().stickyModelSelectionByProvider).toEqual({});
  });

  it("keeps explicit off/default codex overrides on the selection", () => {
    const store = useComposerDraftStore.getState();

    store.setModelSelection(threadRef, modelSelection(CODEX_DRIVER, "gpt-5.4", { fastMode: true }));

    store.setProviderModelOptions(
      threadRef,
      CODEX_DRIVER,
      toSelections({ reasoningEffort: "high", fastMode: false }),
    );

    expect(
      draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider[CODEX_INSTANCE],
    ).toEqual(
      modelSelection(CODEX_DRIVER, "gpt-5.4", {
        reasoningEffort: "high",
        fastMode: false,
      }),
    );
  });

  it("preserves the selected Cursor model when only traits change", () => {
    const store = useComposerDraftStore.getState();

    store.setProviderModelOptions(threadRef, CURSOR_DRIVER, toSelections({ reasoning: "high" }), {
      model: "gpt-5.4",
      persistSticky: true,
    });

    expect(
      draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider[CURSOR_INSTANCE],
    ).toEqual(
      modelSelection(CURSOR_DRIVER, "gpt-5.4", {
        reasoning: "high",
      }),
    );
    expect(
      useComposerDraftStore.getState().stickyModelSelectionByProvider[CURSOR_INSTANCE],
    ).toEqual(
      modelSelection(CURSOR_DRIVER, "gpt-5.4", {
        reasoning: "high",
      }),
    );
  });

  it("updates only the draft when sticky persistence is omitted", () => {
    const store = useComposerDraftStore.getState();

    store.setStickyModelSelection(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", { effort: "max" }),
    );
    store.setModelSelection(
      threadRef,
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", { effort: "max" }),
    );

    store.setProviderModelOptions(
      threadRef,
      CLAUDE_AGENT_DRIVER,
      toSelections({ thinking: false }),
    );

    expect(
      draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider[CLAUDE_AGENT_INSTANCE],
    ).toEqual(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", {
        thinking: false,
      }),
    );
    expect(
      useComposerDraftStore.getState().stickyModelSelectionByProvider[CLAUDE_AGENT_INSTANCE],
    ).toEqual(modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", { effort: "max" }));
  });

  it("does not clear other provider options when setting options for a single provider", () => {
    const store = useComposerDraftStore.getState();

    // Set options for both providers
    store.setModelOptions(
      threadRef,
      providerModelOptions({
        codex: { fastMode: true },
        claudeAgent: { effort: "max" },
      }),
    );

    // Now set options for only codex — claudeAgent should be untouched
    store.setModelOptions(threadRef, providerModelOptions({ codex: { reasoningEffort: "xhigh" } }));

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.modelSelectionByProvider[CODEX_INSTANCE]?.options).toEqual(
      createModelSelection(CODEX_INSTANCE, "gpt-5.4", toSelections({ reasoningEffort: "xhigh" }))
        .options,
    );
    expect(draft?.modelSelectionByProvider[CLAUDE_AGENT_INSTANCE]?.options).toEqual(
      createModelSelection(
        CLAUDE_AGENT_INSTANCE,
        "claude-opus-4-6",
        toSelections({ effort: "max" }),
      ).options,
    );
  });

  it("preserves other provider options when switching the active model selection", () => {
    const store = useComposerDraftStore.getState();

    store.setModelOptions(
      threadRef,
      providerModelOptions({
        codex: { fastMode: true },
        claudeAgent: { effort: "max" },
      }),
    );

    store.setModelSelection(threadRef, modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6"));

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.modelSelectionByProvider[CLAUDE_AGENT_INSTANCE]).toEqual(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", { effort: "max" }),
    );
    expect(draft?.modelSelectionByProvider[CODEX_INSTANCE]?.options).toEqual(
      createModelSelection(CODEX_INSTANCE, "gpt-5.4", toSelections({ fastMode: true })).options,
    );
    expect(draft?.activeProvider).toBe("claudeAgent");
  });

  it("creates the first sticky snapshot from provider option changes", () => {
    const store = useComposerDraftStore.getState();

    store.setModelSelection(threadRef, modelSelection(CODEX_DRIVER, "gpt-5.4"));

    store.setProviderModelOptions(threadRef, CODEX_DRIVER, toSelections({ fastMode: true }), {
      persistSticky: true,
    });

    expect(useComposerDraftStore.getState().stickyModelSelectionByProvider[CODEX_INSTANCE]).toEqual(
      modelSelection(CODEX_DRIVER, "gpt-5.4", {
        fastMode: true,
      }),
    );
  });

  it("stores provider option changes on a selected custom instance", () => {
    const store = useComposerDraftStore.getState();

    store.setProviderModelOptions(
      threadRef,
      CODEX_DRIVER,
      toSelections({ reasoningEffort: "low" }),
      {
        instanceId: CODEX_SECONDARY_INSTANCE,
        model: "gpt-5-codex",
        persistSticky: true,
      },
    );

    expect(
      draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider[CODEX_SECONDARY_INSTANCE],
    ).toEqual(
      expect.objectContaining({
        instanceId: CODEX_SECONDARY_INSTANCE,
        options: [{ id: "reasoningEffort", value: "low" }],
      }),
    );
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.activeProvider).toBe(CODEX_SECONDARY_INSTANCE);
    expect(useComposerDraftStore.getState().stickyActiveProvider).toBe(CODEX_SECONDARY_INSTANCE);
    expect(useComposerDraftStore.getState().stickyModelSelectionByProvider[CODEX_INSTANCE]).toBe(
      undefined,
    );
    expect(
      useComposerDraftStore.getState().stickyModelSelectionByProvider[CODEX_SECONDARY_INSTANCE],
    ).toEqual(
      expect.objectContaining({
        instanceId: CODEX_SECONDARY_INSTANCE,
        options: [{ id: "reasoningEffort", value: "low" }],
      }),
    );
  });

  it("updates only the draft when sticky persistence is disabled", () => {
    const store = useComposerDraftStore.getState();

    store.setStickyModelSelection(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", { effort: "max" }),
    );
    store.setModelSelection(
      threadRef,
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", { effort: "max" }),
    );

    store.setProviderModelOptions(
      threadRef,
      CLAUDE_AGENT_DRIVER,
      toSelections({ thinking: false }),
      {
        persistSticky: false,
      },
    );

    expect(
      draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider[CLAUDE_AGENT_INSTANCE],
    ).toEqual(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", {
        thinking: false,
      }),
    );
    expect(
      useComposerDraftStore.getState().stickyModelSelectionByProvider[CLAUDE_AGENT_INSTANCE],
    ).toEqual(modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", { effort: "max" }));
  });
});

describe("composerDraftStore setModelSelection", () => {
  const threadId = ThreadId.make("thread-model");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("keeps explicit model overrides instead of coercing to null", () => {
    const store = useComposerDraftStore.getState();

    store.setModelSelection(threadRef, modelSelection(CODEX_DRIVER, "gpt-5.3-codex"));

    expect(
      draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider[CODEX_INSTANCE],
    ).toEqual(modelSelection(CODEX_DRIVER, "gpt-5.3-codex"));
  });
});

describe("composerDraftStore sticky composer settings", () => {
  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("stores a sticky model selection", () => {
    const store = useComposerDraftStore.getState();

    store.setStickyModelSelection(
      modelSelection(CODEX_DRIVER, "gpt-5.3-codex", {
        reasoningEffort: "medium",
        fastMode: true,
      }),
    );

    expect(useComposerDraftStore.getState().stickyModelSelectionByProvider[CODEX_INSTANCE]).toEqual(
      modelSelection(CODEX_DRIVER, "gpt-5.3-codex", {
        reasoningEffort: "medium",
        fastMode: true,
      }),
    );
    expect(useComposerDraftStore.getState().stickyActiveProvider).toBe("codex");
  });

  it("normalizes empty sticky model options by dropping selection options", () => {
    const store = useComposerDraftStore.getState();

    store.setStickyModelSelection(modelSelection(CODEX_DRIVER, "gpt-5.4"));

    expect(useComposerDraftStore.getState().stickyModelSelectionByProvider[CODEX_INSTANCE]).toEqual(
      modelSelection(CODEX_DRIVER, "gpt-5.4"),
    );
    expect(useComposerDraftStore.getState().stickyActiveProvider).toBe("codex");
  });

  it("applies sticky activeProvider to new drafts", () => {
    const store = useComposerDraftStore.getState();
    const threadId = ThreadId.make("thread-sticky-active-provider");
    const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

    store.setStickyModelSelection(modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6"));
    store.applyStickyState(threadRef);

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toMatchObject({
      modelSelectionByProvider: {
        claudeAgent: modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6"),
      },
      activeProvider: "claudeAgent",
    });
  });
});

describe("composerDraftStore new thread defaults", () => {
  const projectRef = scopeProjectRef(TEST_ENVIRONMENT_ID, ProjectId.make("project-defaults"));
  const draftId = DraftId.make("draft-defaults");
  const threadId = ThreadId.make("thread-defaults");
  const opus = modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-5-5");
  const room = {
    agents: [
      {
        id: ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d"),
        handle: "GPT-6 Astra",
        role: "Reviewer",
        modelSelection: { instanceId: CODEX_INSTANCE, model: "gpt-6-astra" },
      },
    ],
  };
  const composerDraft = () => useComposerDraftStore.getState().getComposerDraft(draftId);
  const draftRoom = () => useComposerDraftStore.getState().getDraftThread(draftId)?.room;

  beforeEach(() => {
    resetComposerDraftStore();
    useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, draftId, { threadId });
  });

  it("starts with the computer's model, written whole, and its room", () => {
    const store = useComposerDraftStore.getState();
    store.setStickyModelSelection(
      modelSelection(CODEX_DRIVER, "gpt-5.4", { reasoningEffort: "xhigh" }),
    );
    store.setStickyModelSelection(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-sonnet-5-5", { effort: "max" }),
    );

    store.applyNewThreadDefaults(draftId, { modelSelection: opus, room });

    // The default has no reasoning of its own: the last-used "max" must not leak in.
    expect(composerDraft()?.modelSelectionByProvider[CLAUDE_AGENT_INSTANCE]).toEqual(opus);
    expect(composerDraft()?.activeProvider).toBe(CLAUDE_AGENT_INSTANCE);
    // Other providers keep the device's last-used picks.
    expect(composerDraft()?.modelSelectionByProvider[CODEX_INSTANCE]).toEqual(
      modelSelection(CODEX_DRIVER, "gpt-5.4", { reasoningEffort: "xhigh" }),
    );
    expect(draftRoom()).toEqual(room);
  });

  it("keeps the last-used reasoning in the next new thread after only a model is picked", () => {
    const store = useComposerDraftStore.getState();
    store.setStickyModelSelection(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-5-5", { effort: "xhigh", ultracode: true }),
    );
    store.setStickyModelSelection(modelSelection(CLAUDE_AGENT_DRIVER, "claude-fable-5-2"));

    store.applyNewThreadDefaults(draftId, { modelSelection: null, room: null });

    expect(composerDraft()?.modelSelectionByProvider[CLAUDE_AGENT_INSTANCE]).toEqual(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-fable-5-2", { effort: "xhigh", ultracode: true }),
    );
  });

  it("does not keep an old default once the setting is cleared", () => {
    const store = useComposerDraftStore.getState();
    store.applyNewThreadDefaults(draftId, { modelSelection: opus, room });

    // No last-used pick on this device, defaults cleared: nothing of the old default stays.
    store.applyNewThreadDefaults(draftId, { modelSelection: null, room: null });

    expect(composerDraft()?.activeProvider ?? null).toBeNull();
    expect(composerDraft()?.modelSelectionByProvider ?? {}).toEqual({});
    expect(draftRoom()).toBeUndefined();
  });

  it("drops an old default's reasoning even when another provider has a last-used pick", () => {
    const store = useComposerDraftStore.getState();
    store.setStickyModelSelection(modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-5-5"));
    store.applyNewThreadDefaults(draftId, {
      modelSelection: modelSelection(CODEX_DRIVER, "gpt-6-astra", { reasoningEffort: "xhigh" }),
      room: null,
    });

    store.applyNewThreadDefaults(draftId, { modelSelection: null, room: null });

    expect(composerDraft()?.modelSelectionByProvider[CODEX_INSTANCE]).toBeUndefined();
    expect(composerDraft()?.activeProvider).toBe(CLAUDE_AGENT_INSTANCE);
  });

  it("remembers a model the user picked, across a reload, until a new thread starts over", () => {
    const store = useComposerDraftStore.getState();
    store.applyNewThreadDefaults(draftId, { modelSelection: opus, room: null });
    expect(composerDraft()?.modelPicked).toBeUndefined();

    store.setModelSelection(draftId, modelSelection(CODEX_DRIVER, "gpt-6-astra"));
    expect(composerDraft()?.modelPicked).toBe(true);

    const persistApi = useComposerDraftStore.persist as unknown as {
      getOptions: () => {
        partialize: (state: ReturnType<typeof useComposerDraftStore.getState>) => unknown;
        merge: (
          persistedState: unknown,
          currentState: ReturnType<typeof useComposerDraftStore.getState>,
        ) => ReturnType<typeof useComposerDraftStore.getState>;
      };
    };
    const persisted = JSON.parse(
      JSON.stringify(persistApi.getOptions().partialize(useComposerDraftStore.getState())),
    );
    resetComposerDraftStore();
    useComposerDraftStore.setState(
      persistApi.getOptions().merge(persisted, useComposerDraftStore.getState()),
    );
    expect(composerDraft()?.modelPicked).toBe(true);

    useComposerDraftStore
      .getState()
      .applyNewThreadDefaults(draftId, { modelSelection: opus, room: null });
    expect(composerDraft()?.modelPicked).toBeUndefined();
  });

  it("leaves the room alone without the computer's settings, and the model when told to", () => {
    const store = useComposerDraftStore.getState();
    store.setDraftRoom(draftId, room);
    store.setModelSelection(draftId, modelSelection(CODEX_DRIVER, "gpt-6.1-sol"));

    store.applyNewThreadDefaults(draftId, null);
    expect(draftRoom()).toEqual(room);

    store.applyNewThreadDefaults(
      draftId,
      { modelSelection: opus, room: null },
      { keepModel: true },
    );
    expect(composerDraft()?.activeProvider).toBe(CODEX_INSTANCE);
    expect(draftRoom()).toBeUndefined();
  });

  it("applies default access and mode, clearing stale composer overrides unless kept", () => {
    const store = useComposerDraftStore.getState();
    store.setRuntimeMode(draftId, "approval-required");
    store.setInteractionMode(draftId, "plan");
    store.setDraftThreadContext(draftId, {
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });

    // Keeping explicit picks leaves both alone.
    store.applyNewThreadDefaults(
      draftId,
      {
        modelSelection: null,
        room: null,
        runtimeMode: "full-access",
        interactionMode: "default",
      },
      { keepRuntimeMode: true, keepInteractionMode: true },
    );
    expect(useComposerDraftStore.getState().getDraftSession(draftId)).toMatchObject({
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
    expect(composerDraft()?.runtimeMode).toBe("approval-required");
    expect(composerDraft()?.interactionMode).toBe("plan");

    // Starting over applies the computer's defaults and clears old composer picks.
    store.applyNewThreadDefaults(draftId, {
      modelSelection: null,
      room: null,
      runtimeMode: "full-access",
      interactionMode: "default",
    });
    expect(useComposerDraftStore.getState().getDraftSession(draftId)).toMatchObject({
      runtimeMode: "full-access",
      interactionMode: "default",
    });
    expect(composerDraft()?.runtimeMode ?? null).toBeNull();
    expect(composerDraft()?.interactionMode ?? null).toBeNull();
  });
});

describe("composerDraftStore provider-scoped option updates", () => {
  const threadId = ThreadId.make("thread-provider");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("retains off-provider option memory without changing the active selection", () => {
    const store = useComposerDraftStore.getState();
    store.setModelSelection(
      threadRef,
      modelSelection(CODEX_DRIVER, "gpt-5.3-codex", {
        reasoningEffort: "medium",
      }),
    );
    store.setProviderModelOptions(threadRef, CLAUDE_AGENT_DRIVER, toSelections({ effort: "max" }));
    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.modelSelectionByProvider[CODEX_INSTANCE]).toEqual(
      modelSelection(CODEX_DRIVER, "gpt-5.3-codex", { reasoningEffort: "medium" }),
    );
    expect(draft?.modelSelectionByProvider[CLAUDE_AGENT_INSTANCE]?.options).toEqual(
      createModelSelection(
        CLAUDE_AGENT_INSTANCE,
        "claude-opus-4-6",
        toSelections({ effort: "max" }),
      ).options,
    );
    expect(draft?.activeProvider).toBe("codex");
  });
});

describe("composerDraftStore runtime and interaction settings", () => {
  const threadId = ThreadId.make("thread-settings");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("stores runtime mode overrides in the composer draft", () => {
    const store = useComposerDraftStore.getState();

    store.setRuntimeMode(threadRef, "approval-required");

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.runtimeMode).toBe("approval-required");
  });

  it("stores interaction mode overrides in the composer draft", () => {
    const store = useComposerDraftStore.getState();

    store.setInteractionMode(threadRef, "plan");

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.interactionMode).toBe("plan");
  });

  it("removes empty settings-only drafts when overrides are cleared", () => {
    const store = useComposerDraftStore.getState();

    store.setRuntimeMode(threadRef, "approval-required");
    store.setInteractionMode(threadRef, "plan");
    store.setRuntimeMode(threadRef, null);
    store.setInteractionMode(threadRef, null);

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// createDebouncedJSONStorage
// ---------------------------------------------------------------------------

function createMockStorage() {
  const store = new Map<string, string>();
  return {
    getItem: vi.fn((name: string) => store.get(name) ?? null),
    setItem: vi.fn((name: string, value: string) => {
      store.set(name, value);
    }),
    removeItem: vi.fn((name: string) => {
      store.delete(name);
    }),
  };
}

interface TestPersistedState {
  prompt: string;
}

function persistedValue(prompt: string) {
  return { state: { prompt }, version: 1 };
}

describe("createDebouncedJSONStorage", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads and parses immediately", () => {
    const base = createMockStorage();
    base.getItem.mockReturnValueOnce(JSON.stringify(persistedValue("stored")));
    const storage = createDebouncedJSONStorage<TestPersistedState>(base);

    expect(storage.getItem("key")).toEqual(persistedValue("stored"));
    expect(base.getItem).toHaveBeenCalledWith("key");
  });

  it("does not write to base storage until the debounce fires", () => {
    const base = createMockStorage();
    const storage = createDebouncedJSONStorage<TestPersistedState>(base);

    storage.setItem("key", persistedValue("v1"));
    expect(base.setItem).not.toHaveBeenCalled();

    vi.advanceTimersByTime(299);
    expect(base.setItem).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(base.setItem).toHaveBeenCalledWith("key", JSON.stringify(persistedValue("v1")));
  });

  it("only serializes and writes the last value when setItem is called rapidly", () => {
    const base = createMockStorage();
    const storage = createDebouncedJSONStorage<TestPersistedState>(base);
    // Serializing the whole persisted state is the per-keystroke cost this
    // storage exists to avoid, so superseded values must never be serialized.
    const serialized: string[] = [];
    const trackedValue = (prompt: string) => ({
      state: {
        get prompt() {
          serialized.push(prompt);
          return prompt;
        },
      },
      version: 1,
    });

    storage.setItem("key", trackedValue("v1"));
    storage.setItem("key", trackedValue("v2"));
    storage.setItem("key", trackedValue("v3"));
    expect(serialized).toEqual([]);

    vi.advanceTimersByTime(300);
    expect(serialized).toEqual(["v3"]);
    expect(base.setItem).toHaveBeenCalledTimes(1);
    expect(base.setItem).toHaveBeenCalledWith("key", JSON.stringify(persistedValue("v3")));
  });

  it("removeItem cancels a pending setItem write", () => {
    const base = createMockStorage();
    const storage = createDebouncedJSONStorage<TestPersistedState>(base);

    storage.setItem("key", persistedValue("v1"));
    storage.removeItem("key");

    vi.advanceTimersByTime(300);
    expect(base.setItem).not.toHaveBeenCalled();
    expect(base.removeItem).toHaveBeenCalledWith("key");
  });

  it("flush writes the pending value immediately", () => {
    const base = createMockStorage();
    const storage = createDebouncedJSONStorage<TestPersistedState>(base);

    storage.setItem("key", persistedValue("v1"));
    expect(base.setItem).not.toHaveBeenCalled();

    storage.flush();
    expect(base.setItem).toHaveBeenCalledWith("key", JSON.stringify(persistedValue("v1")));

    // Timer should be cancelled; no duplicate write.
    vi.advanceTimersByTime(300);
    expect(base.setItem).toHaveBeenCalledTimes(1);
  });

  it("flush is a no-op when nothing is pending", () => {
    const base = createMockStorage();
    const storage = createDebouncedJSONStorage<TestPersistedState>(base);

    storage.flush();
    expect(base.setItem).not.toHaveBeenCalled();
  });

  it("flush after removeItem is a no-op", () => {
    const base = createMockStorage();
    const storage = createDebouncedJSONStorage<TestPersistedState>(base);

    storage.setItem("key", persistedValue("v1"));
    storage.removeItem("key");
    storage.flush();

    expect(base.setItem).not.toHaveBeenCalled();
  });

  it("setItem works normally after removeItem cancels a pending write", () => {
    const base = createMockStorage();
    const storage = createDebouncedJSONStorage<TestPersistedState>(base);

    storage.setItem("key", persistedValue("v1"));
    storage.removeItem("key");
    storage.setItem("key", persistedValue("v2"));

    vi.advanceTimersByTime(300);
    expect(base.setItem).toHaveBeenCalledTimes(1);
    expect(base.setItem).toHaveBeenCalledWith("key", JSON.stringify(persistedValue("v2")));
  });
});
