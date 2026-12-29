import {
  AgentPageId,
  CommandId,
  DEFAULT_MODEL,
  DEFAULT_MODEL_BY_PROVIDER,
  defaultInstanceIdForDriver,
  type EnvironmentId,
  MessageId,
  ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ProviderInteractionMode,
  ProviderDriverKind,
  ProviderOptionSelection,
  RoomAgentRole,
  RuntimeMode,
  type ServerProvider,
  type ScopedProjectRef,
  type ScopedThreadRef,
  ThreadCreateParticipant,
  ThreadId,
} from "@threadlines/contracts";
import {
  parseScopedProjectKey,
  parseScopedThreadKey,
  scopedProjectKey,
  scopeProjectRef,
  scopedThreadKey,
  scopeThreadRef,
} from "@threadlines/client-runtime";
import * as Schema from "effect/Schema";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { DeepMutable } from "effect/Types";
import { createModelSelection, normalizeModelSlug } from "@threadlines/shared/model";
import { pastesStillIn } from "@threadlines/shared/pastedText";
import { useMemo } from "react";
import { getLocalStorageItem } from "./hooks/useLocalStorage";
import { resolveAppModelSelection, resolveAppModelSelectionForInstance } from "./modelSelection";
import {
  DEFAULT_INTERACTION_MODE,
  DEFAULT_COMPOSER_RUNTIME_MODE,
  type ChatFileAttachment,
  type ChatImageAttachment,
} from "./types";
import { resolveFileAttachmentType } from "@threadlines/shared/fileAttachments";
import {
  type TerminalContextDraft,
  normalizeTerminalContextText,
  stripInlineTerminalContextPlaceholders,
} from "./lib/terminalContext";
import {
  type TranscriptHighlightContextDraft,
  normalizeTranscriptHighlightContextDraft,
} from "./lib/transcriptHighlightContext";
import {
  type FileSelectionContextDraft,
  fileSelectionContextDedupKey,
  normalizeFileSelectionContextDraft,
} from "./lib/fileSelectionContext";
import type { DrawingContextDraft } from "./lib/drawingContext";
import { seedDraftWorktreePath } from "./lib/checkoutRecovery";
import { getGitStatusSnapshot } from "./lib/gitStatusState";
import {
  normalizePickedElementContextDraft,
  type PickedElementContextDraft,
} from "./lib/pickedElementContext";
import { create } from "zustand";
import { persist, type StorageValue } from "zustand/middleware";
import { useShallow } from "zustand/react/shallow";
import {
  createDebouncedJSONStorage,
  createMemoryStorage,
  withLegacyFallbackStorage,
} from "./lib/storage";
import { getDefaultServerModel } from "./providerModels";
import { UnifiedSettings } from "@threadlines/contracts/settings";
const isRuntimeMode = Schema.is(RuntimeMode);
const isProviderDriverKind = Schema.is(ProviderDriverKind);

export const COMPOSER_DRAFT_STORAGE_KEY = "threadlines:composer-drafts:v1";
export const LEGACY_COMPOSER_DRAFT_STORAGE_KEYS = ["t3code:composer-drafts:v1"] as const;

const draftAttachmentBlobKey = (attachmentId: string): string => `draft:${attachmentId}`;
const drawingAttachmentBlobKey = (drawingId: string): string => `drawing:${drawingId}`;

function deleteAttachmentBlobs(keys: ReadonlyArray<string>): void {
  if (keys.length === 0) return;
  void import("./lib/attachmentBlobStore").then((m) => m.deleteAttachmentBlobs(keys));
}
const COMPOSER_DRAFT_STORAGE_VERSION = 6;
const DraftThreadEnvModeSchema = Schema.Literals(["local", "worktree"]);
export type DraftThreadEnvMode = typeof DraftThreadEnvModeSchema.Type;

export const DraftId = Schema.String.pipe(Schema.brand("DraftId"));
export type DraftId = typeof DraftId.Type;

const COMPOSER_PERSIST_DEBOUNCE_MS = 300;

/**
 * What this tab changed since its last successful draft write, found by the
 * store's own object identity (an untouched draft keeps its object). Another
 * tab's write changes storage under this tab; then each write keeps every
 * draft this tab did not change as storage has it, so one tab never writes
 * its stale copy of a draft another tab edited, sent or cleared. When two tabs
 * change the same draft, the last write wins for the parts both changed
 * (`mergeDraftWithStored`).
 */
const changedSinceWrite = {
  drafts: new Set<string>(),
  draftThreads: new Set<string>(),
  projectDraftKeys: new Set<string>(),
  sticky: false,
  /**
   * Drafts this tab removed while they held nothing in its own copy: cleanup
   * (a new thread replacing an empty draft), not a send or a clear. Another
   * tab may have typed into one meanwhile, so the merge keeps a stored copy
   * that has content rather than deleting it.
   */
  emptiedRemovals: new Set<string>(),
};

type PersistedDrafts = PersistedComposerDraftStoreState["draftsByThreadKey"];

/** The drafts as this tab last loaded, took in or wrote them: its changes are what differs since. */
let syncedDrafts: PersistedDrafts = {};
let draftsBeingWritten: PersistedDrafts = {};

const hasId = (items: ReadonlyArray<{ readonly id: string }>, id: string) =>
  items.some((item) => item.id === id);

function resetChangedSinceWrite() {
  changedSinceWrite.drafts.clear();
  changedSinceWrite.draftThreads.clear();
  changedSinceWrite.projectDraftKeys.clear();
  changedSinceWrite.sticky = false;
  changedSinceWrite.emptiedRemovals.clear();
}

/** A saved draft the user put something into: text, files or context chips. */
function persistedDraftHasUserContent(
  draft: PersistedComposerThreadDraftState | undefined,
): boolean {
  return (
    draft !== undefined &&
    (draft.prompt.trim().length > 0 ||
      draft.attachments.length > 0 ||
      (draft.terminalContexts?.length ?? 0) > 0 ||
      (draft.transcriptHighlightContexts?.length ?? 0) > 0 ||
      (draft.fileSelectionContexts?.length ?? 0) > 0 ||
      (draft.pickedElementContexts?.length ?? 0) > 0 ||
      (draft.drawingContexts?.length ?? 0) > 0)
  );
}

function noteChangedKeys(
  changed: Set<string>,
  next: Readonly<Record<string, unknown>>,
  previous: Readonly<Record<string, unknown>>,
) {
  if (next === previous) return;
  for (const key of Object.keys(next)) {
    if (next[key] !== previous[key]) changed.add(key);
  }
  for (const key of Object.keys(previous)) {
    if (!(key in next)) changed.add(key);
  }
}

/**
 * `stored`'s entries, with this tab's changed keys taken from `next` (or
 * removed). `keepStored` names removals to skip: the stored entry stays.
 */
function mergeChangedEntries<V>(
  stored: Readonly<Record<string, V>> | undefined,
  next: Readonly<Record<string, V>>,
  changed: ReadonlySet<string>,
  keepStored: (key: string) => boolean = () => false,
): Record<string, V> {
  const merged: Record<string, V> = { ...stored };
  for (const key of changed) {
    const value = next[key];
    if (value !== undefined) merged[key] = value;
    else if (!keepStored(key)) delete merged[key];
  }
  return merged;
}

/**
 * A list of files, drawings or chips that both tabs changed: what either tab
 * added since `before` is in it, and what either removed is not. An item this
 * tab didn't edit is as storage has it.
 */
function mergeChangedLists<T extends { readonly id: string }>(
  own: ReadonlyArray<T>,
  stored: ReadonlyArray<T>,
  before: ReadonlyArray<T>,
): T[] {
  return [
    ...own.flatMap((item) => {
      const [theirs, was] = [stored, before].map((items) => items.find(({ id }) => id === item.id));
      if (theirs === undefined) return was === undefined ? [item] : [];
      return JSON.stringify(item) === JSON.stringify(was) ? [theirs] : [item];
    }),
    ...stored.filter(({ id }) => !hasId(own, id) && !hasId(before, id)),
  ];
}

/**
 * One draft that another tab may have changed too. Only the parts this tab
 * changed since `before` replace what storage has, so a picture dropped on a
 * thread's row in one window never undoes the words being typed in another.
 */
function mergeDraftWithStored(
  own: PersistedComposerThreadDraftState,
  stored: PersistedComposerThreadDraftState,
  before: PersistedComposerThreadDraftState,
): PersistedComposerThreadDraftState {
  const fields = (draft: PersistedComposerThreadDraftState) => draft as Record<string, unknown>;
  const lists = (value: unknown) => (value ?? []) as ReadonlyArray<{ readonly id: string }>;
  const merged: Record<string, unknown> = { ...stored };
  for (const field of Object.keys({ ...before, ...own })) {
    const [mine, theirs, was] = [own, stored, before].map((draft) => fields(draft)[field]);
    if (JSON.stringify(mine) === JSON.stringify(was)) continue;
    merged[field] = Array.isArray(mine ?? was)
      ? mergeChangedLists(lists(mine), lists(theirs), lists(was))
      : mine;
  }
  // Marks of what the user did not write: one too many finds nothing in the
  // prompt, one too few would pass someone else's words off as theirs.
  const pastedTexts = new Set([...(stored.pastedTexts ?? []), ...(own.pastedTexts ?? [])]);
  if (merged.prompt && pastedTexts.size > 0) merged.pastedTexts = [...pastedTexts];
  else delete merged.pastedTexts;
  return merged as unknown as PersistedComposerThreadDraftState;
}

const EMPTY_PERSISTED_DRAFT: PersistedComposerThreadDraftState = { prompt: "", attachments: [] };

function mergeComposerDraftsWithStored(
  next: StorageValue<PersistedComposerDraftStoreState>,
  stored: StorageValue<PersistedComposerDraftStoreState> | null,
): StorageValue<PersistedComposerDraftStoreState> {
  draftsBeingWritten = next.state.draftsByThreadKey;
  // Another version's shape can't be merged into; this tab's whole state wins, as before.
  if (stored === null || stored.version !== next.version || typeof stored.state !== "object") {
    return next;
  }
  // The last-used model is one value: this tab's if it changed it, else storage's.
  const sticky = changedSinceWrite.sticky ? next.state : stored.state;
  // A draft this tab cleaned up as empty, which another tab has since filled:
  // keep it and its session, so the other tab's text stays a draft.
  const keepFilledElsewhere = (key: string) =>
    changedSinceWrite.emptiedRemovals.has(key) &&
    persistedDraftHasUserContent(stored.state.draftsByThreadKey?.[key]);
  const ownDrafts = { ...next.state.draftsByThreadKey };
  for (const key of changedSinceWrite.drafts) {
    const own = ownDrafts[key];
    const theirs = stored.state.draftsByThreadKey?.[key] ?? EMPTY_PERSISTED_DRAFT;
    const before = syncedDrafts[key] ?? EMPTY_PERSISTED_DRAFT;
    if (own !== undefined) {
      ownDrafts[key] = mergeDraftWithStored(own, theirs, before);
      continue;
    }
    // The new thread itself went, and its draft with it.
    const discarded =
      changedSinceWrite.draftThreads.has(key) && !next.state.draftThreadsByThreadKey[key];
    if (discarded || keepFilledElsewhere(key)) continue;
    // Sent or cleared here, or holding only a file that is still being saved.
    // What another tab put in since wasn't part of that.
    const left = mergeDraftWithStored(EMPTY_PERSISTED_DRAFT, theirs, before);
    if (Object.values(left).some((value) => (Array.isArray(value) ? value.length > 0 : value))) {
      ownDrafts[key] = left;
    }
  }
  return {
    ...next,
    state: {
      draftsByThreadKey: mergeChangedEntries(
        stored.state.draftsByThreadKey,
        ownDrafts,
        changedSinceWrite.drafts,
        keepFilledElsewhere,
      ),
      draftThreadsByThreadKey: mergeChangedEntries(
        stored.state.draftThreadsByThreadKey,
        next.state.draftThreadsByThreadKey,
        changedSinceWrite.draftThreads,
        keepFilledElsewhere,
      ),
      logicalProjectDraftThreadKeyByLogicalProjectKey: mergeChangedEntries(
        stored.state.logicalProjectDraftThreadKeyByLogicalProjectKey,
        next.state.logicalProjectDraftThreadKeyByLogicalProjectKey,
        changedSinceWrite.projectDraftKeys,
      ),
      ...(sticky.stickyModelSelectionByProvider !== undefined
        ? { stickyModelSelectionByProvider: sticky.stickyModelSelectionByProvider }
        : {}),
      ...(sticky.stickyActiveProvider !== undefined
        ? { stickyActiveProvider: sticky.stickyActiveProvider }
        : {}),
    },
  };
}

const composerRawStorage =
  typeof localStorage !== "undefined" ? localStorage : createMemoryStorage();

/**
 * Removes legacy `t3code:composer-drafts:v1` keys once the current key holds a
 * durable write, so old inline base64 payloads stop consuming localStorage quota.
 */
function retireLegacyComposerDraftKeys(): void {
  try {
    if (composerRawStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) === null) {
      return;
    }
    for (const legacyKey of LEGACY_COMPOSER_DRAFT_STORAGE_KEYS) {
      composerRawStorage.removeItem(legacyKey);
    }
  } catch {
    // Best-effort cleanup.
  }
}

/**
 * Depth counter for internal hydration/migration store updates that only
 * populate transient in-memory fields (or sync already-written storage state).
 * While positive, updates neither dirty `changedSinceWrite` nor schedule a
 * debounced localStorage write, so background hydration can never overwrite a
 * newer prompt saved by another tab.
 */
let internalHydrationDepth = 0;

function runInternalHydrationUpdate<T>(fn: () => T): T {
  internalHydrationDepth += 1;
  try {
    return fn();
  } finally {
    internalHydrationDepth -= 1;
  }
}

// Every keystroke is a store update, so serializing waits for the debounce too.
const baseComposerDebouncedStorage = createDebouncedJSONStorage<PersistedComposerDraftStoreState>(
  withLegacyFallbackStorage(
    composerRawStorage,
    COMPOSER_DRAFT_STORAGE_KEY,
    LEGACY_COMPOSER_DRAFT_STORAGE_KEYS,
    { copyOnRead: false },
  ),
  COMPOSER_PERSIST_DEBOUNCE_MS,
  {
    mergeWithStored: mergeComposerDraftsWithStored,
    onWritten: () => {
      syncedDrafts = draftsBeingWritten;
      resetChangedSinceWrite();
      retireLegacyComposerDraftKeys();
    },
  },
);

const composerDebouncedStorage: typeof baseComposerDebouncedStorage = {
  getItem: (name) => baseComposerDebouncedStorage.getItem(name),
  setItem: (name, value) => {
    if (internalHydrationDepth > 0) return;
    baseComposerDebouncedStorage.setItem(name, value);
  },
  removeItem: (name) => baseComposerDebouncedStorage.removeItem(name),
  flush: () => baseComposerDebouncedStorage.flush(),
  cancel: () => baseComposerDebouncedStorage.cancel(),
};

// Flush pending composer draft writes before page unload to prevent data loss.
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("beforeunload", () => {
    flushDraftSend();
  });
}

export const PersistedComposerAttachment = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  /**
   * Legacy inline base64 payload from before attachments moved to IndexedDB.
   * Omitted on new writes; retained on unmigrated entries until their blob
   * commits to IndexedDB.
   */
  dataUrl: Schema.optionalKey(Schema.String),
});
export type PersistedComposerAttachment = typeof PersistedComposerAttachment.Type;

export interface ComposerImageAttachment extends Omit<ChatImageAttachment, "previewUrl"> {
  previewUrl: string;
  file: File;
}

/** Non-image attachment staged in the composer. `previewUrl` is typed as
 *  always-undefined so shared dedupe/revocation code can read it off either
 *  union member without narrowing first. */
export interface ComposerFileAttachment extends ChatFileAttachment {
  previewUrl?: undefined;
  file: File;
}

export type ComposerAttachment = ComposerImageAttachment | ComposerFileAttachment;

/**
 * Context-chip schemas are exported so other persisted stores (the prompt
 * stash) can carry the same chips without redeclaring their shapes. A second
 * copy would drift the moment a field is added here.
 */
export const PersistedTerminalContextDraft = Schema.Struct({
  id: Schema.String,
  threadId: ThreadId,
  createdAt: Schema.String,
  terminalId: Schema.String,
  terminalLabel: Schema.String,
  lineStart: Schema.Number,
  lineEnd: Schema.Number,
});
type PersistedTerminalContextDraft = typeof PersistedTerminalContextDraft.Type;

export const PersistedTranscriptHighlightContextDraft = Schema.Struct({
  id: Schema.String,
  threadId: ThreadId,
  createdAt: Schema.String,
  sourceMessageId: Schema.Union([MessageId, AgentPageId]),
  sourceRole: Schema.Literals(["assistant", "user", "page"]),
  selectedText: Schema.String,
  note: Schema.String,
});
type PersistedTranscriptHighlightContextDraft =
  typeof PersistedTranscriptHighlightContextDraft.Type;

export const PersistedPickedElementContextFields = {
  note: Schema.NullOr(Schema.String),
  styleChanges: Schema.Array(
    Schema.Struct({ property: Schema.String, from: Schema.String, to: Schema.String }),
  ),
  tagName: Schema.String,
  role: Schema.NullOr(Schema.String),
  name: Schema.NullOr(Schema.String),
  selector: Schema.String,
  text: Schema.NullOr(Schema.String),
  width: Schema.Number,
  height: Schema.Number,
  url: Schema.String,
  // Elements attached in one act share a groupId; drafts from before groups
  // existed simply lack the key.
  groupId: Schema.optionalKey(Schema.String),
  className: Schema.optionalKey(Schema.String),
  testId: Schema.optionalKey(Schema.String),
  computedStyles: Schema.optionalKey(
    Schema.Array(Schema.Struct({ property: Schema.String, value: Schema.String })),
  ),
  framework: Schema.optionalKey(
    Schema.Struct({
      name: Schema.Literals(["react", "vue", "svelte"]),
      component: Schema.String,
      source: Schema.optionalKey(Schema.NullOr(Schema.String)),
      provenance: Schema.Literal("dev-metadata"),
    }),
  ),
  frameUrl: Schema.optionalKey(Schema.String),
  containerPath: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        kind: Schema.Literals(["frame", "shadow"]),
        selector: Schema.String,
      }),
    ),
  ),
};

export const PersistedPickedElementContextDraft = Schema.Struct({
  id: Schema.String,
  threadId: ThreadId,
  createdAt: Schema.String,
  ...PersistedPickedElementContextFields,
});
type PersistedPickedElementContextDraft = typeof PersistedPickedElementContextDraft.Type;

export const PersistedDrawingContextDraft = Schema.Struct({
  id: Schema.String,
  threadId: ThreadId,
  createdAt: Schema.String,
  note: Schema.NullOr(Schema.String),
  url: Schema.String,
  elements: Schema.Array(Schema.Struct(PersistedPickedElementContextFields)),
});
export type PersistedDrawingContextDraft = typeof PersistedDrawingContextDraft.Type;

export const PersistedFileSelectionContextDraft = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  createdAt: Schema.String,
  relativePath: Schema.String,
  startLine: Schema.Number,
  endLine: Schema.Number,
  selectedText: Schema.String,
  wholeFile: Schema.optionalKey(Schema.Boolean),
});
type PersistedFileSelectionContextDraft = typeof PersistedFileSelectionContextDraft.Type;

const DraftSend = Schema.Struct({
  threadKey: Schema.String,
  commandId: CommandId,
  messageId: MessageId,
  creatingWorktree: Schema.optionalKey(Schema.Literal(true)),
});
export type DraftSend = typeof DraftSend.Type;
const isDraftSend = Schema.is(DraftSend);
const decodeSendKey = Schema.decodeUnknownOption(Schema.fromJsonString(DraftSend));

const PersistedComposerThreadDraftState = Schema.Struct({
  send: Schema.optionalKey(DraftSend),
  prompt: Schema.String,
  pastedTexts: Schema.optionalKey(Schema.Array(Schema.String)),
  attachments: Schema.Array(PersistedComposerAttachment),
  terminalContexts: Schema.optionalKey(Schema.Array(PersistedTerminalContextDraft)),
  transcriptHighlightContexts: Schema.optionalKey(
    Schema.Array(PersistedTranscriptHighlightContextDraft),
  ),
  fileSelectionContexts: Schema.optionalKey(Schema.Array(PersistedFileSelectionContextDraft)),
  pickedElementContexts: Schema.optionalKey(Schema.Array(PersistedPickedElementContextDraft)),
  drawingContexts: Schema.optionalKey(Schema.Array(PersistedDrawingContextDraft)),
  // Keyed by `ProviderInstanceId` (open branded slug) so custom provider
  // instances (e.g. `codex_personal`) round-trip alongside the built-in
  // `codex` / `claudeAgent` / ... entries. Every prior `ProviderDriverKind`
  // literal satisfies the `ProviderInstanceId` slug pattern, so existing
  // persisted drafts decode unchanged.
  //
  // The record's value schema is NOT wrapped in `Schema.optionalKey`:
  // that helper is only meaningful on property signatures with a known
  // key set, and `Schema.Record(<branded string>, …)` produces an index
  // signature at runtime (Schema rejects the combination). Absence of
  // an entry already encodes "no selection for this instance".
  modelSelectionByProvider: Schema.optionalKey(Schema.Record(ProviderInstanceId, ModelSelection)),
  activeProvider: Schema.optionalKey(Schema.NullOr(ProviderInstanceId)),
  modelPicked: Schema.optionalKey(Schema.Boolean),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  interactionMode: Schema.optionalKey(ProviderInteractionMode),
});
type PersistedComposerThreadDraftState = typeof PersistedComposerThreadDraftState.Type;

/**
 * Per-provider record of generic option selections. Used as a transient
 * representation when migrating legacy v2 storage payloads and when
 * deriving per-provider option bundles for downstream consumers.
 */
type ProviderOptionSelectionsByProvider = Partial<
  Record<string, ReadonlyArray<ProviderOptionSelection>>
>;

type LegacyCodexFields = {
  effort?: unknown;
  codexFastMode?: unknown;
  serviceTier?: unknown;
};

type LegacyThreadModelFields = {
  provider?: unknown;
  model?: unknown;
  modelOptions?: unknown;
};

type LegacyV2ThreadDraftFields = {
  modelSelection?: ModelSelection | null;
  modelOptions?: unknown;
};

type LegacyPersistedComposerThreadDraftState = PersistedComposerThreadDraftState &
  LegacyCodexFields &
  LegacyThreadModelFields &
  LegacyV2ThreadDraftFields;

type LegacyStickyModelFields = {
  stickyProvider?: unknown;
  stickyModel?: unknown;
  stickyModelOptions?: unknown;
};

type LegacyV2StoreFields = {
  stickyModelSelection?: ModelSelection | null;
  stickyModelOptions?: unknown;
  projectDraftThreadIdByProjectId?: Record<string, string> | null;
  draftsByThreadId?: Record<string, PersistedComposerThreadDraftState> | null;
  draftThreadsByThreadId?: Record<string, PersistedDraftThreadState> | null;
  projectDraftThreadIdByProjectKey?: Record<string, string> | null;
  draftsByThreadKey?: Record<string, PersistedComposerThreadDraftState> | null;
  draftThreadsByThreadKey?: Record<string, PersistedDraftThreadState> | null;
  projectDraftThreadKeyByProjectKey?: Record<string, string> | null;
  logicalProjectDraftThreadKeyByLogicalProjectKey?: Record<string, string> | null;
};

type LegacyPersistedComposerDraftStoreState = PersistedComposerDraftStoreState &
  LegacyStickyModelFields &
  LegacyV2StoreFields;

/**
 * A draft set up as a room before its first message: the agents added to it,
 * in the order they joined, and the user's name for its own agent. The first
 * send creates the thread with all of it (thread.create participants).
 */
const DraftRoomSchema = Schema.Struct({
  agents: Schema.Array(ThreadCreateParticipant),
  agentRole: Schema.optionalKey(RoomAgentRole),
});
export type DraftRoom = typeof DraftRoomSchema.Type;
const decodeDraftRoom = Schema.decodeUnknownOption(DraftRoomSchema);

/** What a computer's settings say a new thread starts with, ready for a draft. */
export interface NewThreadDraftDefaults {
  /** Null: the model last picked on this device. */
  readonly modelSelection: ModelSelection | null;
  /** Null: no agents beside the thread's own. */
  readonly room: DraftRoom | null;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
}

const PersistedDraftThreadState = Schema.Struct({
  threadId: ThreadId,
  environmentId: Schema.String,
  projectId: ProjectId,
  logicalProjectKey: Schema.optionalKey(Schema.String),
  createdAt: Schema.String,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  branch: Schema.NullOr(Schema.String),
  branchFromSetting: Schema.optionalKey(Schema.Boolean),
  worktreePath: Schema.NullOr(Schema.String),
  existingWorktree: Schema.optionalKey(Schema.Boolean),
  envMode: DraftThreadEnvModeSchema,
  room: Schema.optionalKey(DraftRoomSchema),
  promotedTo: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        environmentId: Schema.String,
        threadId: Schema.String,
      }),
    ),
  ),
});
type PersistedDraftThreadState = typeof PersistedDraftThreadState.Type;

const PersistedComposerDraftStoreState = Schema.Struct({
  draftsByThreadKey: Schema.Record(Schema.String, PersistedComposerThreadDraftState),
  draftThreadsByThreadKey: Schema.Record(Schema.String, PersistedDraftThreadState),
  logicalProjectDraftThreadKeyByLogicalProjectKey: Schema.Record(Schema.String, Schema.String),
  stickyModelSelectionByProvider: Schema.optionalKey(
    Schema.Record(ProviderInstanceId, ModelSelection),
  ),
  stickyActiveProvider: Schema.optionalKey(Schema.NullOr(ProviderInstanceId)),
});
type PersistedComposerDraftStoreState = typeof PersistedComposerDraftStoreState.Type;

export interface StashableComposerSnapshot {
  readonly prompt: string;
  readonly attachmentIds: ReadonlyArray<string>;
  readonly terminalContextIds: ReadonlyArray<string>;
  readonly transcriptHighlightContextIds: ReadonlyArray<string>;
  readonly fileSelectionContextIds: ReadonlyArray<string>;
  readonly pickedElementContextIds: ReadonlyArray<string>;
}
export interface ComposerThreadDraftState {
  send?: DraftSend;
  /** Only in memory. An edit makes the next send a new command. */
  submitted?: string;
  prompt: string;
  /**
   * What went into `prompt` that the user did not write: an issue's text, a
   * review comment, an app card's message. Entries stay when the user edits
   * or deletes them; a send marks what still stands (findPastedRanges).
   */
  pastedTexts?: string[];
  attachments: ComposerAttachment[];
  nonPersistedAttachmentIds: string[];
  persistedAttachments: PersistedComposerAttachment[];
  /**
   * Transient ids of IndexedDB-backed persisted attachments whose binary bytes
   * are currently being loaded after a reload. Never persisted.
   */
  hydratingAttachmentIds: string[];
  /**
   * Transient ids of IndexedDB-backed persisted attachments whose read hit a
   * storage error. Metadata stays in `persistedAttachments` so a temporary
   * failure never deletes the user's files. Never persisted.
   */
  failedHydrationAttachmentIds: string[];
  terminalContexts: TerminalContextDraft[];
  transcriptHighlightContexts: TranscriptHighlightContextDraft[];
  fileSelectionContexts: FileSelectionContextDraft[];
  pickedElementContexts: PickedElementContextDraft[];
  drawingContexts: DrawingContextDraft[];
  persistedDrawingContexts: PersistedDrawingContextDraft[];
  nonPersistedDrawingContextIds: string[];
  /** Transient ids of IndexedDB-backed drawings loading after a reload. Never persisted. */
  hydratingDrawingContextIds: string[];
  /** Transient ids of IndexedDB-backed drawings whose read hit a storage error. Never persisted. */
  failedHydrationDrawingContextIds: string[];
  /**
   * Per-instance model selection. Keyed by `ProviderInstanceId` (open
   * branded slug) so a default `codex` instance and a user-authored
   * `codex_personal` instance each persist their own selected model. Every
   * historical `ProviderDriverKind` literal (`codex` / `claudeAgent` / `cursor` /
   * `opencode`) also satisfies the `ProviderInstanceId` slug pattern, so
   * legacy kind-keyed drafts round-trip unchanged.
   */
  modelSelectionByProvider: Partial<Record<ProviderInstanceId, ModelSelection>>;
  /** Routing key of the last picked instance (see `modelSelectionByProvider`). */
  activeProvider: ProviderInstanceId | null;
  /**
   * The user picked this draft's model or reasoning, rather than it coming
   * with the draft (the computer's default or the last used one). A picked
   * model stays when the draft moves to another computer.
   */
  modelPicked?: true;
  runtimeMode: RuntimeMode | null;
  interactionMode: ProviderInteractionMode | null;
}

/**
 * True when the user has invested real content in the draft: typed text or any
 * attachment/context. Model, runtime and interaction selections alone do not
 * count — those are ambient defaults, not work in progress.
 *
 * Used by the sidebar draft rows (which draft sessions deserve a row) and by
 * the new-thread flow (an invested draft is never repurposed or garbage
 * collected; a fresh draft is minted beside it).
 */
/**
 * Number of attachment slots occupied by a draft, including IndexedDB-backed
 * attachments still hydrating (or awaiting retry after a read error) so file
 * pickers, stash restore, and recordings respect the per-message slot limit.
 */
export function composerDraftAttachmentCount(
  draft:
    | (Pick<
        ComposerThreadDraftState,
        "attachments" | "hydratingAttachmentIds" | "failedHydrationAttachmentIds"
      > &
        Partial<
          Pick<
            ComposerThreadDraftState,
            "drawingContexts" | "hydratingDrawingContextIds" | "failedHydrationDrawingContextIds"
          >
        >)
    | null
    | undefined,
): number {
  if (!draft) return 0;
  const attachmentIds = new Set<string>();
  for (const attachment of draft.attachments) attachmentIds.add(attachment.id);
  for (const id of draft.hydratingAttachmentIds) attachmentIds.add(id);
  for (const id of draft.failedHydrationAttachmentIds) attachmentIds.add(id);
  const drawingIds = new Set<string>();
  for (const drawing of draft.drawingContexts ?? []) drawingIds.add(drawing.id);
  for (const id of draft.hydratingDrawingContextIds ?? []) drawingIds.add(id);
  for (const id of draft.failedHydrationDrawingContextIds ?? []) drawingIds.add(id);
  return attachmentIds.size + drawingIds.size;
}

export function composerDraftHasUserContent(
  draft: ComposerThreadDraftState | null | undefined,
): boolean {
  if (!draft) {
    return false;
  }
  return (
    draft.prompt.trim().length > 0 ||
    draft.attachments.length > 0 ||
    // `attachments` mirrors `persistedAttachments` once rehydration finishes;
    // before that only the persisted list is populated, so both are checked.
    draft.persistedAttachments.length > 0 ||
    draft.terminalContexts.length > 0 ||
    draft.transcriptHighlightContexts.length > 0 ||
    draft.fileSelectionContexts.length > 0 ||
    draft.pickedElementContexts.length > 0 ||
    draft.drawingContexts.length > 0 ||
    draft.persistedDrawingContexts.length > 0
  );
}

/**
 * Mutable routing and execution context for a pre-thread draft session.
 *
 * Unlike a real server thread, a draft session can still change target
 * environment/worktree configuration before the first send.
 */
export interface DraftSessionState {
  threadId: ThreadId;
  environmentId: EnvironmentId;
  projectId: ProjectId;
  logicalProjectKey: string;
  createdAt: string;
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;
  branch: string | null;
  /**
   * The branch is the base the computer's "New worktrees from" setting gave a
   * new worktree, not one the user picked: it follows the setting until they
   * pick one.
   */
  branchFromSetting?: true;
  worktreePath: string | null;
  /**
   * `worktreePath` is a worktree the thread did not get from Threadlines: one
   * made outside it that the user picked up, or the one a guest thread it
   * continues from works in. Its thread is made a guest there
   * (ThreadWorktreeOrigin `existing`). Goes whenever the draft is pointed
   * somewhere else.
   */
  existingWorktree?: true;
  envMode: DraftThreadEnvMode;
  /**
   * Agents added before the first message; absent while it has none. Part of
   * the draft's setup, like its model: kept as long as the draft is, but it
   * does not make an empty draft count as work in progress.
   */
  room?: DraftRoom;
  promotedTo?: ScopedThreadRef | null;
}

export type DraftThreadState = DraftSessionState;

/**
 * Draft session metadata paired with its stable draft-session identity.
 */
interface ProjectDraftSession extends DraftSessionState {
  draftId: DraftId;
}

/**
 * App-facing composer identity:
 * - `DraftId` for pre-thread draft sessions
 * - `ScopedThreadRef` for server-backed threads
 *
 * Raw `ThreadId` is intentionally excluded so callers cannot drop environment
 * identity for real threads.
 */
export type ComposerThreadTarget = ScopedThreadRef | DraftId;

/**
 * Persisted store for composer content plus draft-session metadata.
 *
 * The store intentionally models two domains:
 * - draft sessions keyed by `DraftId`
 * - server thread composer state keyed by `ScopedThreadRef`
 */
interface ComposerDraftStoreState {
  draftsByThreadKey: Record<string, ComposerThreadDraftState>;
  draftThreadsByThreadKey: Record<string, DraftThreadState>;
  logicalProjectDraftThreadKeyByLogicalProjectKey: Record<string, string>;
  stickyModelSelectionByProvider: Partial<Record<ProviderInstanceId, ModelSelection>>;
  stickyActiveProvider: ProviderInstanceId | null;
  /** Returns the editable composer content for a draft session or server thread. */
  getComposerDraft: (target: ComposerThreadTarget) => ComposerThreadDraftState | null;
  /** Looks up the active draft session for a logical project identity. */
  getDraftThreadByLogicalProjectKey: (logicalProjectKey: string) => ProjectDraftSession | null;
  getDraftSessionByLogicalProjectKey: (logicalProjectKey: string) => ProjectDraftSession | null;
  getDraftThreadByProjectRef: (projectRef: ScopedProjectRef) => ProjectDraftSession | null;
  getDraftSessionByProjectRef: (projectRef: ScopedProjectRef) => ProjectDraftSession | null;
  /**
   * Re-keys a project's existing draft session onto `logicalProjectKey` when
   * nothing is mapped there yet, and returns it.
   *
   * A draft created before the project's repository identity reached the
   * client is stored under a placeholder key. Without this, the next new-thread
   * call for that project derives the real identity key, misses, and opens a
   * second draft for the same project.
   */
  adoptDraftSessionForLogicalProjectKey: (
    projectRef: ScopedProjectRef,
    logicalProjectKey: string,
  ) => ProjectDraftSession | null;
  /** Reads mutable draft-session metadata by `DraftId`. */
  getDraftSession: (draftId: DraftId) => DraftSessionState | null;
  /** Resolves a server-thread ref back to a matching draft session when one exists. */
  getDraftSessionByRef: (threadRef: ScopedThreadRef) => DraftSessionState | null;
  getDraftThreadByRef: (threadRef: ScopedThreadRef) => DraftThreadState | null;
  getDraftThread: (threadRef: ComposerThreadTarget) => DraftThreadState | null;
  listDraftThreadKeys: () => string[];
  hasDraftThreadsInEnvironment: (environmentId: EnvironmentId) => boolean;
  /** Creates or updates the draft session tracked for a logical project. */
  setLogicalProjectDraftThreadId: (
    logicalProjectKey: string,
    projectRef: ScopedProjectRef,
    draftId: DraftId,
    options?: {
      threadId?: ThreadId;
      branch?: string | null;
      worktreePath?: string | null;
      /** With `worktreePath`: see `DraftThreadState.existingWorktree`. */
      existingWorktree?: boolean;
      createdAt?: string;
      envMode?: DraftThreadEnvMode;
      runtimeMode?: RuntimeMode;
      interactionMode?: ProviderInteractionMode;
    },
  ) => void;
  /** Creates or updates the draft session tracked for a concrete project ref. */
  setProjectDraftThreadId: (
    projectRef: ScopedProjectRef,
    draftId: DraftId,
    options?: {
      threadId?: ThreadId;
      branch?: string | null;
      worktreePath?: string | null;
      /** With `worktreePath`: see `DraftThreadState.existingWorktree`. */
      existingWorktree?: boolean;
      createdAt?: string;
      envMode?: DraftThreadEnvMode;
      runtimeMode?: RuntimeMode;
      interactionMode?: ProviderInteractionMode;
    },
  ) => void;
  /** Updates mutable draft-session metadata without touching composer content. */
  setDraftThreadContext: (
    threadRef: ComposerThreadTarget,
    options: {
      branch?: string | null;
      /** With `branch`: it came from the "New worktrees from" setting. */
      branchFromSetting?: boolean;
      worktreePath?: string | null;
      /** With `worktreePath`: see `DraftThreadState.existingWorktree`. */
      existingWorktree?: boolean;
      projectRef?: ScopedProjectRef;
      /** The sidebar project the draft now belongs to, when `projectRef` moves it to another. */
      logicalProjectKey?: string;
      createdAt?: string;
      envMode?: DraftThreadEnvMode;
      runtimeMode?: RuntimeMode;
      interactionMode?: ProviderInteractionMode;
    },
  ) => void;
  clearProjectDraftThreadId: (projectRef: ScopedProjectRef) => void;
  clearProjectDraftThreadById: (
    projectRef: ScopedProjectRef,
    threadRef: ComposerThreadTarget,
  ) => void;
  /**
   * Sets the agents a draft starts with, or clears them (null). Ignored once
   * the draft is being sent: the server thread owns them from then on.
   */
  setDraftRoom: (threadRef: ComposerThreadTarget, room: DraftRoom | null) => void;
  /**
   * Atomically replaces a draft's main model selection (including its options)
   * and its room setup, used when swapping an added room agent with main.
   */
  setDraftMainModelAndRoom: (
    threadRef: ComposerThreadTarget,
    modelSelection: ModelSelection,
    room: DraftRoom | null,
  ) => void;
  /** Marks a draft session as being promoted to a real server thread. */
  markDraftThreadPromoting: (threadRef: ComposerThreadTarget, promotedTo?: ScopedThreadRef) => void;
  /** Removes draft-session metadata after promotion is complete. */
  finalizePromotedDraftThread: (threadRef: ComposerThreadTarget) => void;
  clearDraftThread: (threadRef: ComposerThreadTarget) => void;
  setStickyModelSelection: (modelSelection: ModelSelection | null | undefined) => void;
  /**
   * `pastes` are the parts of `prompt` somebody else wrote: see `pastedTexts`.
   * Left out for the user's own edits.
   */
  setPrompt: (
    threadRef: ComposerThreadTarget,
    prompt: string,
    pastes?: ReadonlyArray<string>,
  ) => void;
  /**
   * Sets the prompt only when the current draft prompt is empty. Used to
   * restore a reverted-away message for editing without clobbering text the
   * user has already typed.
   */
  prefillEmptyPrompt: (
    threadRef: ComposerThreadTarget,
    prompt: string,
    pastes?: ReadonlyArray<string>,
  ) => void;
  setTerminalContexts: (threadRef: ComposerThreadTarget, contexts: TerminalContextDraft[]) => void;
  setPickedElementContexts: (
    threadRef: ComposerThreadTarget,
    contexts: PickedElementContextDraft[],
  ) => void;
  /** Drawings are never persisted: the image would fill the draft store, and a
   *  drawing without its picture is not worth restoring. */
  setDrawingContexts: (threadRef: ComposerThreadTarget, contexts: DrawingContextDraft[]) => void;
  setTranscriptHighlightContexts: (
    threadRef: ComposerThreadTarget,
    contexts: TranscriptHighlightContextDraft[],
  ) => void;
  setModelSelection: (
    threadRef: ComposerThreadTarget,
    modelSelection: ModelSelection | null | undefined,
  ) => void;
  /** Replace the model options for one or more providers in the draft. */
  setModelOptions: (
    threadRef: ComposerThreadTarget,
    modelOptions:
      | Partial<Record<string, ReadonlyArray<ProviderOptionSelection>>>
      | null
      | undefined,
  ) => void;
  applyStickyState: (threadRef: ComposerThreadTarget) => void;
  /**
   * Sets a new thread up the way "new thread" means: the device's last-used
   * model, then the computer's defaults over it (Settings › Threads). Null
   * defaults: the computer's settings are not known, so only last used is
   * applied and the room is left alone. `keepModel` leaves the model as it is
   * (a draft moved to another computer after its model was picked).
   */
  applyNewThreadDefaults: (
    threadRef: ComposerThreadTarget,
    defaults: NewThreadDraftDefaults | null,
    options?: {
      readonly keepModel?: boolean;
      readonly keepRuntimeMode?: boolean;
      readonly keepInteractionMode?: boolean;
    },
  ) => void;
  setProviderModelOptions: (
    threadRef: ComposerThreadTarget,
    provider: ProviderDriverKind,
    nextProviderOptions: ReadonlyArray<ProviderOptionSelection> | null | undefined,
    options?: {
      instanceId?: ProviderInstanceId | null | undefined;
      model?: string | null | undefined;
      persistSticky?: boolean;
    },
  ) => void;
  setRuntimeMode: (
    threadRef: ComposerThreadTarget,
    runtimeMode: RuntimeMode | null | undefined,
  ) => void;
  setInteractionMode: (
    threadRef: ComposerThreadTarget,
    interactionMode: ProviderInteractionMode | null | undefined,
  ) => void;
  addAttachment: (threadRef: ComposerThreadTarget, attachment: ComposerAttachment) => void;
  addAttachments: (threadRef: ComposerThreadTarget, attachments: ComposerAttachment[]) => void;
  removeAttachment: (threadRef: ComposerThreadTarget, attachmentId: string) => void;
  insertTerminalContext: (
    threadRef: ComposerThreadTarget,
    prompt: string,
    context: TerminalContextDraft,
    index: number,
  ) => boolean;
  addTerminalContext: (threadRef: ComposerThreadTarget, context: TerminalContextDraft) => void;
  addTerminalContexts: (threadRef: ComposerThreadTarget, contexts: TerminalContextDraft[]) => void;
  removeTerminalContext: (threadRef: ComposerThreadTarget, contextId: string) => void;
  removeTerminalContextsForTerminal: (threadRef: ComposerThreadTarget, terminalId: string) => void;
  clearTerminalContexts: (threadRef: ComposerThreadTarget) => void;
  addTranscriptHighlightContext: (
    threadRef: ComposerThreadTarget,
    context: TranscriptHighlightContextDraft,
  ) => void;
  addTranscriptHighlightContexts: (
    threadRef: ComposerThreadTarget,
    contexts: TranscriptHighlightContextDraft[],
  ) => void;
  removeTranscriptHighlightContext: (threadRef: ComposerThreadTarget, contextId: string) => void;
  updateTranscriptHighlightContextNote: (
    threadRef: ComposerThreadTarget,
    contextId: string,
    note: string,
  ) => void;
  clearTranscriptHighlightContexts: (threadRef: ComposerThreadTarget) => void;
  addFileSelectionContext: (
    threadRef: ComposerThreadTarget,
    context: FileSelectionContextDraft,
  ) => void;
  removeFileSelectionContext: (threadRef: ComposerThreadTarget, contextId: string) => void;
  clearFileSelectionContexts: (threadRef: ComposerThreadTarget) => void;
  clearPersistedAttachments: (threadRef: ComposerThreadTarget) => void;
  /** Resolves once the write was checked and the draft says what was saved. */
  syncPersistedAttachments: (
    threadRef: ComposerThreadTarget,
    attachments: PersistedComposerAttachment[],
  ) => Promise<void>;
  removeDrawingContext: (threadRef: ComposerThreadTarget, drawingId: string) => void;
  clearPersistedDrawingContexts: (threadRef: ComposerThreadTarget) => void;
  /** Resolves once the write was checked and the draft says which drawings were saved. */
  syncPersistedDrawingContexts: (
    threadRef: ComposerThreadTarget,
    drawings: PersistedDrawingContextDraft[],
  ) => Promise<void>;
  clearComposerContent: (threadRef: ComposerThreadTarget, send?: DraftSend) => void;
  /**
   * Clears what a stash took: prompt, attachments and the four persisted chip
   * types. Drawings stay put, since the stash cannot carry their image. When
   * `snapshot` is supplied, only the captured prompt, attachment ids, and chip
   * ids are removed so edits made while stashing stay intact.
   */
  clearStashableComposerContent: (
    threadRef: ComposerThreadTarget,
    snapshot?: StashableComposerSnapshot,
  ) => void;
}

export interface EffectiveComposerModelState {
  selectedModel: string;
  modelOptions: ProviderOptionSelectionsByProvider | null;
}

interface ComposerDraftModelState {
  activeProvider: ProviderInstanceId | null;
  modelSelectionByProvider: Partial<Record<ProviderInstanceId, ModelSelection>>;
}

function providerSelectionsFromModelSelection(
  modelSelection: ModelSelection | null | undefined,
): ProviderOptionSelectionsByProvider | null {
  if (!modelSelection) {
    return null;
  }
  const options = modelSelection.options;
  if (!options || options.length === 0) {
    return null;
  }
  return { [modelSelection.instanceId]: options };
}

function modelSelectionByProviderToOptions(
  map: Partial<Record<string, ModelSelection>> | null | undefined,
): ProviderOptionSelectionsByProvider | null {
  if (!map) return null;
  const result: ProviderOptionSelectionsByProvider = {};
  for (const [provider, selection] of Object.entries(map)) {
    if (selection?.options && selection.options.length > 0) {
      result[provider] = selection.options;
    }
  }
  return Object.keys(result).length > 0 ? result : null;
}

function cloneModelSelection(selection: ModelSelection): DeepMutable<ModelSelection> {
  return {
    ...selection,
    ...(selection.options ? { options: selection.options.map((option) => ({ ...option })) } : {}),
  } as DeepMutable<ModelSelection>;
}

function compactModelSelectionByProvider(
  selections: Partial<Record<ProviderInstanceId, ModelSelection>>,
): DeepMutable<Record<ProviderInstanceId, ModelSelection>> {
  return Object.fromEntries(
    Object.entries(selections)
      .filter((entry): entry is [string, ModelSelection] => entry[1] !== undefined)
      .map(([provider, selection]) => [provider, cloneModelSelection(selection)]),
  ) as DeepMutable<Record<ProviderInstanceId, ModelSelection>>;
}

const EMPTY_PERSISTED_DRAFT_STORE_STATE = Object.freeze<PersistedComposerDraftStoreState>({
  draftsByThreadKey: {},
  draftThreadsByThreadKey: {},
  logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  stickyModelSelectionByProvider: {},
  stickyActiveProvider: null,
});

const EMPTY_ATTACHMENTS: ComposerAttachment[] = [];
const EMPTY_IDS: string[] = [];
const EMPTY_PERSISTED_ATTACHMENTS: PersistedComposerAttachment[] = [];
const EMPTY_TERMINAL_CONTEXTS: TerminalContextDraft[] = [];
const EMPTY_TRANSCRIPT_HIGHLIGHT_CONTEXTS: TranscriptHighlightContextDraft[] = [];
const EMPTY_PICKED_ELEMENT_CONTEXTS: PickedElementContextDraft[] = [];
const EMPTY_DRAWING_CONTEXTS: DrawingContextDraft[] = [];
const EMPTY_PERSISTED_DRAWING_CONTEXTS: PersistedDrawingContextDraft[] = [];
const EMPTY_FILE_SELECTION_CONTEXTS: FileSelectionContextDraft[] = [];
Object.freeze(EMPTY_ATTACHMENTS);
Object.freeze(EMPTY_IDS);
Object.freeze(EMPTY_PERSISTED_ATTACHMENTS);
Object.freeze(EMPTY_PERSISTED_DRAWING_CONTEXTS);
Object.freeze(EMPTY_TRANSCRIPT_HIGHLIGHT_CONTEXTS);
Object.freeze(EMPTY_FILE_SELECTION_CONTEXTS);
const EMPTY_MODEL_SELECTION_BY_PROVIDER: Partial<Record<ProviderDriverKind, ModelSelection>> =
  Object.freeze({});
const EMPTY_COMPOSER_DRAFT_MODEL_STATE = Object.freeze<ComposerDraftModelState>({
  activeProvider: null,
  modelSelectionByProvider: EMPTY_MODEL_SELECTION_BY_PROVIDER,
});

const EMPTY_THREAD_DRAFT = Object.freeze<ComposerThreadDraftState>({
  prompt: "",
  attachments: EMPTY_ATTACHMENTS,
  nonPersistedAttachmentIds: EMPTY_IDS,
  persistedAttachments: EMPTY_PERSISTED_ATTACHMENTS,
  hydratingAttachmentIds: EMPTY_IDS,
  failedHydrationAttachmentIds: EMPTY_IDS,
  terminalContexts: EMPTY_TERMINAL_CONTEXTS,
  transcriptHighlightContexts: EMPTY_TRANSCRIPT_HIGHLIGHT_CONTEXTS,
  fileSelectionContexts: EMPTY_FILE_SELECTION_CONTEXTS,
  pickedElementContexts: EMPTY_PICKED_ELEMENT_CONTEXTS,
  drawingContexts: EMPTY_DRAWING_CONTEXTS,
  persistedDrawingContexts: EMPTY_PERSISTED_DRAWING_CONTEXTS,
  nonPersistedDrawingContextIds: EMPTY_IDS,
  hydratingDrawingContextIds: EMPTY_IDS,
  failedHydrationDrawingContextIds: EMPTY_IDS,
  modelSelectionByProvider: EMPTY_MODEL_SELECTION_BY_PROVIDER,
  activeProvider: null,
  runtimeMode: null,
  interactionMode: null,
});

function createEmptyThreadDraft(): ComposerThreadDraftState {
  return {
    prompt: "",
    attachments: [],
    nonPersistedAttachmentIds: [],
    persistedAttachments: [],
    hydratingAttachmentIds: [],
    failedHydrationAttachmentIds: [],
    terminalContexts: [],
    transcriptHighlightContexts: [],
    fileSelectionContexts: [],
    pickedElementContexts: [],
    drawingContexts: [],
    persistedDrawingContexts: [],
    nonPersistedDrawingContextIds: [],
    hydratingDrawingContextIds: [],
    failedHydrationDrawingContextIds: [],
    modelSelectionByProvider: {},
    activeProvider: null,
    runtimeMode: null,
    interactionMode: null,
  };
}

/**
 * Identity used to decide whether two attachments are "the same file" when
 * one of them was rebuilt from storage. Exported so the prompt stash counts
 * capacity against the same key the store will dedupe on, instead of burning
 * a slot on an attachment the store then refuses.
 */
export function composerAttachmentDedupKey(
  attachment: Pick<ComposerAttachment, "mimeType" | "sizeBytes" | "name">,
): string {
  // Keep this independent from File.lastModified so dedupe is stable for hydrated
  // attachments reconstructed from localStorage (which get a fresh lastModified value).
  return `${attachment.mimeType}\u0000${attachment.sizeBytes}\u0000${attachment.name}`;
}

function terminalContextDedupKey(context: TerminalContextDraft): string {
  return `${context.terminalId}\u0000${context.lineStart}\u0000${context.lineEnd}`;
}

function terminalContextHasSameSelectionAndText(
  left: TerminalContextDraft,
  right: TerminalContextDraft,
): boolean {
  return (
    left.terminalId === right.terminalId &&
    left.terminalLabel === right.terminalLabel &&
    left.lineStart === right.lineStart &&
    left.lineEnd === right.lineEnd &&
    left.text === right.text
  );
}

function terminalContextSelectionsOverlap(
  left: TerminalContextDraft,
  right: TerminalContextDraft,
): boolean {
  return (
    left.terminalId === right.terminalId &&
    left.lineStart <= right.lineEnd &&
    right.lineStart <= left.lineEnd
  );
}

function transcriptHighlightContextDedupKey(context: TranscriptHighlightContextDraft): string {
  return `${context.sourceMessageId}\u0000${context.selectedText}\u0000${context.note}`;
}

function normalizeTerminalContextForThread(
  threadId: ThreadId,
  context: TerminalContextDraft,
): TerminalContextDraft | null {
  const terminalId = context.terminalId.trim();
  const terminalLabel = context.terminalLabel.trim();
  if (terminalId.length === 0 || terminalLabel.length === 0) {
    return null;
  }
  const lineStart = Math.max(1, Math.floor(context.lineStart));
  const lineEnd = Math.max(lineStart, Math.floor(context.lineEnd));
  return {
    ...context,
    threadId,
    terminalId,
    terminalLabel,
    lineStart,
    lineEnd,
    text: normalizeTerminalContextText(context.text),
  };
}

function upsertNormalizedTerminalContext(
  contexts: ReadonlyArray<TerminalContextDraft>,
  incoming: TerminalContextDraft,
): TerminalContextDraft[] | ReadonlyArray<TerminalContextDraft> {
  if (contexts.some((context) => terminalContextHasSameSelectionAndText(context, incoming))) {
    return contexts;
  }

  let insertionIndex = -1;
  let replacementIdentity: Pick<TerminalContextDraft, "id" | "createdAt"> | null = null;
  const nextContexts: TerminalContextDraft[] = [];
  for (const context of contexts) {
    const shouldReplace =
      context.id === incoming.id || terminalContextSelectionsOverlap(context, incoming);
    if (shouldReplace) {
      if (insertionIndex < 0) {
        insertionIndex = nextContexts.length;
        replacementIdentity = {
          id: context.id,
          createdAt: context.createdAt,
        };
      }
      continue;
    }
    nextContexts.push(context);
  }

  const nextIncoming = replacementIdentity
    ? { ...incoming, id: replacementIdentity.id, createdAt: replacementIdentity.createdAt }
    : incoming;

  if (insertionIndex < 0) {
    return [...contexts, nextIncoming];
  }

  nextContexts.splice(insertionIndex, 0, nextIncoming);
  return nextContexts;
}

function normalizeTerminalContextsForThread(
  threadId: ThreadId,
  contexts: ReadonlyArray<TerminalContextDraft>,
): TerminalContextDraft[] {
  let normalizedContexts: ReadonlyArray<TerminalContextDraft> = [];

  for (const context of contexts) {
    const normalizedContext = normalizeTerminalContextForThread(threadId, context);
    if (!normalizedContext) {
      continue;
    }
    normalizedContexts = upsertNormalizedTerminalContext(normalizedContexts, normalizedContext);
  }

  return [...normalizedContexts];
}

function normalizeTranscriptHighlightContextsForThread(
  threadId: ThreadId,
  contexts: ReadonlyArray<TranscriptHighlightContextDraft>,
): TranscriptHighlightContextDraft[] {
  const existingIds = new Set<string>();
  const existingDedupKeys = new Set<string>();
  const normalizedContexts: TranscriptHighlightContextDraft[] = [];

  for (const context of contexts) {
    const normalizedContext = normalizeTranscriptHighlightContextDraft(threadId, context);
    if (!normalizedContext) {
      continue;
    }
    const dedupKey = transcriptHighlightContextDedupKey(normalizedContext);
    if (existingIds.has(normalizedContext.id) || existingDedupKeys.has(dedupKey)) {
      continue;
    }
    normalizedContexts.push(normalizedContext);
    existingIds.add(normalizedContext.id);
    existingDedupKeys.add(dedupKey);
  }

  return normalizedContexts;
}

/**
 * A draft with the device's last-used picks laid over its own: every model
 * pick, in a thread or a draft, also writes them, so they are at least as
 * fresh as a reused draft's selection, which can date from whenever that
 * draft was abandoned. Null when there is no last-used pick at all; the
 * draft itself when nothing changes.
 */
function withStickyModel(
  base: ComposerThreadDraftState,
  sticky: Pick<ComposerDraftStoreState, "stickyModelSelectionByProvider" | "stickyActiveProvider">,
): ComposerThreadDraftState | null {
  const stickyMap = sticky.stickyModelSelectionByProvider;
  if (Object.keys(stickyMap).length === 0 && sticky.stickyActiveProvider === null) {
    return null;
  }
  const nextMap = { ...base.modelSelectionByProvider };
  for (const [provider, selection] of Object.entries(stickyMap)) {
    if (selection) {
      // The key comes from the instance-keyed sticky map.
      nextMap[provider as ProviderInstanceId] = selection;
    }
  }
  if (
    Equal.equals(base.modelSelectionByProvider, nextMap) &&
    base.activeProvider === sticky.stickyActiveProvider
  ) {
    return base;
  }
  return {
    ...base,
    modelSelectionByProvider: nextMap,
    activeProvider: sticky.stickyActiveProvider,
  };
}

/** The composer drafts with one replaced, or dropped when it holds nothing. */
function withComposerDraft(
  state: Pick<ComposerDraftStoreState, "draftsByThreadKey">,
  threadKey: string,
  draft: ComposerThreadDraftState,
): Record<string, ComposerThreadDraftState> {
  const next = { ...state.draftsByThreadKey };
  if (shouldRemoveDraft(draft)) {
    delete next[threadKey];
  } else {
    next[threadKey] = draft;
  }
  return next;
}

function shouldRemoveDraft(draft: ComposerThreadDraftState): boolean {
  return (
    draft.prompt.length === 0 &&
    draft.attachments.length === 0 &&
    draft.persistedAttachments.length === 0 &&
    draft.hydratingAttachmentIds.length === 0 &&
    draft.failedHydrationAttachmentIds.length === 0 &&
    draft.terminalContexts.length === 0 &&
    draft.transcriptHighlightContexts.length === 0 &&
    draft.fileSelectionContexts.length === 0 &&
    draft.pickedElementContexts.length === 0 &&
    draft.drawingContexts.length === 0 &&
    draft.persistedDrawingContexts.length === 0 &&
    draft.hydratingDrawingContextIds.length === 0 &&
    draft.failedHydrationDrawingContextIds.length === 0 &&
    Object.keys(draft.modelSelectionByProvider).length === 0 &&
    draft.activeProvider === null &&
    draft.runtimeMode === null &&
    draft.interactionMode === null &&
    // An undo can bring back the text these are in.
    (draft.pastedTexts ?? []).length === 0
  );
}

function normalizeProviderDriverKind(value: unknown): ProviderDriverKind | null {
  return isProviderDriverKind(value) ? value : null;
}

/**
 * Match the `ProviderInstanceId` slug pattern (letter followed by
 * letters/digits/`-`/`_`, 1..64 chars). Permissive validator — the schema
 * layer owns authoritative validation; this is used inline to gate typed
 * writes to the draft's instance-keyed maps without pulling the full
 * Effect Schema runtime into the hot path.
 */
const PROVIDER_INSTANCE_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

/**
 * Coerce an arbitrary persisted value into a valid `ProviderInstanceId`. Used
 * wherever we need to accept both legacy driver-kind keys and custom instance
 * slugs (e.g. `codex_personal`) as routing keys.
 */
function normalizeProviderInstanceId(value: unknown): ProviderInstanceId | null {
  if (typeof value !== "string") return null;
  if (!PROVIDER_INSTANCE_ID_PATTERN.test(value)) return null;
  return value as ProviderInstanceId;
}

/**
 * Coerce an unknown value into a `ReadonlyArray<ProviderOptionSelection>`.
 * Accepts either:
 *   - the v3 representation: an array of `{ id, value }` entries
 *   - the legacy v2 representation: a record of `{ id: string | boolean }`
 *
 * Validation is intentionally permissive: descriptors are the source of truth
 * for which option ids are meaningful for a given provider/model. Anything
 * outside the descriptor list is harmless trailing data and will simply be
 * ignored downstream.
 */
function coerceProviderOptionSelections(
  value: unknown,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (Array.isArray(value)) {
    const out: ProviderOptionSelection[] = [];
    for (const entry of value) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      const id = record.id;
      const optionValue = record.value;
      if (typeof id !== "string" || id.length === 0) continue;
      if (typeof optionValue === "string" || typeof optionValue === "boolean") {
        out.push({ id, value: optionValue });
      }
    }
    return out.length > 0 ? out : undefined;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const out: ProviderOptionSelection[] = [];
    for (const [id, raw] of Object.entries(record)) {
      if (typeof raw === "string" || typeof raw === "boolean") {
        out.push({ id, value: raw });
      }
    }
    return out.length > 0 ? out : undefined;
  }
  return undefined;
}

/**
 * Normalize a per-provider options bag from either the v3 or legacy v2 shape.
 *
 * `provider` and `legacy` parameters are migration-only inputs used to
 * recover legacy codex fields (effort/codexFastMode/serviceTier) that lived
 * directly on the draft instead of inside `modelOptions.codex`.
 */
function normalizeProviderModelOptions(
  value: unknown,
  provider?: ProviderDriverKind | null,
  legacy?: LegacyCodexFields,
): ProviderOptionSelectionsByProvider | null {
  const candidate = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  const result: ProviderOptionSelectionsByProvider = {};
  for (const providerKey of ["codex", "claudeAgent", "cursor", "opencode"] as const) {
    const selections = coerceProviderOptionSelections(candidate?.[providerKey]);
    if (selections) {
      result[providerKey] = selections;
    }
  }

  // Recover legacy codex fields that lived outside modelOptions.
  if (provider === "codex" && legacy) {
    const codexExtras: ProviderOptionSelection[] = [];
    if (typeof legacy.effort === "string" && legacy.effort.length > 0) {
      codexExtras.push({ id: "reasoningEffort", value: legacy.effort });
    }
    const serviceTier =
      typeof legacy.serviceTier === "string" ? legacy.serviceTier.trim() : undefined;
    if (serviceTier && serviceTier !== "fast") {
      codexExtras.push({ id: "serviceTier", value: serviceTier });
    }
    const fastMode = legacy.codexFastMode === true || serviceTier === "fast";
    if (fastMode) {
      codexExtras.push({ id: "fastMode", value: true });
    }
    if (codexExtras.length > 0) {
      const existing = result.codex ?? [];
      const existingIds = new Set(existing.map((entry) => entry.id));
      const merged = [...existing];
      for (const extra of codexExtras) {
        if (!existingIds.has(extra.id)) merged.push(extra);
      }
      result.codex = merged;
    }
  }

  return Object.keys(result).length > 0 ? result : null;
}

// Returns a model selection whose `instanceId` is a valid
// `ProviderInstanceId` slug. Legacy `provider` fields are promoted verbatim
// because default instance ids used the same slug as the driver kind.
//
// Selections whose instance id doesn't match the slug pattern collapse to
// `null` — caller is responsible for deciding whether that's a dropped
// write or a routed error.
function normalizeModelSelection(
  value: unknown,
  legacy?: {
    provider?: unknown;
    model?: unknown;
    modelOptions?: unknown;
    legacyCodex?: LegacyCodexFields;
  },
): NormalizedModelSelection | null {
  const candidate = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  // Post-migration ModelSelection carries `instanceId`; pre-migration (v2
  // storage, legacy wire shapes) carries `provider`. Accept either so both
  // normalized stores and legacy drafts round-trip through this helper.
  const instanceId = normalizeProviderInstanceId(
    candidate?.instanceId ?? candidate?.provider ?? legacy?.provider,
  );
  if (instanceId === null) {
    return null;
  }
  const rawModel = candidate?.model ?? legacy?.model;
  if (typeof rawModel !== "string") {
    return null;
  }
  // Slug normalization can use provider-kind-specific rules when a legacy
  // driver key is present. Instance-only selections are not reverse-inferred
  // into a driver kind here; they get generic default normalization.
  const driverKindHint =
    normalizeProviderDriverKind(candidate?.provider ?? legacy?.provider) ??
    ProviderDriverKind.make("codex");
  const model = normalizeModelSlug(rawModel, driverKindHint);
  if (!model) {
    return null;
  }
  if (Array.isArray(candidate?.options)) {
    const selections = coerceProviderOptionSelections(candidate.options);
    return createModelSelection(instanceId, model, selections) as NormalizedModelSelection;
  }
  // Per-kind options were a pre-migration concern; only recover them for a
  // built-in-kind instance. Custom instances don't have a legacy options
  // store to thread through here.
  const kindForLegacyOptions = normalizeProviderDriverKind(instanceId);
  const modelOptions = kindForLegacyOptions
    ? normalizeProviderModelOptions(
        candidate?.options ? { [kindForLegacyOptions]: candidate.options } : legacy?.modelOptions,
        kindForLegacyOptions,
        kindForLegacyOptions === "codex" ? legacy?.legacyCodex : undefined,
      )
    : null;
  const options = kindForLegacyOptions ? modelOptions?.[kindForLegacyOptions] : undefined;
  return createModelSelection(instanceId, model, options) as NormalizedModelSelection;
}

type NormalizedModelSelection = Omit<ModelSelection, "instanceId"> & {
  readonly instanceId: ProviderInstanceId;
};

/** A pick that names no options keeps the ones `current` has, so choosing a model keeps its effort. */
function withKeptOptions(
  pick: NormalizedModelSelection,
  current: ModelSelection | undefined,
): ModelSelection {
  return pick.options !== undefined
    ? pick
    : createModelSelection(pick.instanceId, pick.model, current?.options);
}

// ── Legacy sync helpers (used only during migration from v2 storage) ──
//
// These operate against the legacy kind-keyed `modelOptions` map. The
// normalized selection now carries an open `ProviderInstanceId`; legacy
// migration only recovers options for keys that existed before custom
// provider instances.

function legacySyncModelSelectionOptions(
  modelSelection: NormalizedModelSelection | null,
  modelOptions: ProviderOptionSelectionsByProvider | null | undefined,
): NormalizedModelSelection | null {
  if (modelSelection === null) {
    return null;
  }
  const kind = normalizeProviderDriverKind(modelSelection.instanceId);
  const options = kind ? modelOptions?.[kind] : undefined;
  return createModelSelection(
    modelSelection.instanceId,
    modelSelection.model,
    options,
  ) as NormalizedModelSelection;
}

function legacyMergeModelSelectionIntoProviderModelOptions(
  modelSelection: NormalizedModelSelection | null,
  currentModelOptions: ProviderOptionSelectionsByProvider | null | undefined,
): ProviderOptionSelectionsByProvider | null {
  if (!modelSelection?.options || modelSelection.options.length === 0) {
    return normalizeProviderModelOptions(currentModelOptions);
  }
  const kind = normalizeProviderDriverKind(modelSelection.instanceId);
  if (!kind) {
    return normalizeProviderModelOptions(currentModelOptions);
  }
  return legacyReplaceProviderModelOptions(
    normalizeProviderModelOptions(currentModelOptions),
    kind,
    modelSelection.options,
  );
}

function legacyReplaceProviderModelOptions(
  currentModelOptions: ProviderOptionSelectionsByProvider | null | undefined,
  provider: ProviderDriverKind,
  nextProviderOptions: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): ProviderOptionSelectionsByProvider | null {
  const { [provider]: _discardedProviderModelOptions, ...otherProviderModelOptions } =
    currentModelOptions ?? {};
  const merged: ProviderOptionSelectionsByProvider = { ...otherProviderModelOptions };
  if (nextProviderOptions && nextProviderOptions.length > 0) {
    merged[provider] = nextProviderOptions;
  }
  return Object.keys(merged).length > 0 ? merged : null;
}

// ── New helpers for the consolidated representation ────────────────────

function legacyToModelSelectionByProvider(
  modelSelection: NormalizedModelSelection | null,
  modelOptions: ProviderOptionSelectionsByProvider | null | undefined,
): Partial<Record<ProviderInstanceId, ModelSelection>> {
  const result: Partial<Record<ProviderInstanceId, ModelSelection>> = {};
  if (modelOptions) {
    for (const provider of ["codex", "claudeAgent", "cursor", "opencode"] as const) {
      const options = modelOptions[provider];
      if (options && options.length > 0) {
        const driverKind = ProviderDriverKind.make(provider);
        const instanceKey = defaultInstanceIdForDriver(driverKind);
        result[instanceKey] = createModelSelection(
          instanceKey,
          modelSelection?.instanceId === instanceKey
            ? modelSelection.model
            : (DEFAULT_MODEL_BY_PROVIDER[driverKind] ?? DEFAULT_MODEL),
          options,
        );
      }
    }
  }
  if (modelSelection) {
    result[modelSelection.instanceId] = modelSelection as ModelSelection;
  }
  return result;
}

export function deriveEffectiveComposerModelState(input: {
  draft:
    | Pick<ComposerThreadDraftState, "modelSelectionByProvider" | "activeProvider">
    | null
    | undefined;
  providers: ReadonlyArray<ServerProvider>;
  selectedProvider: ProviderDriverKind;
  /**
   * Optional routing key of the instance whose selection should override
   * the driver-level lookup. When present, the draft is queried by
   * `modelSelectionByProvider[selectedInstanceId]` so a custom Codex
   * instance (e.g. `codex_personal`) reads its own saved model instead of
   * collapsing to the default Codex bucket.
   */
  selectedInstanceId?: ProviderInstanceId | null | undefined;
  threadModelSelection: ModelSelection | null | undefined;
  settings: UnifiedSettings;
}): EffectiveComposerModelState {
  const baseModelCandidate = input.threadModelSelection?.model ?? null;
  const baseModel =
    (input.selectedInstanceId
      ? resolveAppModelSelectionForInstance(
          input.selectedInstanceId,
          input.settings,
          input.providers,
          baseModelCandidate,
        )
      : null) ??
    resolveAppModelSelection(
      input.selectedProvider,
      input.settings,
      input.providers,
      baseModelCandidate,
    ) ??
    normalizeModelSlug(baseModelCandidate, input.selectedProvider) ??
    getDefaultServerModel(input.providers, input.selectedProvider);
  // Look up the instance's saved selection first; fall back to the
  // driver-kind bucket so legacy kind-keyed drafts still resolve. Every
  // `ProviderDriverKind` literal is a valid `ProviderInstanceId` slug, so the
  // cast to the branded type is safe.
  const instanceSelection = input.selectedInstanceId
    ? input.draft?.modelSelectionByProvider?.[input.selectedInstanceId]
    : undefined;
  const legacySelection =
    input.draft?.modelSelectionByProvider?.[ProviderInstanceId.make(input.selectedProvider)];
  const activeSelection = instanceSelection ?? legacySelection;
  const activeSelectionInstanceId = instanceSelection
    ? (input.selectedInstanceId ?? ProviderInstanceId.make(input.selectedProvider))
    : ProviderInstanceId.make(input.selectedProvider);
  const selectedModel = activeSelection?.model
    ? (resolveAppModelSelectionForInstance(
        activeSelectionInstanceId,
        input.settings,
        input.providers,
        activeSelection.model,
      ) ??
      resolveAppModelSelection(
        input.selectedProvider,
        input.settings,
        input.providers,
        activeSelection.model,
      ))
    : baseModel;
  const modelOptions =
    modelSelectionByProviderToOptions(input.draft?.modelSelectionByProvider) ??
    providerSelectionsFromModelSelection(input.threadModelSelection) ??
    null;

  return {
    selectedModel,
    modelOptions,
  };
}

function revokeObjectPreviewUrl(previewUrl: string | undefined): void {
  if (previewUrl === undefined || typeof URL === "undefined") {
    return;
  }
  if (!previewUrl.startsWith("blob:")) {
    return;
  }
  URL.revokeObjectURL(previewUrl);
}

function revokeDraftThreadPreviewUrls(draft: ComposerThreadDraftState | undefined): void {
  if (!draft) {
    return;
  }
  for (const attachment of draft.attachments) {
    revokeObjectPreviewUrl(attachment.previewUrl);
  }
}

export function collectDraftAttachmentBlobKeys(
  draft: ComposerThreadDraftState | undefined,
): string[] {
  if (!draft) return [];
  const attachmentIds = new Set<string>();
  for (const attachment of draft.attachments) attachmentIds.add(attachment.id);
  for (const attachment of draft.persistedAttachments) attachmentIds.add(attachment.id);
  for (const id of draft.hydratingAttachmentIds) attachmentIds.add(id);
  for (const id of draft.failedHydrationAttachmentIds) attachmentIds.add(id);
  const drawingIds = new Set<string>();
  for (const drawing of draft.drawingContexts) drawingIds.add(drawing.id);
  for (const drawing of draft.persistedDrawingContexts) drawingIds.add(drawing.id);
  for (const id of draft.hydratingDrawingContextIds) drawingIds.add(id);
  for (const id of draft.failedHydrationDrawingContextIds) drawingIds.add(id);
  return [
    ...Array.from(attachmentIds, draftAttachmentBlobKey),
    ...Array.from(drawingIds, drawingAttachmentBlobKey),
  ];
}

const decodePersistedDrawingContextDraft = Schema.decodeUnknownOption(PersistedDrawingContextDraft);
const decodePersistedPickedElementContextDraft = Schema.decodeUnknownOption(
  PersistedPickedElementContextDraft,
);
const decodePersistedFileSelectionContextDraft = Schema.decodeUnknownOption(
  PersistedFileSelectionContextDraft,
);

type PersistedPickedElementFields = PersistedDrawingContextDraft["elements"][number];

function clonePersistedPickedElementFields<
  T extends Pick<PersistedPickedElementFields, "styleChanges" | "computedStyles" | "containerPath">,
>(el: T): DeepMutable<T> {
  const { computedStyles, containerPath, styleChanges, ...rest } = el;
  return {
    ...rest,
    styleChanges: styleChanges.map((change) => ({ ...change })),
    ...(computedStyles === undefined
      ? {}
      : { computedStyles: computedStyles.map((entry) => ({ ...entry })) }),
    ...(containerPath === undefined
      ? {}
      : { containerPath: containerPath.map((step) => ({ ...step })) }),
  } as DeepMutable<T>;
}

function clonePersistedDrawingContextDraft(
  context: PersistedDrawingContextDraft,
): DeepMutable<PersistedDrawingContextDraft> {
  return {
    id: context.id,
    threadId: context.threadId,
    createdAt: context.createdAt,
    note: context.note,
    url: context.url,
    elements: context.elements.map(clonePersistedPickedElementFields),
  };
}

function normalizePersistedDrawingContextDraft(
  value: unknown,
): DeepMutable<PersistedDrawingContextDraft> | null {
  const decoded = decodePersistedDrawingContextDraft(value);
  return Option.isSome(decoded) && decoded.value.id.length > 0
    ? clonePersistedDrawingContextDraft(decoded.value)
    : null;
}

function normalizePersistedPickedElementContextDraft(
  value: unknown,
): DeepMutable<PersistedPickedElementContextDraft> | null {
  const decoded = decodePersistedPickedElementContextDraft(value);
  if (Option.isNone(decoded) || decoded.value.id.length === 0) return null;
  const cloned = clonePersistedPickedElementFields(decoded.value);
  const normalized = normalizePickedElementContextDraft(cloned);
  return normalized ? clonePersistedPickedElementFields(normalized) : null;
}

function normalizePersistedFileSelectionContextDraft(
  value: unknown,
): DeepMutable<PersistedFileSelectionContextDraft> | null {
  const decoded = decodePersistedFileSelectionContextDraft(value);
  return Option.isSome(decoded) && decoded.value.id.length > 0 ? { ...decoded.value } : null;
}

function normalizePersistedAttachment(value: unknown): PersistedComposerAttachment | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  const id = candidate.id;
  const name = candidate.name;
  const mimeType = candidate.mimeType;
  const sizeBytes = candidate.sizeBytes;
  const dataUrl = candidate.dataUrl;
  if (
    typeof id !== "string" ||
    typeof name !== "string" ||
    typeof mimeType !== "string" ||
    typeof sizeBytes !== "number" ||
    !Number.isFinite(sizeBytes) ||
    sizeBytes < 0 ||
    id.length === 0 ||
    (dataUrl !== undefined && (typeof dataUrl !== "string" || dataUrl.length === 0))
  ) {
    return null;
  }
  return {
    id,
    name,
    mimeType,
    sizeBytes,
    ...(typeof dataUrl === "string" ? { dataUrl } : {}),
  };
}

function normalizePersistedTerminalContextDraft(
  value: unknown,
): PersistedTerminalContextDraft | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  const id = candidate.id;
  const threadId = candidate.threadId;
  const createdAt = candidate.createdAt;
  const lineStart = candidate.lineStart;
  const lineEnd = candidate.lineEnd;
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    typeof threadId !== "string" ||
    threadId.length === 0 ||
    typeof createdAt !== "string" ||
    createdAt.length === 0 ||
    typeof lineStart !== "number" ||
    !Number.isFinite(lineStart) ||
    typeof lineEnd !== "number" ||
    !Number.isFinite(lineEnd)
  ) {
    return null;
  }
  const terminalId = typeof candidate.terminalId === "string" ? candidate.terminalId.trim() : "";
  const terminalLabel =
    typeof candidate.terminalLabel === "string" ? candidate.terminalLabel.trim() : "";
  if (terminalId.length === 0 || terminalLabel.length === 0) {
    return null;
  }
  const normalizedLineStart = Math.max(1, Math.floor(lineStart));
  const normalizedLineEnd = Math.max(normalizedLineStart, Math.floor(lineEnd));
  return {
    id,
    threadId: threadId as ThreadId,
    createdAt,
    terminalId,
    terminalLabel,
    lineStart: normalizedLineStart,
    lineEnd: normalizedLineEnd,
  };
}

function normalizePersistedTranscriptHighlightContextDraft(
  value: unknown,
): PersistedTranscriptHighlightContextDraft | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
  const threadId = typeof candidate.threadId === "string" ? candidate.threadId.trim() : "";
  const createdAt = typeof candidate.createdAt === "string" ? candidate.createdAt.trim() : "";
  const sourceMessageId =
    typeof candidate.sourceMessageId === "string" ? candidate.sourceMessageId.trim() : "";
  const sourceRole = candidate.sourceRole;
  const selectedText =
    typeof candidate.selectedText === "string" ? candidate.selectedText.trim() : "";
  const note = typeof candidate.note === "string" ? candidate.note.trim() : "";
  if (
    id.length === 0 ||
    threadId.length === 0 ||
    createdAt.length === 0 ||
    sourceMessageId.length === 0 ||
    (sourceRole !== "assistant" && sourceRole !== "user" && sourceRole !== "page") ||
    selectedText.length === 0 ||
    note.length === 0
  ) {
    return null;
  }
  return {
    id,
    threadId: threadId as ThreadId,
    createdAt,
    sourceMessageId:
      sourceRole === "page" ? AgentPageId.make(sourceMessageId) : MessageId.make(sourceMessageId),
    sourceRole,
    selectedText,
    note,
  };
}

function normalizeDraftThreadEnvMode(
  value: unknown,
  fallbackWorktreePath: string | null,
): DraftThreadEnvMode {
  if (value === "local" || value === "worktree") {
    return value;
  }
  return fallbackWorktreePath ? "worktree" : "local";
}

function projectDraftKey(projectRef: ScopedProjectRef): string {
  return scopedProjectKey(projectRef);
}

function logicalProjectDraftKey(logicalProjectKey: string): string {
  return logicalProjectKey.trim();
}

/**
 * Runtime composer storage key for app-facing identities only.
 *
 * Draft sessions are keyed by `DraftId`. Real threads are keyed by
 * `ScopedThreadRef` so environment identity is always preserved.
 */
function composerTargetKey(target: ScopedThreadRef | DraftId): string {
  if (typeof target === "string") {
    return target.trim();
  }
  return scopedThreadKey(target);
}

/**
 * Legacy persisted data may still be keyed by a raw `ThreadId`. This helper is
 * intentionally migration-only so live code cannot accidentally accept that
 * incomplete identity.
 */
function normalizeLegacyComposerStorageKey(
  threadKeyOrId: string,
  options?: {
    environmentId?: EnvironmentId;
  },
): string {
  const parsedThreadRef = parseScopedThreadKey(threadKeyOrId);
  if (parsedThreadRef) {
    return composerTargetKey(parsedThreadRef);
  }
  if (options?.environmentId) {
    return composerTargetKey(scopeThreadRef(options.environmentId, threadKeyOrId as ThreadId));
  }
  return threadKeyOrId;
}

function composerThreadRefFromKey(threadKey: string): ScopedThreadRef | null {
  return parseScopedThreadKey(threadKey);
}

type ComposerThreadLookupState = Pick<
  ComposerDraftStoreState,
  "draftsByThreadKey" | "draftThreadsByThreadKey"
>;

function normalizeComposerTarget(
  state: ComposerThreadLookupState,
  target: ComposerThreadTarget,
): ComposerThreadTarget | null {
  if (typeof target === "string") {
    const draftId = target.trim();
    return draftId.length > 0 ? DraftId.make(draftId) : null;
  }
  return target;
}

function resolveComposerDraftKey(
  state: ComposerThreadLookupState,
  target: ComposerThreadTarget,
): string | null {
  const normalizedTarget = normalizeComposerTarget(state, target);
  if (!normalizedTarget) {
    return null;
  }
  if (typeof normalizedTarget !== "string") {
    const scopedKey = composerTargetKey(normalizedTarget);
    if (state.draftsByThreadKey[scopedKey]) {
      return scopedKey;
    }
    for (const [draftId, draftSession] of Object.entries(state.draftThreadsByThreadKey)) {
      if (
        draftSession.environmentId === normalizedTarget.environmentId &&
        draftSession.threadId === normalizedTarget.threadId
      ) {
        return draftId;
      }
    }
    return scopedKey;
  }
  const threadKey = composerTargetKey(normalizedTarget);
  return threadKey.length > 0 ? threadKey : null;
}

function resolveComposerThreadId(
  state: ComposerThreadLookupState,
  target: ComposerThreadTarget,
): ThreadId | null {
  const normalizedTarget = normalizeComposerTarget(state, target);
  if (!normalizedTarget) {
    return null;
  }
  if (typeof normalizedTarget !== "string") {
    return normalizedTarget.threadId;
  }
  return state.draftThreadsByThreadKey[normalizedTarget]?.threadId ?? null;
}

function getComposerDraftState(
  state: Pick<ComposerDraftStoreState, "draftsByThreadKey" | "draftThreadsByThreadKey">,
  target: ComposerThreadTarget,
): ComposerThreadDraftState | null {
  const threadKey = resolveComposerDraftKey(state, target);
  if (!threadKey) {
    return null;
  }
  return state.draftsByThreadKey[threadKey] ?? null;
}

function isComposerThreadKeyInUse(mappings: Record<string, string>, threadKey: string): boolean {
  return Object.values(mappings).includes(threadKey);
}

function toProjectDraftSession(
  draftId: DraftId,
  draftSession: DraftSessionState,
): ProjectDraftSession {
  return {
    draftId,
    ...draftSession,
  };
}

/**
 * Whether the client already knows this checkout is gone.
 *
 * Reads the VCS status the app is holding for that path rather than asking the
 * server, so seeding a draft stays synchronous and costs nothing. An unknown
 * path (never subscribed, still loading) answers false: a draft is only
 * redirected on positive knowledge, never on the absence of it.
 */
export function isKnownMissingCheckout(target: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
}): boolean {
  return getGitStatusSnapshot(target).data?.pathMissing === true;
}

/** A persisted draft room, or nothing when it is missing or does not decode. */
function normalizeDraftRoom(raw: unknown): { room?: DraftRoom } {
  const decoded = decodeDraftRoom(raw);
  return Option.isSome(decoded) ? { room: decoded.value } : {};
}

function createDraftThreadState(
  projectRef: ScopedProjectRef,
  threadId: ThreadId,
  logicalProjectKey: string,
  existingThread: DraftThreadState | undefined,
  options?: {
    threadId?: ThreadId;
    branch?: string | null;
    worktreePath?: string | null;
    existingWorktree?: boolean;
    createdAt?: string;
    envMode?: DraftThreadEnvMode;
    runtimeMode?: RuntimeMode;
    interactionMode?: ProviderInteractionMode;
  },
): DraftThreadState {
  const projectChanged =
    existingThread !== undefined &&
    (existingThread.environmentId !== projectRef.environmentId ||
      existingThread.projectId !== projectRef.projectId);
  const inheritedWorktreePath = existingThread?.worktreePath ?? null;
  const nextWorktreePath = seedDraftWorktreePath({
    requested: options?.worktreePath,
    inherited: inheritedWorktreePath,
    projectChanged,
    isCheckoutMissing: (cwd) =>
      isKnownMissingCheckout({ environmentId: projectRef.environmentId, cwd }),
  });
  // A checkout dropped because it no longer exists takes its branch with it:
  // that branch named a ref inside the folder that is gone, so carrying it onto
  // a project-root draft would just point the picker at the wrong thing.
  const droppedMissingCheckout =
    options?.worktreePath === undefined &&
    !projectChanged &&
    inheritedWorktreePath !== null &&
    nextWorktreePath === null;
  const clearedWorktreePath = options?.worktreePath === null && inheritedWorktreePath !== null;
  const nextBranch =
    options?.branch === undefined
      ? projectChanged || droppedMissingCheckout
        ? null
        : (existingThread?.branch ?? null)
      : (options.branch ?? null);
  return {
    threadId,
    environmentId: projectRef.environmentId,
    projectId: projectRef.projectId,
    logicalProjectKey,
    createdAt: options?.createdAt ?? existingThread?.createdAt ?? new Date().toISOString(),
    runtimeMode:
      options?.runtimeMode ?? existingThread?.runtimeMode ?? DEFAULT_COMPOSER_RUNTIME_MODE,
    interactionMode:
      options?.interactionMode ?? existingThread?.interactionMode ?? DEFAULT_INTERACTION_MODE,
    branch: nextBranch,
    // A kept branch stays the setting's until the user picks one.
    ...(options?.branch === undefined &&
    nextBranch !== null &&
    existingThread?.branchFromSetting === true
      ? { branchFromSetting: true as const }
      : {}),
    worktreePath: nextWorktreePath,
    ...(keepsExistingWorktree({
      nextWorktreePath,
      requested: options,
      previous: projectChanged ? undefined : existingThread,
    })
      ? { existingWorktree: true as const }
      : {}),
    envMode:
      options?.envMode ??
      (nextWorktreePath
        ? "worktree"
        : // A checkout dropped for being missing or explicitly cleared back to
          // the project root lands the draft in local mode. Leaving the mode on
          // "worktree" would instead silently cut a brand-new worktree on the
          // next send.
          projectChanged || droppedMissingCheckout || clearedWorktreePath
          ? "local"
          : (existingThread?.envMode ?? "local")),
    // Its agents' models belong to the computer it was set up on.
    ...(existingThread?.room !== undefined && !projectChanged ? { room: existingThread.room } : {}),
    promotedTo: null,
  };
}

/**
 * Whether a draft's worktree is one it did not get from Threadlines
 * (`DraftThreadState.existingWorktree`): what the caller says when it says,
 * otherwise what the draft already held while it stays in that worktree. A
 * caller that names the same worktree again (a branch made or switched
 * inside it) does not take it away.
 */
function keepsExistingWorktree(input: {
  readonly nextWorktreePath: string | null;
  readonly requested:
    | { readonly worktreePath?: string | null; readonly existingWorktree?: boolean }
    | undefined;
  readonly previous: Pick<DraftThreadState, "worktreePath" | "existingWorktree"> | undefined;
}): boolean {
  if (input.nextWorktreePath === null) {
    return false;
  }
  if (input.requested?.existingWorktree !== undefined) {
    return input.requested.existingWorktree;
  }
  return (
    input.previous?.existingWorktree === true &&
    input.previous.worktreePath === input.nextWorktreePath
  );
}

function scopedThreadRefsEqual(
  left: ScopedThreadRef | null | undefined,
  right: ScopedThreadRef | null | undefined,
): boolean {
  if (!left || !right) {
    return left === right;
  }
  return left.environmentId === right.environmentId && left.threadId === right.threadId;
}

function isDraftThreadPromoting(draftThread: DraftThreadState | null | undefined): boolean {
  return draftThread?.promotedTo !== null && draftThread?.promotedTo !== undefined;
}

function draftThreadsEqual(left: DraftThreadState | undefined, right: DraftThreadState): boolean {
  return (
    !!left &&
    left.threadId === right.threadId &&
    left.environmentId === right.environmentId &&
    left.projectId === right.projectId &&
    left.logicalProjectKey === right.logicalProjectKey &&
    left.createdAt === right.createdAt &&
    left.runtimeMode === right.runtimeMode &&
    left.interactionMode === right.interactionMode &&
    left.branch === right.branch &&
    left.worktreePath === right.worktreePath &&
    left.existingWorktree === right.existingWorktree &&
    left.envMode === right.envMode &&
    left.room === right.room &&
    scopedThreadRefsEqual(left.promotedTo, right.promotedTo)
  );
}

function removeDraftThreadReferences(
  state: Pick<
    ComposerDraftStoreState,
    | "draftThreadsByThreadKey"
    | "draftsByThreadKey"
    | "logicalProjectDraftThreadKeyByLogicalProjectKey"
  >,
  threadKey: string,
): Pick<
  ComposerDraftStoreState,
  | "draftThreadsByThreadKey"
  | "draftsByThreadKey"
  | "logicalProjectDraftThreadKeyByLogicalProjectKey"
> {
  const nextLogicalMappings = Object.fromEntries(
    Object.entries(state.logicalProjectDraftThreadKeyByLogicalProjectKey).filter(
      ([, draftThreadKey]) => draftThreadKey !== threadKey,
    ),
  ) as Record<string, string>;
  const { [threadKey]: _removedDraftThread, ...restDraftThreadsByThreadKey } =
    state.draftThreadsByThreadKey;
  const { [threadKey]: removedComposerDraft, ...restDraftsByThreadKey } = state.draftsByThreadKey;
  revokeDraftThreadPreviewUrls(removedComposerDraft);
  void deleteAttachmentBlobs(collectDraftAttachmentBlobKeys(removedComposerDraft));
  return {
    draftsByThreadKey: restDraftsByThreadKey,
    draftThreadsByThreadKey: restDraftThreadsByThreadKey,
    logicalProjectDraftThreadKeyByLogicalProjectKey: nextLogicalMappings,
  };
}

function normalizePersistedDraftThreads(
  rawDraftThreadsByThreadId: unknown,
  rawProjectDraftThreadIdByProjectKey: unknown,
): Pick<
  PersistedComposerDraftStoreState,
  "draftThreadsByThreadKey" | "logicalProjectDraftThreadKeyByLogicalProjectKey"
> {
  const draftThreadsByThreadKey: Record<string, PersistedDraftThreadState> = {};
  // The key each draft says it is filed under, when that key is not the
  // draft's own `environment:projectId`. It is then a grouping key, a
  // repository or a folder, and names no project.
  const groupingKeyByThreadKey = new Map<string, string>();
  const environmentIdByThreadId = new Map<ThreadId, EnvironmentId>();
  if (
    rawProjectDraftThreadIdByProjectKey &&
    typeof rawProjectDraftThreadIdByProjectKey === "object"
  ) {
    for (const [projectKey, threadId] of Object.entries(
      rawProjectDraftThreadIdByProjectKey as Record<string, unknown>,
    )) {
      if (typeof threadId !== "string" || threadId.length === 0) {
        continue;
      }
      const projectRef = parseScopedProjectKey(projectKey);
      if (!projectRef) {
        continue;
      }
      const parsedThreadRef = parseScopedThreadKey(threadId);
      if (parsedThreadRef) {
        environmentIdByThreadId.set(parsedThreadRef.threadId, parsedThreadRef.environmentId);
        continue;
      }
      environmentIdByThreadId.set(threadId as ThreadId, projectRef.environmentId);
    }
  }
  if (rawDraftThreadsByThreadId && typeof rawDraftThreadsByThreadId === "object") {
    for (const [threadKeyOrId, rawDraftThread] of Object.entries(
      rawDraftThreadsByThreadId as Record<string, unknown>,
    )) {
      if (typeof threadKeyOrId !== "string" || threadKeyOrId.length === 0) {
        continue;
      }
      if (!rawDraftThread || typeof rawDraftThread !== "object") {
        continue;
      }
      const candidateDraftThread = rawDraftThread as Record<string, unknown>;
      const parsedThreadRef = parseScopedThreadKey(threadKeyOrId);
      const threadKey = normalizeLegacyComposerStorageKey(threadKeyOrId);
      const threadId =
        parsedThreadRef?.threadId ??
        (typeof candidateDraftThread.threadId === "string" &&
        candidateDraftThread.threadId.length > 0
          ? (candidateDraftThread.threadId as ThreadId)
          : (threadKeyOrId as ThreadId));
      const savedEnvironmentId =
        typeof candidateDraftThread.environmentId === "string" &&
        candidateDraftThread.environmentId.length > 0
          ? (candidateDraftThread.environmentId as EnvironmentId)
          : null;
      const environmentId =
        parsedThreadRef?.environmentId ??
        savedEnvironmentId ??
        environmentIdByThreadId.get(threadKeyOrId as ThreadId);
      const projectId = candidateDraftThread.projectId;
      const createdAt = candidateDraftThread.createdAt;
      const branch = candidateDraftThread.branch;
      const worktreePath = candidateDraftThread.worktreePath;
      const normalizedWorktreePath = typeof worktreePath === "string" ? worktreePath : null;
      const promotedToCandidate = candidateDraftThread.promotedTo;
      const promotedToRecord =
        promotedToCandidate && typeof promotedToCandidate === "object"
          ? (promotedToCandidate as Record<string, unknown>)
          : null;
      const promotedTo =
        promotedToRecord &&
        typeof promotedToRecord.environmentId === "string" &&
        promotedToRecord.environmentId.length > 0 &&
        typeof promotedToRecord.threadId === "string" &&
        promotedToRecord.threadId.length > 0
          ? scopeThreadRef(
              promotedToRecord.environmentId as EnvironmentId,
              promotedToRecord.threadId as ThreadId,
            )
          : null;
      if (typeof projectId !== "string" || projectId.length === 0 || environmentId === undefined) {
        continue;
      }
      const normalizedEnvironmentId = environmentId as EnvironmentId;
      const savedLogicalProjectKey =
        typeof candidateDraftThread.logicalProjectKey === "string" &&
        candidateDraftThread.logicalProjectKey.length > 0
          ? candidateDraftThread.logicalProjectKey
          : null;
      if (
        savedLogicalProjectKey !== null &&
        savedEnvironmentId !== null &&
        savedLogicalProjectKey !==
          projectDraftKey(scopeProjectRef(savedEnvironmentId, projectId as ProjectId))
      ) {
        groupingKeyByThreadKey.set(threadKey, savedLogicalProjectKey);
      }
      draftThreadsByThreadKey[threadKey] = {
        threadId,
        environmentId: normalizedEnvironmentId,
        projectId: projectId as ProjectId,
        logicalProjectKey:
          savedLogicalProjectKey ??
          (parsedThreadRef
            ? projectDraftKey(scopeProjectRef(normalizedEnvironmentId, projectId as ProjectId))
            : threadKeyOrId),
        createdAt:
          typeof createdAt === "string" && createdAt.length > 0
            ? createdAt
            : new Date().toISOString(),
        runtimeMode: isRuntimeMode(candidateDraftThread.runtimeMode)
          ? candidateDraftThread.runtimeMode
          : DEFAULT_COMPOSER_RUNTIME_MODE,
        interactionMode:
          candidateDraftThread.interactionMode === "plan" ||
          candidateDraftThread.interactionMode === "default"
            ? candidateDraftThread.interactionMode
            : DEFAULT_INTERACTION_MODE,
        branch: typeof branch === "string" ? branch : null,
        ...(candidateDraftThread.branchFromSetting === true && typeof branch === "string"
          ? { branchFromSetting: true }
          : {}),
        worktreePath: normalizedWorktreePath,
        ...(candidateDraftThread.existingWorktree === true && normalizedWorktreePath !== null
          ? { existingWorktree: true }
          : {}),
        envMode: normalizeDraftThreadEnvMode(candidateDraftThread.envMode, normalizedWorktreePath),
        ...normalizeDraftRoom(candidateDraftThread.room),
        promotedTo,
      };
    }
  }

  const logicalProjectDraftThreadKeyByLogicalProjectKey: Record<string, string> = {};
  if (
    rawProjectDraftThreadIdByProjectKey &&
    typeof rawProjectDraftThreadIdByProjectKey === "object"
  ) {
    for (const [logicalProjectKey, threadKeyOrId] of Object.entries(
      rawProjectDraftThreadIdByProjectKey as Record<string, unknown>,
    )) {
      if (typeof threadKeyOrId !== "string" || threadKeyOrId.length === 0) {
        continue;
      }
      const projectRef = parseScopedProjectKey(logicalProjectKey);
      const parsedThreadRef = parseScopedThreadKey(threadKeyOrId);
      const threadKey = normalizeLegacyComposerStorageKey(threadKeyOrId);
      logicalProjectDraftThreadKeyByLogicalProjectKey[logicalProjectKey] = threadKey;
      if (parsedThreadRef) {
        environmentIdByThreadId.set(parsedThreadRef.threadId, parsedThreadRef.environmentId);
      }
      if (!projectRef) {
        const existingDraftThread = draftThreadsByThreadKey[threadKey];
        if (existingDraftThread && !existingDraftThread.logicalProjectKey) {
          draftThreadsByThreadKey[threadKey] = {
            ...existingDraftThread,
            logicalProjectKey,
          };
        }
        continue;
      }
      if (!draftThreadsByThreadKey[threadKey]) {
        draftThreadsByThreadKey[threadKey] = {
          threadId: parsedThreadRef?.threadId ?? (threadKey as ThreadId),
          environmentId: projectRef.environmentId,
          projectId: projectRef.projectId,
          logicalProjectKey,
          createdAt: new Date().toISOString(),
          runtimeMode: DEFAULT_COMPOSER_RUNTIME_MODE,
          interactionMode: DEFAULT_INTERACTION_MODE,
          branch: null,
          worktreePath: null,
          envMode: "local",
          promotedTo: null,
        };
      } else if (
        // A draft filed under a grouping key keeps the project it saved. A
        // folder key looks like `environment:projectId` and, read back as
        // one, would point the draft at a project that does not exist.
        groupingKeyByThreadKey.get(threadKey) !== logicalProjectKey &&
        (draftThreadsByThreadKey[threadKey]?.projectId !== projectRef.projectId ||
          draftThreadsByThreadKey[threadKey]?.environmentId !== projectRef.environmentId)
      ) {
        draftThreadsByThreadKey[threadKey] = {
          ...draftThreadsByThreadKey[threadKey]!,
          threadId: draftThreadsByThreadKey[threadKey]!.threadId,
          environmentId: projectRef.environmentId,
          projectId: projectRef.projectId,
          logicalProjectKey,
        };
      }
    }
  }

  return { draftThreadsByThreadKey, logicalProjectDraftThreadKeyByLogicalProjectKey };
}

function normalizePersistedDraftsByThreadId(
  rawDraftMap: unknown,
  draftThreadsByThreadKey: PersistedComposerDraftStoreState["draftThreadsByThreadKey"],
): PersistedComposerDraftStoreState["draftsByThreadKey"] {
  if (!rawDraftMap || typeof rawDraftMap !== "object") {
    return {};
  }

  const environmentIdByThreadId = new Map<ThreadId, EnvironmentId>();
  for (const [threadKey, draftThread] of Object.entries(draftThreadsByThreadKey)) {
    const parsedThreadRef = composerThreadRefFromKey(threadKey);
    if (!parsedThreadRef) {
      continue;
    }
    environmentIdByThreadId.set(
      parsedThreadRef.threadId,
      draftThread.environmentId as EnvironmentId,
    );
  }

  const nextDraftsByThreadKey: DeepMutable<PersistedComposerDraftStoreState["draftsByThreadKey"]> =
    {};
  for (const [threadKeyOrId, draftValue] of Object.entries(
    rawDraftMap as Record<string, unknown>,
  )) {
    if (typeof threadKeyOrId !== "string" || threadKeyOrId.length === 0) {
      continue;
    }
    if (!draftValue || typeof draftValue !== "object") {
      continue;
    }
    const draftCandidate = draftValue as PersistedComposerThreadDraftState;
    const promptCandidate = typeof draftCandidate.prompt === "string" ? draftCandidate.prompt : "";
    const pastedTexts = Array.isArray(draftCandidate.pastedTexts)
      ? draftCandidate.pastedTexts.filter((entry) => typeof entry === "string")
      : [];
    const attachments = Array.isArray(draftCandidate.attachments)
      ? draftCandidate.attachments.flatMap((entry) => {
          const normalized = normalizePersistedAttachment(entry);
          return normalized ? [normalized] : [];
        })
      : [];
    const terminalContexts = Array.isArray(draftCandidate.terminalContexts)
      ? draftCandidate.terminalContexts.flatMap((entry) => {
          const normalized = normalizePersistedTerminalContextDraft(entry);
          return normalized ? [normalized] : [];
        })
      : [];
    const transcriptHighlightContexts = Array.isArray(draftCandidate.transcriptHighlightContexts)
      ? draftCandidate.transcriptHighlightContexts.flatMap((entry) => {
          const normalized = normalizePersistedTranscriptHighlightContextDraft(entry);
          return normalized ? [normalized] : [];
        })
      : [];
    const drawingContexts = Array.isArray(draftCandidate.drawingContexts)
      ? draftCandidate.drawingContexts.flatMap((entry) => {
          const normalized = normalizePersistedDrawingContextDraft(entry);
          return normalized ? [normalized] : [];
        })
      : [];
    const pickedElementContexts = Array.isArray(draftCandidate.pickedElementContexts)
      ? draftCandidate.pickedElementContexts.flatMap((entry) => {
          const normalized = normalizePersistedPickedElementContextDraft(entry);
          return normalized ? [normalized] : [];
        })
      : [];
    const fileSelectionContexts = Array.isArray(draftCandidate.fileSelectionContexts)
      ? draftCandidate.fileSelectionContexts.flatMap((entry) => {
          const normalized = normalizePersistedFileSelectionContextDraft(entry);
          return normalized ? [normalized] : [];
        })
      : [];
    const runtimeMode = isRuntimeMode(draftCandidate.runtimeMode)
      ? draftCandidate.runtimeMode
      : null;
    const interactionMode =
      draftCandidate.interactionMode === "plan" || draftCandidate.interactionMode === "default"
        ? draftCandidate.interactionMode
        : null;
    const prompt = stripInlineTerminalContextPlaceholders(promptCandidate);
    // If the draft already has the v3 shape, use it directly
    const legacyDraftCandidate = draftValue as LegacyPersistedComposerThreadDraftState;
    let modelSelectionByProvider: Partial<Record<ProviderInstanceId, ModelSelection>> = {};
    let activeProvider: ProviderInstanceId | null = null;

    if (
      draftCandidate.modelSelectionByProvider &&
      typeof draftCandidate.modelSelectionByProvider === "object"
    ) {
      // v3 format
      modelSelectionByProvider = draftCandidate.modelSelectionByProvider as Partial<
        Record<ProviderInstanceId, ModelSelection>
      >;
      activeProvider = normalizeProviderInstanceId(draftCandidate.activeProvider);
    } else {
      // v2 or legacy format: migrate
      const normalizedModelOptions =
        normalizeProviderModelOptions(
          legacyDraftCandidate.modelOptions,
          undefined,
          legacyDraftCandidate,
        ) ?? null;
      const normalizedModelSelection = normalizeModelSelection(
        legacyDraftCandidate.modelSelection,
        {
          provider: legacyDraftCandidate.provider,
          model: legacyDraftCandidate.model,
          modelOptions: normalizedModelOptions ?? (legacyDraftCandidate.modelOptions as unknown),
          legacyCodex: legacyDraftCandidate,
        },
      );
      const mergedModelOptions = legacyMergeModelSelectionIntoProviderModelOptions(
        normalizedModelSelection,
        normalizedModelOptions,
      );
      const modelSelection = legacySyncModelSelectionOptions(
        normalizedModelSelection,
        mergedModelOptions,
      );
      modelSelectionByProvider = legacyToModelSelectionByProvider(
        modelSelection,
        mergedModelOptions,
      );
      activeProvider = modelSelection?.instanceId ?? null;
    }

    const hasModelData =
      Object.keys(modelSelectionByProvider).length > 0 || activeProvider !== null;
    if (
      promptCandidate.length === 0 &&
      attachments.length === 0 &&
      terminalContexts.length === 0 &&
      transcriptHighlightContexts.length === 0 &&
      drawingContexts.length === 0 &&
      pickedElementContexts.length === 0 &&
      fileSelectionContexts.length === 0 &&
      !hasModelData &&
      !runtimeMode &&
      !interactionMode
    ) {
      continue;
    }
    const parsedThreadRef = parseScopedThreadKey(threadKeyOrId);
    const normalizedThreadKey =
      parsedThreadRef !== null
        ? normalizeLegacyComposerStorageKey(threadKeyOrId)
        : draftThreadsByThreadKey[threadKeyOrId] !== undefined
          ? threadKeyOrId
          : (() => {
              const environmentId = environmentIdByThreadId.get(threadKeyOrId as ThreadId);
              return environmentId
                ? normalizeLegacyComposerStorageKey(threadKeyOrId, { environmentId })
                : threadKeyOrId;
            })();
    // Older clients can rewrite a draft without its send field, but keep its key.
    const send = normalizedThreadKey.startsWith("sending/")
      ? Option.getOrUndefined(decodeSendKey(normalizedThreadKey.slice("sending/".length)))
      : draftCandidate.send;
    nextDraftsByThreadKey[normalizedThreadKey] = {
      ...(isDraftSend(send) ? { send } : {}),
      prompt,
      ...(pastedTexts.length > 0 ? { pastedTexts } : {}),
      attachments,
      ...(terminalContexts.length > 0 ? { terminalContexts } : {}),
      ...(transcriptHighlightContexts.length > 0 ? { transcriptHighlightContexts } : {}),
      ...(drawingContexts.length > 0 ? { drawingContexts } : {}),
      ...(pickedElementContexts.length > 0 ? { pickedElementContexts } : {}),
      ...(fileSelectionContexts.length > 0 ? { fileSelectionContexts } : {}),
      ...(hasModelData
        ? {
            modelSelectionByProvider: compactModelSelectionByProvider(modelSelectionByProvider),
            activeProvider,
            ...(draftCandidate.modelPicked === true ? { modelPicked: true } : {}),
          }
        : {}),
      ...(runtimeMode ? { runtimeMode } : {}),
      ...(interactionMode ? { interactionMode } : {}),
    };
  }

  return nextDraftsByThreadKey;
}

function migratePersistedComposerDraftStoreState(
  persistedState: unknown,
): PersistedComposerDraftStoreState {
  if (!persistedState || typeof persistedState !== "object") {
    return EMPTY_PERSISTED_DRAFT_STORE_STATE;
  }
  const candidate = persistedState as LegacyPersistedComposerDraftStoreState;
  const rawDraftMap = candidate.draftsByThreadKey ?? candidate.draftsByThreadId;
  const rawDraftThreadsByThreadId =
    candidate.draftThreadsByThreadKey ?? candidate.draftThreadsByThreadId;
  const rawProjectDraftThreadIdByProjectKey =
    candidate.logicalProjectDraftThreadKeyByLogicalProjectKey ??
    candidate.projectDraftThreadKeyByProjectKey ??
    candidate.projectDraftThreadIdByProjectKey ??
    candidate.projectDraftThreadIdByProjectId;

  // Migrate sticky state from v2 (dual) to v3 (consolidated)
  const stickyModelOptions = normalizeProviderModelOptions(candidate.stickyModelOptions) ?? {};
  const normalizedStickyModelSelection = normalizeModelSelection(candidate.stickyModelSelection, {
    provider: candidate.stickyProvider ?? "codex",
    model: candidate.stickyModel,
    modelOptions: stickyModelOptions,
  });
  const nextStickyModelOptions = legacyMergeModelSelectionIntoProviderModelOptions(
    normalizedStickyModelSelection,
    stickyModelOptions,
  );
  const stickyModelSelection = legacySyncModelSelectionOptions(
    normalizedStickyModelSelection,
    nextStickyModelOptions,
  );
  const stickyModelSelectionByProvider = legacyToModelSelectionByProvider(
    stickyModelSelection,
    nextStickyModelOptions,
  );
  const stickyActiveProvider = normalizeProviderInstanceId(candidate.stickyProvider) ?? null;

  const { draftThreadsByThreadKey, logicalProjectDraftThreadKeyByLogicalProjectKey } =
    normalizePersistedDraftThreads(rawDraftThreadsByThreadId, rawProjectDraftThreadIdByProjectKey);
  const draftsByThreadKey = normalizePersistedDraftsByThreadId(
    rawDraftMap,
    draftThreadsByThreadKey,
  );
  return {
    draftsByThreadKey,
    draftThreadsByThreadKey,
    logicalProjectDraftThreadKeyByLogicalProjectKey,
    stickyModelSelectionByProvider: compactModelSelectionByProvider(stickyModelSelectionByProvider),
    stickyActiveProvider,
  };
}

function partializeComposerDraftStoreState(
  state: ComposerDraftStoreState,
): PersistedComposerDraftStoreState {
  // Draft sessions worth persisting: mapped (a new-thread flow targets them),
  // promoting (mid-send), or holding real user content (they back a sidebar
  // draft row). Everything else is a zombie — and its composer blob must be
  // dropped WITH it, or model/mode-only entries would persist forever keyed to
  // a session that no longer exists.
  const mappedDraftKeys = new Set(
    Object.values(state.logicalProjectDraftThreadKeyByLogicalProjectKey),
  );
  const keptSessionKeys = new Set(
    Object.entries(state.draftThreadsByThreadKey)
      .filter(
        ([threadKey, draftThread]) =>
          mappedDraftKeys.has(threadKey) ||
          isDraftThreadPromoting(draftThread) ||
          composerDraftHasUserContent(state.draftsByThreadKey[threadKey]),
      )
      .map(([threadKey]) => threadKey),
  );
  const persistedDraftsByThreadKey: DeepMutable<
    PersistedComposerDraftStoreState["draftsByThreadKey"]
  > = {};
  for (const [threadKey, draft] of Object.entries(state.draftsByThreadKey)) {
    if (typeof threadKey !== "string" || threadKey.length === 0) {
      continue;
    }
    // Composer content keyed to a dropped draft session goes with it.
    // Server-thread keys have no session entry and are unaffected.
    if (state.draftThreadsByThreadKey[threadKey] !== undefined && !keptSessionKeys.has(threadKey)) {
      continue;
    }
    const hasModelData =
      Object.keys(draft.modelSelectionByProvider).length > 0 || draft.activeProvider !== null;
    if (
      draft.prompt.length === 0 &&
      draft.persistedAttachments.length === 0 &&
      draft.persistedDrawingContexts.length === 0 &&
      draft.terminalContexts.length === 0 &&
      draft.transcriptHighlightContexts.length === 0 &&
      draft.fileSelectionContexts.length === 0 &&
      draft.pickedElementContexts.length === 0 &&
      !hasModelData &&
      draft.runtimeMode === null &&
      draft.interactionMode === null
    ) {
      continue;
    }
    const send = unchangedDraftSend(draft);
    const persistedDraft: DeepMutable<PersistedComposerThreadDraftState> = {
      prompt: draft.prompt,
      ...(send ? { send } : {}),
      ...(draft.prompt.length > 0 && draft.pastedTexts !== undefined
        ? { pastedTexts: [...draft.pastedTexts] }
        : {}),
      attachments: draft.persistedAttachments,
      ...(draft.terminalContexts.length > 0
        ? {
            terminalContexts: draft.terminalContexts.map((context) => ({
              id: context.id,
              threadId: context.threadId,
              createdAt: context.createdAt,
              terminalId: context.terminalId,
              terminalLabel: context.terminalLabel,
              lineStart: context.lineStart,
              lineEnd: context.lineEnd,
            })),
          }
        : {}),
      ...(draft.transcriptHighlightContexts.length > 0
        ? {
            transcriptHighlightContexts: draft.transcriptHighlightContexts.map((context) => ({
              id: context.id,
              threadId: context.threadId,
              createdAt: context.createdAt,
              sourceMessageId: context.sourceMessageId,
              sourceRole: context.sourceRole,
              selectedText: context.selectedText,
              note: context.note,
            })),
          }
        : {}),
      ...(draft.pickedElementContexts.length > 0
        ? {
            pickedElementContexts: draft.pickedElementContexts.map((context) => {
              const { computedStyles, containerPath, ...rest } = context;
              return {
                ...rest,
                ...(computedStyles === undefined
                  ? {}
                  : { computedStyles: computedStyles.map((entry) => ({ ...entry })) }),
                ...(containerPath === undefined
                  ? {}
                  : { containerPath: containerPath.map((step) => ({ ...step })) }),
              };
            }),
          }
        : {}),
      ...(draft.persistedDrawingContexts.length > 0
        ? {
            drawingContexts: draft.persistedDrawingContexts.map(clonePersistedDrawingContextDraft),
          }
        : {}),
      ...(draft.fileSelectionContexts.length > 0
        ? {
            fileSelectionContexts: draft.fileSelectionContexts.map((context) => ({
              id: context.id,
              threadId: context.threadId,
              createdAt: context.createdAt,
              relativePath: context.relativePath,
              startLine: context.startLine,
              endLine: context.endLine,
              selectedText: context.selectedText,
              ...(context.wholeFile ? { wholeFile: true } : {}),
            })),
          }
        : {}),
      ...(hasModelData
        ? {
            modelSelectionByProvider: compactModelSelectionByProvider(
              draft.modelSelectionByProvider,
            ),
            activeProvider: draft.activeProvider,
            ...(draft.modelPicked ? { modelPicked: true } : {}),
          }
        : {}),
      ...(draft.runtimeMode ? { runtimeMode: draft.runtimeMode } : {}),
      ...(draft.interactionMode ? { interactionMode: draft.interactionMode } : {}),
    };
    persistedDraftsByThreadKey[threadKey] = persistedDraft;
  }
  const persistedDraftThreadsByThreadKey: Record<string, DraftThreadState> = {};
  for (const [threadKey, draftThread] of Object.entries(state.draftThreadsByThreadKey)) {
    if (!keptSessionKeys.has(threadKey)) {
      continue;
    }
    persistedDraftThreadsByThreadKey[threadKey] = draftThread;
  }
  return {
    draftsByThreadKey: persistedDraftsByThreadKey,
    draftThreadsByThreadKey: persistedDraftThreadsByThreadKey,
    logicalProjectDraftThreadKeyByLogicalProjectKey:
      state.logicalProjectDraftThreadKeyByLogicalProjectKey,
    stickyModelSelectionByProvider: compactModelSelectionByProvider(
      state.stickyModelSelectionByProvider,
    ),
    stickyActiveProvider: state.stickyActiveProvider,
  };
}

function normalizeCurrentPersistedComposerDraftStoreState(
  persistedState: unknown,
): PersistedComposerDraftStoreState {
  if (!persistedState || typeof persistedState !== "object") {
    return EMPTY_PERSISTED_DRAFT_STORE_STATE;
  }
  const normalizedPersistedState = persistedState as LegacyPersistedComposerDraftStoreState;
  const { draftThreadsByThreadKey, logicalProjectDraftThreadKeyByLogicalProjectKey } =
    normalizePersistedDraftThreads(
      normalizedPersistedState.draftThreadsByThreadKey ??
        normalizedPersistedState.draftThreadsByThreadId,
      normalizedPersistedState.logicalProjectDraftThreadKeyByLogicalProjectKey ??
        normalizedPersistedState.projectDraftThreadKeyByProjectKey ??
        normalizedPersistedState.projectDraftThreadIdByProjectKey ??
        normalizedPersistedState.projectDraftThreadIdByProjectId,
    );

  // Handle both v3 (modelSelectionByProvider) and v2/legacy formats
  let stickyModelSelectionByProvider: Partial<Record<ProviderInstanceId, ModelSelection>> = {};
  let stickyActiveProvider: ProviderInstanceId | null = null;
  if (
    normalizedPersistedState.stickyModelSelectionByProvider &&
    typeof normalizedPersistedState.stickyModelSelectionByProvider === "object"
  ) {
    stickyModelSelectionByProvider =
      normalizedPersistedState.stickyModelSelectionByProvider as Partial<
        Record<ProviderInstanceId, ModelSelection>
      >;
    stickyActiveProvider = normalizeProviderInstanceId(
      normalizedPersistedState.stickyActiveProvider,
    );
  } else {
    // Legacy migration path
    const stickyModelOptions =
      normalizeProviderModelOptions(normalizedPersistedState.stickyModelOptions) ?? {};
    const normalizedStickyModelSelection = normalizeModelSelection(
      normalizedPersistedState.stickyModelSelection,
      {
        provider: normalizedPersistedState.stickyProvider,
        model: normalizedPersistedState.stickyModel,
        modelOptions: stickyModelOptions,
      },
    );
    const nextStickyModelOptions = legacyMergeModelSelectionIntoProviderModelOptions(
      normalizedStickyModelSelection,
      stickyModelOptions,
    );
    const stickyModelSelection = legacySyncModelSelectionOptions(
      normalizedStickyModelSelection,
      nextStickyModelOptions,
    );
    stickyModelSelectionByProvider = legacyToModelSelectionByProvider(
      stickyModelSelection,
      nextStickyModelOptions,
    );
    stickyActiveProvider = normalizeProviderInstanceId(normalizedPersistedState.stickyProvider);
  }

  return {
    draftsByThreadKey: normalizePersistedDraftsByThreadId(
      normalizedPersistedState.draftsByThreadKey ?? normalizedPersistedState.draftsByThreadId,
      draftThreadsByThreadKey,
    ),
    draftThreadsByThreadKey,
    logicalProjectDraftThreadKeyByLogicalProjectKey,
    stickyModelSelectionByProvider: compactModelSelectionByProvider(stickyModelSelectionByProvider),
    stickyActiveProvider,
  };
}

function readPersistedAttachmentIdsFromStorage(threadKey: string): string[] {
  if (threadKey.length === 0) return [];
  try {
    const current = getLocalStorageItem(COMPOSER_DRAFT_STORAGE_KEY, Schema.Unknown);
    const isLegacy = current === null;
    const raw = isLegacy
      ? LEGACY_COMPOSER_DRAFT_STORAGE_KEYS.map((key) =>
          getLocalStorageItem(key, Schema.Unknown),
        ).find((value) => value !== null)
      : current;
    if (!raw || typeof raw !== "object") return [];
    const { version, state } = raw as { version?: unknown; state?: unknown };
    if (typeof version !== "number" || !state || typeof state !== "object") return [];
    if (isLegacy) {
      const migrated =
        version === COMPOSER_DRAFT_STORAGE_VERSION
          ? normalizeCurrentPersistedComposerDraftStoreState(state)
          : migratePersistedComposerDraftStoreState(state);
      return (migrated.draftsByThreadKey[threadKey]?.attachments ?? []).map((a) => a.id);
    }
    if (version !== COMPOSER_DRAFT_STORAGE_VERSION) return [];
    const drafts = (state as { draftsByThreadKey?: Record<string, { attachments?: unknown }> })
      .draftsByThreadKey;
    const list = drafts && typeof drafts === "object" ? drafts[threadKey]?.attachments : null;
    return Array.isArray(list)
      ? list.flatMap((entry) => {
          const normalized = normalizePersistedAttachment(entry);
          return normalized ? [normalized.id] : [];
        })
      : [];
  } catch {
    return [];
  }
}

function readPersistedDrawingIdsFromStorage(threadKey: string): string[] {
  if (threadKey.length === 0) return [];
  try {
    const current = getLocalStorageItem(COMPOSER_DRAFT_STORAGE_KEY, Schema.Unknown);
    if (!current || typeof current !== "object") return [];
    const { version, state } = current as { version?: unknown; state?: unknown };
    if (version !== COMPOSER_DRAFT_STORAGE_VERSION || !state || typeof state !== "object") {
      return [];
    }
    const drafts = (state as { draftsByThreadKey?: Record<string, { drawingContexts?: unknown }> })
      .draftsByThreadKey;
    const list = drafts && typeof drafts === "object" ? drafts[threadKey]?.drawingContexts : null;
    return Array.isArray(list)
      ? list.flatMap((entry) => {
          const normalized = normalizePersistedDrawingContextDraft(entry);
          return normalized ? [normalized.id] : [];
        })
      : [];
  } catch {
    return [];
  }
}

function verifyPersistedDrawingContexts(
  threadKey: string,
  drawings: PersistedDrawingContextDraft[],
  set: (
    partial:
      | ComposerDraftStoreState
      | Partial<ComposerDraftStoreState>
      | ((
          state: ComposerDraftStoreState,
        ) => ComposerDraftStoreState | Partial<ComposerDraftStoreState>),
    replace?: false,
  ) => void,
): void {
  try {
    composerDebouncedStorage.flush();
  } catch {
    // Keep previously saved metadata on write failure; new drawings mark unsaved.
  }
  let persistedIdSet = new Set<string>();
  try {
    persistedIdSet = new Set(readPersistedDrawingIdsFromStorage(threadKey));
  } catch {
    persistedIdSet = new Set();
  }
  set((state) => {
    const current = state.draftsByThreadKey[threadKey];
    if (!current) return state;
    const activeIdSet = new Set<string>([
      ...current.drawingContexts.map((drawing) => drawing.id),
      ...current.hydratingDrawingContextIds,
      ...current.failedHydrationDrawingContextIds,
    ]);
    const persistedDrawingContexts = drawings.filter(
      (drawing) => activeIdSet.has(drawing.id) && persistedIdSet.has(drawing.id),
    );
    const nonPersistedDrawingContextIds = current.drawingContexts
      .map((drawing) => drawing.id)
      .filter((drawingId) => !persistedIdSet.has(drawingId));
    const nextDraft: ComposerThreadDraftState = {
      ...current,
      persistedDrawingContexts,
      nonPersistedDrawingContextIds,
    };
    const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
    if (shouldRemoveDraft(nextDraft)) {
      delete nextDraftsByThreadKey[threadKey];
    } else {
      nextDraftsByThreadKey[threadKey] = nextDraft;
    }
    return { draftsByThreadKey: nextDraftsByThreadKey };
  });
}

function verifyPersistedAttachments(
  threadKey: string,
  attachments: PersistedComposerAttachment[],
  set: (
    partial:
      | ComposerDraftStoreState
      | Partial<ComposerDraftStoreState>
      | ((
          state: ComposerDraftStoreState,
        ) => ComposerDraftStoreState | Partial<ComposerDraftStoreState>),
    replace?: false,
  ) => void,
): void {
  try {
    composerDebouncedStorage.flush();
  } catch {
    // A write that failed (storage full) left storage as it was: what it
    // still holds stays saved, and only the attachments new to this write go
    // unsaved. Reading nothing here would drop every saved attachment from
    // the next write too.
  }
  let persistedIdSet = new Set<string>();
  try {
    persistedIdSet = new Set(readPersistedAttachmentIdsFromStorage(threadKey));
  } catch {
    persistedIdSet = new Set();
  }
  set((state) => {
    const current = state.draftsByThreadKey[threadKey];
    if (!current) {
      return state;
    }
    const activeIdSet = new Set<string>([
      ...current.attachments.map((attachment) => attachment.id),
      ...current.hydratingAttachmentIds,
      ...current.failedHydrationAttachmentIds,
    ]);
    const persistedAttachments = attachments.filter(
      (attachment) => activeIdSet.has(attachment.id) && persistedIdSet.has(attachment.id),
    );
    const nonPersistedAttachmentIds = current.attachments
      .map((attachment) => attachment.id)
      .filter((attachmentId) => !persistedIdSet.has(attachmentId));
    const nextDraft: ComposerThreadDraftState = {
      ...current,
      persistedAttachments,
      nonPersistedAttachmentIds,
    };
    const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
    if (shouldRemoveDraft(nextDraft)) {
      delete nextDraftsByThreadKey[threadKey];
    } else {
      nextDraftsByThreadKey[threadKey] = nextDraft;
    }
    return { draftsByThreadKey: nextDraftsByThreadKey };
  });
}

/**
 * Wraps a `File` in a live `ComposerAttachment`, minting an object URL for
 * images unless the caller already has a preview URL (e.g. a legacy data URL).
 */
export function composerAttachmentFromFile(input: {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly file: File;
  readonly previewUrl?: string;
}): ComposerAttachment {
  if (input.mimeType.startsWith("image/")) {
    return {
      type: "image",
      id: input.id,
      name: input.name,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      previewUrl: input.previewUrl ?? URL.createObjectURL(input.file),
      file: input.file,
    } satisfies ComposerImageAttachment;
  }

  const fileType = resolveFileAttachmentType({
    mimeType: input.mimeType,
    fileName: input.name,
  });
  return {
    type: "file",
    kind: fileType.kind,
    id: input.id,
    name: input.name,
    mimeType: input.mimeType,
    sizeBytes: input.sizeBytes,
    file: input.file,
  } satisfies ComposerFileAttachment;
}

export function hydratePersistedComposerAttachment(
  attachment: PersistedComposerAttachment,
): File | null {
  if (typeof attachment.dataUrl !== "string") {
    return null;
  }
  const commaIndex = attachment.dataUrl.indexOf(",");
  const header = commaIndex === -1 ? attachment.dataUrl : attachment.dataUrl.slice(0, commaIndex);
  const payload = commaIndex === -1 ? "" : attachment.dataUrl.slice(commaIndex + 1);
  if (payload.length === 0) {
    // An empty file saves as `data:<type>;base64,` and comes back as one; anything
    // else without a payload is broken.
    return commaIndex !== -1 && attachment.sizeBytes === 0 && header.startsWith("data:")
      ? new File([], attachment.name, { type: attachment.mimeType })
      : null;
  }
  try {
    const isBase64 = header.includes(";base64");
    if (!isBase64) {
      const decodedText = decodeURIComponent(payload);
      const inferredMimeType =
        header.startsWith("data:") && header.includes(";")
          ? header.slice("data:".length, header.indexOf(";"))
          : attachment.mimeType;
      return new File([decodedText], attachment.name, {
        type: inferredMimeType || attachment.mimeType,
      });
    }
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return new File([bytes], attachment.name, { type: attachment.mimeType });
  } catch {
    return null;
  }
}

/**
 * Rebuilds live composer attachments from legacy inline data URLs.
 * IndexedDB-backed entries (which omit `dataUrl`) hydrate asynchronously via
 * `ensureDraftAttachmentsHydrated` / stash blob loading.
 */
export function hydrateAttachmentsFromPersisted(
  attachments: ReadonlyArray<PersistedComposerAttachment>,
): ComposerAttachment[] {
  return attachments.flatMap((attachment): ComposerAttachment[] => {
    const file = hydratePersistedComposerAttachment(attachment);
    if (!file) return [];
    return [
      composerAttachmentFromFile({
        id: attachment.id,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        file,
        ...(typeof attachment.dataUrl === "string" ? { previewUrl: attachment.dataUrl } : {}),
      }),
    ];
  });
}

function toHydratedThreadDraft(
  persistedDraft: PersistedComposerThreadDraftState,
): ComposerThreadDraftState {
  // The persisted draft is already in v3 shape (migration handles older formats)
  const modelSelectionByProvider: Partial<Record<ProviderInstanceId, ModelSelection>> =
    persistedDraft.modelSelectionByProvider ?? {};
  const activeProvider = normalizeProviderInstanceId(persistedDraft.activeProvider) ?? null;
  const legacyAttachments = persistedDraft.attachments.filter(
    (attachment) => typeof attachment.dataUrl === "string",
  );
  const blobBackedIds = persistedDraft.attachments
    .filter((attachment) => typeof attachment.dataUrl !== "string")
    .map((attachment) => attachment.id);

  const persistedDrawingContexts = [...(persistedDraft.drawingContexts ?? [])];
  const hydratingDrawingContextIds = persistedDrawingContexts.map((drawing) => drawing.id);

  const draft: ComposerThreadDraftState = {
    prompt: persistedDraft.prompt,
    ...(persistedDraft.pastedTexts !== undefined
      ? { pastedTexts: [...persistedDraft.pastedTexts] }
      : {}),
    attachments: hydrateAttachmentsFromPersisted(legacyAttachments),
    // Populated asynchronously from IndexedDB (`drawing:<id>`) by `runHydrateDraftAttachments`.
    drawingContexts: [],
    persistedDrawingContexts,
    nonPersistedDrawingContextIds: [],
    hydratingDrawingContextIds,
    failedHydrationDrawingContextIds: [],
    nonPersistedAttachmentIds: [],
    persistedAttachments: [...persistedDraft.attachments],
    hydratingAttachmentIds: blobBackedIds,
    failedHydrationAttachmentIds: [],
    terminalContexts:
      persistedDraft.terminalContexts?.map((context) => ({
        ...context,
        text: "",
      })) ?? [],
    transcriptHighlightContexts:
      persistedDraft.transcriptHighlightContexts?.map((context) => ({ ...context })) ?? [],
    fileSelectionContexts:
      persistedDraft.fileSelectionContexts?.map((context) => ({ ...context })) ?? [],
    pickedElementContexts:
      persistedDraft.pickedElementContexts?.flatMap((context) => {
        const normalized = normalizePickedElementContextDraft({
          ...context,
          styleChanges: context.styleChanges.map((change) => ({ ...change })),
        });
        return normalized === null ? [] : [normalized];
      }) ?? [],
    modelSelectionByProvider,
    activeProvider,
    ...(persistedDraft.modelPicked === true ? { modelPicked: true as const } : {}),
    runtimeMode: persistedDraft.runtimeMode ?? null,
    interactionMode: persistedDraft.interactionMode ?? null,
  };
  if (persistedDraft.send) {
    draft.send = persistedDraft.send;
    draft.submitted = submittedContent(draft);
  }
  return draft;
}

function toHydratedDraftThreadState(
  persistedDraftThread: PersistedDraftThreadState,
): DraftThreadState {
  return {
    threadId: persistedDraftThread.threadId,
    environmentId: persistedDraftThread.environmentId as EnvironmentId,
    projectId: persistedDraftThread.projectId,
    logicalProjectKey:
      persistedDraftThread.logicalProjectKey ??
      projectDraftKey(
        scopeProjectRef(
          persistedDraftThread.environmentId as EnvironmentId,
          persistedDraftThread.projectId,
        ),
      ),
    createdAt: persistedDraftThread.createdAt,
    runtimeMode: persistedDraftThread.runtimeMode,
    interactionMode: persistedDraftThread.interactionMode,
    branch: persistedDraftThread.branch,
    ...(persistedDraftThread.branchFromSetting === true && persistedDraftThread.branch !== null
      ? { branchFromSetting: true as const }
      : {}),
    worktreePath: persistedDraftThread.worktreePath,
    ...(persistedDraftThread.existingWorktree === true && persistedDraftThread.worktreePath !== null
      ? { existingWorktree: true as const }
      : {}),
    envMode: persistedDraftThread.envMode,
    ...(persistedDraftThread.room !== undefined ? { room: persistedDraftThread.room } : {}),
    promotedTo: persistedDraftThread.promotedTo
      ? scopeThreadRef(
          persistedDraftThread.promotedTo.environmentId as EnvironmentId,
          persistedDraftThread.promotedTo.threadId as ThreadId,
        )
      : null,
  };
}

// Declared before `composerDraftStore` because Zustand invokes
// `onRehydrateStorage` synchronously inside `create(...)` for localStorage.
const hydrationInFlightByThreadKey = new Map<string, Promise<void>>();
let postRehydratePromise: Promise<void> = Promise.resolve();

const composerDraftStore = create<ComposerDraftStoreState>()(
  persist(
    (setBase, get) => {
      const set = setBase;

      /**
       * Empties the composer's content for a target. Sending clears
       * everything; stashing keeps drawings, and when given a `snapshot`,
       * removes only the captured prompt, attachments, and chips so edits made
       * while saving blobs stay intact.
       */
      const clearDraftContent = (
        threadRef: ComposerThreadTarget,
        options: {
          includeDrawingContexts: boolean;
          send?: DraftSend;
          snapshot?: StashableComposerSnapshot;
        },
      ): void => {
        const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
        if (threadKey.length === 0) return;
        const { snapshot } = options;
        let removedBlobKeys: string[] = [];
        set((state) => {
          const current = state.draftsByThreadKey[threadKey];
          if (!current) return state;
          const removedAttIds = snapshot ? new Set(snapshot.attachmentIds) : null;
          if (removedAttIds) {
            for (const att of current.attachments) {
              if (removedAttIds.has(att.id)) revokeObjectPreviewUrl(att.previewUrl);
            }
            removedBlobKeys = Array.from(removedAttIds, draftAttachmentBlobKey);
          } else {
            removedBlobKeys = collectDraftAttachmentBlobKeys(current);
          }
          const keepById = <T extends { id: string }>(
            items: ReadonlyArray<T>,
            dropIds?: ReadonlyArray<string>,
          ): T[] => {
            if (!dropIds) return [];
            const drop = new Set(dropIds);
            return items.filter((item) => !drop.has(item.id));
          };
          const { pastedTexts, send: _send, submitted: _submitted, ...rest } = current;
          const promptStays = snapshot !== undefined && current.prompt !== snapshot.prompt;
          const nextDraft: ComposerThreadDraftState = {
            ...rest,
            prompt: promptStays ? current.prompt : "",
            ...(promptStays && pastedTexts !== undefined ? { pastedTexts } : {}),
            attachments: removedAttIds
              ? current.attachments.filter((a) => !removedAttIds.has(a.id))
              : [],
            nonPersistedAttachmentIds: removedAttIds
              ? current.nonPersistedAttachmentIds.filter((id) => !removedAttIds.has(id))
              : [],
            persistedAttachments: removedAttIds
              ? current.persistedAttachments.filter((a) => !removedAttIds.has(a.id))
              : [],
            hydratingAttachmentIds: removedAttIds
              ? current.hydratingAttachmentIds.filter((id) => !removedAttIds.has(id))
              : [],
            failedHydrationAttachmentIds: removedAttIds
              ? current.failedHydrationAttachmentIds.filter((id) => !removedAttIds.has(id))
              : [],
            terminalContexts: keepById(current.terminalContexts, snapshot?.terminalContextIds),
            transcriptHighlightContexts: keepById(
              current.transcriptHighlightContexts,
              snapshot?.transcriptHighlightContextIds,
            ),
            fileSelectionContexts: keepById(
              current.fileSelectionContexts,
              snapshot?.fileSelectionContextIds,
            ),
            pickedElementContexts: keepById(
              current.pickedElementContexts,
              snapshot?.pickedElementContextIds,
            ),
            ...(options.includeDrawingContexts
              ? {
                  drawingContexts: [],
                  persistedDrawingContexts: [],
                  nonPersistedDrawingContextIds: [],
                  hydratingDrawingContextIds: [],
                  failedHydrationDrawingContextIds: [],
                }
              : {}),
          };
          const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
          if (options.send) {
            nextDraftsByThreadKey[sendingKey(options.send)] = {
              ...current,
              send: options.send,
              submitted: submittedContent(current),
            };
            removedBlobKeys = [];
          }
          if (shouldRemoveDraft(nextDraft)) {
            delete nextDraftsByThreadKey[threadKey];
          } else {
            nextDraftsByThreadKey[threadKey] = nextDraft;
          }
          return { draftsByThreadKey: nextDraftsByThreadKey };
        });
        if (removedBlobKeys.length > 0) {
          deleteAttachmentBlobs(removedBlobKeys);
        }
      };

      return {
        draftsByThreadKey: {},
        draftThreadsByThreadKey: {},
        logicalProjectDraftThreadKeyByLogicalProjectKey: {},
        stickyModelSelectionByProvider: {},
        stickyActiveProvider: null,
        getComposerDraft: (target) => getComposerDraftState(get(), target),
        getDraftThreadByLogicalProjectKey: (logicalProjectKey) => {
          return get().getDraftSessionByLogicalProjectKey(logicalProjectKey);
        },
        getDraftSessionByLogicalProjectKey: (logicalProjectKey) => {
          const normalizedLogicalProjectKey = logicalProjectDraftKey(logicalProjectKey);
          if (normalizedLogicalProjectKey.length === 0) {
            return null;
          }
          const draftId =
            get().logicalProjectDraftThreadKeyByLogicalProjectKey[normalizedLogicalProjectKey];
          if (!draftId) {
            return null;
          }
          const draftThread = get().draftThreadsByThreadKey[draftId];
          if (!draftThread || isDraftThreadPromoting(draftThread)) {
            return null;
          }
          return toProjectDraftSession(DraftId.make(draftId), draftThread);
        },
        getDraftThreadByProjectRef: (projectRef) => {
          return get().getDraftSessionByProjectRef(projectRef);
        },
        getDraftSessionByProjectRef: (projectRef) => {
          const state = get();
          // Mapped drafts win: a project can also own older unmapped drafts
          // (invested ones left behind by a remap), but "the" draft for a
          // project is the one new-thread flows currently target.
          for (const draftId of Object.values(
            state.logicalProjectDraftThreadKeyByLogicalProjectKey,
          )) {
            const mappedDraftThread = state.draftThreadsByThreadKey[draftId];
            if (!mappedDraftThread || isDraftThreadPromoting(mappedDraftThread)) {
              continue;
            }
            if (
              mappedDraftThread.projectId === projectRef.projectId &&
              mappedDraftThread.environmentId === projectRef.environmentId
            ) {
              return toProjectDraftSession(DraftId.make(draftId), mappedDraftThread);
            }
          }
          for (const [draftId, draftThread] of Object.entries(state.draftThreadsByThreadKey)) {
            if (isDraftThreadPromoting(draftThread)) {
              continue;
            }
            if (
              draftThread.projectId === projectRef.projectId &&
              draftThread.environmentId === projectRef.environmentId
            ) {
              return toProjectDraftSession(DraftId.make(draftId), draftThread);
            }
          }
          return null;
        },
        adoptDraftSessionForLogicalProjectKey: (projectRef, logicalProjectKey) => {
          const normalizedLogicalProjectKey = logicalProjectDraftKey(logicalProjectKey);
          if (normalizedLogicalProjectKey.length === 0) {
            return null;
          }
          if (get().getDraftSessionByLogicalProjectKey(normalizedLogicalProjectKey)) {
            return null;
          }
          const candidate = get().getDraftSessionByProjectRef(projectRef);
          if (!candidate || candidate.logicalProjectKey === normalizedLogicalProjectKey) {
            return null;
          }

          set((state) => {
            const draftThread = state.draftThreadsByThreadKey[candidate.draftId];
            if (!draftThread) {
              return state;
            }
            const nextLogicalProjectDraftThreadKeyByLogicalProjectKey: Record<string, string> = {};
            for (const [key, threadKey] of Object.entries(
              state.logicalProjectDraftThreadKeyByLogicalProjectKey,
            )) {
              // Drop the placeholder keys this draft used to answer to so the
              // draft is reachable only through its real identity.
              if (threadKey !== candidate.draftId) {
                nextLogicalProjectDraftThreadKeyByLogicalProjectKey[key] = threadKey;
              }
            }
            nextLogicalProjectDraftThreadKeyByLogicalProjectKey[normalizedLogicalProjectKey] =
              candidate.draftId;
            return {
              draftThreadsByThreadKey: {
                ...state.draftThreadsByThreadKey,
                [candidate.draftId]: {
                  ...draftThread,
                  logicalProjectKey: normalizedLogicalProjectKey,
                },
              },
              logicalProjectDraftThreadKeyByLogicalProjectKey:
                nextLogicalProjectDraftThreadKeyByLogicalProjectKey,
            };
          });

          return get().getDraftSessionByLogicalProjectKey(normalizedLogicalProjectKey);
        },
        getDraftSession: (draftId) => get().draftThreadsByThreadKey[draftId] ?? null,
        getDraftSessionByRef: (threadRef) => {
          for (const draftSession of Object.values(get().draftThreadsByThreadKey)) {
            if (
              draftSession.environmentId === threadRef.environmentId &&
              draftSession.threadId === threadRef.threadId
            ) {
              return draftSession;
            }
          }
          return null;
        },
        getDraftThread: (threadRef) => {
          if (typeof threadRef === "string") {
            return get().getDraftSession(DraftId.make(threadRef));
          }
          return get().getDraftSessionByRef(threadRef);
        },
        getDraftThreadByRef: (threadRef) => {
          return get().getDraftSessionByRef(threadRef);
        },
        listDraftThreadKeys: () =>
          Object.values(get().draftThreadsByThreadKey).map((draftThread) =>
            scopedThreadKey(scopeThreadRef(draftThread.environmentId, draftThread.threadId)),
          ),
        hasDraftThreadsInEnvironment: (environmentId) =>
          Object.values(get().draftThreadsByThreadKey).some(
            (draftThread) => draftThread.environmentId === environmentId,
          ),
        setLogicalProjectDraftThreadId: (logicalProjectKey, projectRef, draftId, options) => {
          const normalizedLogicalProjectKey = logicalProjectDraftKey(logicalProjectKey);
          if (normalizedLogicalProjectKey.length === 0 || draftId.length === 0) {
            return;
          }
          set((state) => {
            const existingThread = state.draftThreadsByThreadKey[draftId];
            const previousThreadKeyForLogicalProject =
              state.logicalProjectDraftThreadKeyByLogicalProjectKey[normalizedLogicalProjectKey];
            const nextDraftThread = createDraftThreadState(
              projectRef,
              options?.threadId ?? existingThread?.threadId ?? ThreadId.make(draftId),
              normalizedLogicalProjectKey,
              existingThread,
              options,
            );
            const hasSameLogicalMapping = previousThreadKeyForLogicalProject === draftId;
            if (hasSameLogicalMapping && draftThreadsEqual(existingThread, nextDraftThread)) {
              return state;
            }
            const nextLogicalProjectDraftThreadKeyByLogicalProjectKey: Record<string, string> = {
              ...state.logicalProjectDraftThreadKeyByLogicalProjectKey,
              [normalizedLogicalProjectKey]: draftId,
            };
            const nextDraftThreadsByThreadKey: Record<string, DraftThreadState> = {
              ...state.draftThreadsByThreadKey,
              [draftId]: nextDraftThread,
            };
            let nextDraftsByThreadKey = state.draftsByThreadKey;
            const previousDraftThread =
              previousThreadKeyForLogicalProject === undefined
                ? undefined
                : nextDraftThreadsByThreadKey[previousThreadKeyForLogicalProject];
            // A remap only garbage-collects the previous draft when the user
            // never invested content in it. A draft with typed text or
            // attachments stays alive unmapped — the sidebar draft rows list
            // every such session, so "new thread" can mint a fresh draft
            // without destroying the one the user walked away from.
            if (
              previousThreadKeyForLogicalProject &&
              previousThreadKeyForLogicalProject !== draftId &&
              !isComposerThreadKeyInUse(
                nextLogicalProjectDraftThreadKeyByLogicalProjectKey,
                previousThreadKeyForLogicalProject,
              ) &&
              !isDraftThreadPromoting(previousDraftThread) &&
              !composerDraftHasUserContent(
                state.draftsByThreadKey[previousThreadKeyForLogicalProject],
              )
            ) {
              delete nextDraftThreadsByThreadKey[previousThreadKeyForLogicalProject];
              if (state.draftsByThreadKey[previousThreadKeyForLogicalProject] !== undefined) {
                nextDraftsByThreadKey = { ...state.draftsByThreadKey };
                delete nextDraftsByThreadKey[previousThreadKeyForLogicalProject];
              }
            }
            return {
              draftsByThreadKey: nextDraftsByThreadKey,
              draftThreadsByThreadKey: nextDraftThreadsByThreadKey,
              logicalProjectDraftThreadKeyByLogicalProjectKey:
                nextLogicalProjectDraftThreadKeyByLogicalProjectKey,
            };
          });
        },
        setProjectDraftThreadId: (projectRef, draftId, options) => {
          get().setLogicalProjectDraftThreadId(
            projectDraftKey(projectRef),
            projectRef,
            draftId,
            options,
          );
        },
        setDraftThreadContext: (threadRef, options) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const existing = state.draftThreadsByThreadKey[threadKey];
            if (!existing) {
              return state;
            }
            const nextProjectRef = options.projectRef ?? {
              environmentId: existing.environmentId,
              projectId: existing.projectId,
            };
            if (
              nextProjectRef.projectId.length === 0 ||
              nextProjectRef.environmentId.length === 0
            ) {
              return state;
            }
            const projectChanged =
              nextProjectRef.environmentId !== existing.environmentId ||
              nextProjectRef.projectId !== existing.projectId;
            const nextWorktreePath =
              options.worktreePath === undefined
                ? projectChanged
                  ? null
                  : existing.worktreePath
                : (options.worktreePath ?? null);
            const clearedWorktreePath =
              options.worktreePath === null && existing.worktreePath !== null;
            const nextBranch =
              options.branch === undefined
                ? projectChanged
                  ? null
                  : existing.branch
                : (options.branch ?? null);
            const nextBranchFromSetting =
              nextBranch !== null &&
              (options.branch === undefined
                ? existing.branchFromSetting === true
                : options.branchFromSetting === true);
            const nextDraftThread: DraftThreadState = {
              threadId: existing.threadId,
              environmentId: nextProjectRef.environmentId,
              projectId: nextProjectRef.projectId,
              logicalProjectKey: options.logicalProjectKey ?? existing.logicalProjectKey,
              createdAt:
                options.createdAt === undefined
                  ? existing.createdAt
                  : options.createdAt || existing.createdAt,
              runtimeMode: options.runtimeMode ?? existing.runtimeMode,
              interactionMode: options.interactionMode ?? existing.interactionMode,
              branch: nextBranch,
              ...(nextBranchFromSetting ? { branchFromSetting: true as const } : {}),
              worktreePath: nextWorktreePath,
              ...(keepsExistingWorktree({
                nextWorktreePath,
                requested: options,
                previous: projectChanged ? undefined : existing,
              })
                ? { existingWorktree: true as const }
                : {}),
              envMode:
                options.envMode ??
                (nextWorktreePath
                  ? "worktree"
                  : // Switching a draft out of a concrete worktree back to the
                    // project root lands in local mode unless the caller asked
                    // for a new worktree.
                    projectChanged || clearedWorktreePath
                    ? "local"
                    : (existing.envMode ?? "local")),
              ...(existing.room !== undefined && !projectChanged ? { room: existing.room } : {}),
              promotedTo: existing.promotedTo ?? null,
            };
            const isUnchanged =
              nextDraftThread.environmentId === existing.environmentId &&
              nextDraftThread.projectId === existing.projectId &&
              nextDraftThread.logicalProjectKey === existing.logicalProjectKey &&
              nextDraftThread.createdAt === existing.createdAt &&
              nextDraftThread.runtimeMode === existing.runtimeMode &&
              nextDraftThread.interactionMode === existing.interactionMode &&
              nextDraftThread.branch === existing.branch &&
              nextDraftThread.branchFromSetting === existing.branchFromSetting &&
              nextDraftThread.worktreePath === existing.worktreePath &&
              nextDraftThread.existingWorktree === existing.existingWorktree &&
              nextDraftThread.envMode === existing.envMode &&
              nextDraftThread.room === existing.room &&
              scopedThreadRefsEqual(nextDraftThread.promotedTo, existing.promotedTo);
            if (isUnchanged) {
              return state;
            }
            return {
              draftThreadsByThreadKey: {
                ...state.draftThreadsByThreadKey,
                [threadKey]: nextDraftThread,
              },
            };
          });
        },
        clearProjectDraftThreadId: (projectRef) => {
          set((state) => {
            // A project can own several sessions (invested drafts survive
            // remaps unmapped), so project removal must sweep them all — a
            // leftover would render a sidebar draft row for a project that no
            // longer exists.
            const matchingThreadKeys = Object.entries(state.draftThreadsByThreadKey)
              .filter(
                ([, draftThread]) =>
                  draftThread.projectId === projectRef.projectId &&
                  draftThread.environmentId === projectRef.environmentId,
              )
              .map(([threadKey]) => threadKey);
            if (matchingThreadKeys.length === 0) {
              return state;
            }
            let nextState: Pick<
              ComposerDraftStoreState,
              | "draftThreadsByThreadKey"
              | "draftsByThreadKey"
              | "logicalProjectDraftThreadKeyByLogicalProjectKey"
            > = {
              draftsByThreadKey: state.draftsByThreadKey,
              draftThreadsByThreadKey: state.draftThreadsByThreadKey,
              logicalProjectDraftThreadKeyByLogicalProjectKey:
                state.logicalProjectDraftThreadKeyByLogicalProjectKey,
            };
            for (const threadKey of matchingThreadKeys) {
              nextState = removeDraftThreadReferences(nextState, threadKey);
            }
            return nextState;
          });
        },
        clearProjectDraftThreadById: (projectRef, threadRef) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const draftThread = state.draftThreadsByThreadKey[threadKey];
            if (
              !draftThread ||
              draftThread.projectId !== projectRef.projectId ||
              draftThread.environmentId !== projectRef.environmentId
            ) {
              return state;
            }
            return removeDraftThreadReferences(state, threadKey);
          });
        },
        setDraftRoom: (threadRef, room) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey) {
            return;
          }
          set((state) => {
            const existing = state.draftThreadsByThreadKey[threadKey];
            if (!existing || isDraftThreadPromoting(existing)) {
              return state;
            }
            const { room: _previous, ...rest } = existing;
            const next: DraftThreadState =
              room === null || (room.agents.length === 0 && room.agentRole === undefined)
                ? rest
                : { ...rest, room };
            return {
              draftThreadsByThreadKey: { ...state.draftThreadsByThreadKey, [threadKey]: next },
            };
          });
        },
        setDraftMainModelAndRoom: (threadRef, modelSelection, room) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey) {
            return;
          }
          const normalized = normalizeModelSelection(modelSelection);
          if (!normalized) {
            return;
          }
          set((state) => {
            const existingThread = state.draftThreadsByThreadKey[threadKey];
            if (!existingThread || isDraftThreadPromoting(existingThread)) {
              return state;
            }
            const baseDraft = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const nextDraft: ComposerThreadDraftState = {
              ...baseDraft,
              modelSelectionByProvider: {
                ...baseDraft.modelSelectionByProvider,
                [normalized.instanceId]: normalized as ModelSelection,
              },
              activeProvider: normalized.instanceId,
              modelPicked: true,
            };
            const { room: _previous, ...restThread } = existingThread;
            const nextThread: DraftThreadState =
              room === null || (room.agents.length === 0 && room.agentRole === undefined)
                ? restThread
                : { ...restThread, room };
            return {
              draftsByThreadKey: withComposerDraft(state, threadKey, nextDraft),
              draftThreadsByThreadKey: {
                ...state.draftThreadsByThreadKey,
                [threadKey]: nextThread,
              },
            };
          });
        },
        markDraftThreadPromoting: (threadRef, promotedTo) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey) {
            return;
          }
          set((state) => {
            const existing = state.draftThreadsByThreadKey[threadKey];
            if (!existing) {
              return state;
            }
            const nextPromotedTo =
              promotedTo ?? scopeThreadRef(existing.environmentId, existing.threadId);
            if (scopedThreadRefsEqual(existing.promotedTo, nextPromotedTo)) {
              return state;
            }
            return {
              draftThreadsByThreadKey: {
                ...state.draftThreadsByThreadKey,
                [threadKey]: {
                  ...existing,
                  promotedTo: nextPromotedTo,
                },
              },
            };
          });
        },
        finalizePromotedDraftThread: (threadRef) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const existing = state.draftThreadsByThreadKey[threadKey];
            if (!isDraftThreadPromoting(existing)) {
              return state;
            }
            const content = state.draftsByThreadKey[threadKey];
            if (existing?.promotedTo && content && composerDraftHasUserContent(content)) {
              const { [threadKey]: _draft, ...rest } = state.draftsByThreadKey;
              rest[scopedThreadKey(existing.promotedTo)] = content;
              return removeDraftThreadReferences({ ...state, draftsByThreadKey: rest }, threadKey);
            }
            return removeDraftThreadReferences(state, threadKey);
          });
        },
        clearDraftThread: (threadRef) => {
          if (typeof threadRef !== "string") {
            for (const draft of Object.values(get().draftsByThreadKey)) {
              if (draft.send?.threadKey === scopedThreadKey(threadRef))
                finishDraftSend(draft.send, "accepted");
            }
          }
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const hasDraftThread = state.draftThreadsByThreadKey[threadKey] !== undefined;
            const hasLogicalProjectMapping = Object.values(
              state.logicalProjectDraftThreadKeyByLogicalProjectKey,
            ).includes(threadKey);
            const hasComposerDraft = state.draftsByThreadKey[threadKey] !== undefined;
            if (!hasDraftThread && !hasLogicalProjectMapping && !hasComposerDraft) {
              return state;
            }
            return removeDraftThreadReferences(state, threadKey);
          });
        },
        setStickyModelSelection: (modelSelection) => {
          const normalized = normalizeModelSelection(modelSelection);
          set((state) => {
            if (!normalized) {
              return state;
            }
            const nextMap: Partial<Record<ProviderInstanceId, ModelSelection>> = {
              ...state.stickyModelSelectionByProvider,
              [normalized.instanceId]: withKeptOptions(
                normalized,
                state.stickyModelSelectionByProvider[normalized.instanceId],
              ),
            };
            if (Equal.equals(state.stickyModelSelectionByProvider, nextMap)) {
              return state.stickyActiveProvider === normalized.instanceId
                ? state
                : { stickyActiveProvider: normalized.instanceId };
            }
            return {
              stickyModelSelectionByProvider: nextMap,
              stickyActiveProvider: normalized.instanceId,
            };
          });
        },
        applyStickyState: (threadRef) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const base = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const nextDraft = withStickyModel(base, state);
            if (nextDraft === null || nextDraft === base) {
              return state;
            }
            return { draftsByThreadKey: withComposerDraft(state, threadKey, nextDraft) };
          });
        },
        applyNewThreadDefaults: (threadRef, defaults, options) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const base = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            let nextDraft = base;
            if (options?.keepModel !== true) {
              // With the computer's settings known, the model starts from the
              // last-used picks alone: any other selection the draft holds can
              // only be an earlier default, which must not outlive its setting
              // (its reasoning would come back with a later pick). Without
              // them, last used is laid over the draft as before.
              const { modelPicked: _picked, ...unpicked } = base;
              const start =
                defaults === null
                  ? unpicked
                  : { ...unpicked, modelSelectionByProvider: {}, activeProvider: null };
              nextDraft = withStickyModel(start, state) ?? start;
              const selection = normalizeModelSelection(defaults?.modelSelection ?? null);
              if (selection) {
                // Written whole: a default without reasoning means the model's
                // own, never the reasoning a last-used pick had.
                nextDraft = {
                  ...nextDraft,
                  modelSelectionByProvider: {
                    ...nextDraft.modelSelectionByProvider,
                    [selection.instanceId]: selection,
                  },
                  activeProvider: selection.instanceId,
                };
              }
            }
            const applyRuntimeMode =
              defaults !== null &&
              options?.keepRuntimeMode !== true &&
              defaults.runtimeMode !== undefined;
            const applyInteractionMode =
              defaults !== null &&
              options?.keepInteractionMode !== true &&
              defaults.interactionMode !== undefined;
            if (applyRuntimeMode && nextDraft.runtimeMode !== null) {
              nextDraft = { ...nextDraft, runtimeMode: null };
            }
            if (applyInteractionMode && nextDraft.interactionMode !== null) {
              nextDraft = { ...nextDraft, interactionMode: null };
            }
            const draftsChanged =
              !Equal.equals(base.modelSelectionByProvider, nextDraft.modelSelectionByProvider) ||
              base.activeProvider !== nextDraft.activeProvider ||
              base.modelPicked !== nextDraft.modelPicked ||
              base.runtimeMode !== nextDraft.runtimeMode ||
              base.interactionMode !== nextDraft.interactionMode;

            // "New thread" starts with the computer's room, mode and access:
            // draft setup follows the computer's settings unless kept.
            const thread = state.draftThreadsByThreadKey[threadKey];
            let nextThread = thread;
            if (defaults !== null && thread && !isDraftThreadPromoting(thread)) {
              const { room: _previous, ...rest } = thread;
              nextThread = {
                ...rest,
                ...(applyRuntimeMode && defaults.runtimeMode !== undefined
                  ? { runtimeMode: defaults.runtimeMode }
                  : {}),
                ...(applyInteractionMode && defaults.interactionMode !== undefined
                  ? { interactionMode: defaults.interactionMode }
                  : {}),
                ...(defaults.room !== null && defaults.room.agents.length > 0
                  ? { room: defaults.room }
                  : {}),
              };
            }
            const threadChanged = nextThread !== thread && !Equal.equals(nextThread, thread);

            if (!draftsChanged && !threadChanged) {
              return state;
            }
            return {
              ...(draftsChanged
                ? { draftsByThreadKey: withComposerDraft(state, threadKey, nextDraft) }
                : {}),
              ...(threadChanged && nextThread
                ? {
                    draftThreadsByThreadKey: {
                      ...state.draftThreadsByThreadKey,
                      [threadKey]: nextThread,
                    },
                  }
                : {}),
            };
          });
        },
        setPrompt: (threadRef, prompt, pastes) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const { pastedTexts: earlier = [], ...existing } =
              state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            // An edit keeps them all: the next one may undo it. Text put in the
            // box, or typed into an empty one, keeps those it still holds.
            const edited =
              pastes === undefined &&
              (existing.prompt.trim().length > 0 || prompt.trim().length === 0);
            const pastedTexts = [
              ...new Set([
                ...(edited ? earlier : pastesStillIn(prompt, earlier)),
                ...(pastes ?? []),
              ]),
            ];
            const nextDraft: ComposerThreadDraftState = {
              ...existing,
              prompt,
              ...(pastedTexts.length > 0 ? { pastedTexts } : {}),
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        prefillEmptyPrompt: (threadRef, prompt, pastes) => {
          if (prompt.trim().length === 0) {
            return;
          }
          const state = get();
          const existingPrompt = getComposerDraftState(state, threadRef)?.prompt ?? "";
          if (existingPrompt.trim().length > 0) {
            return;
          }
          state.setPrompt(threadRef, prompt, pastes);
        },
        setTerminalContexts: (threadRef, contexts) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          const threadId = resolveComposerThreadId(get(), threadRef);
          if (!threadKey || !threadId) {
            return;
          }
          const normalizedContexts = normalizeTerminalContextsForThread(threadId, contexts);
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const nextDraft: ComposerThreadDraftState = {
              ...existing,
              terminalContexts: normalizedContexts,
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        setPickedElementContexts: (threadRef, contexts) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          const threadId = resolveComposerThreadId(get(), threadRef);
          if (!threadKey || !threadId) {
            return;
          }
          const normalizedContexts = contexts.flatMap((context) => {
            const normalized = normalizePickedElementContextDraft({ ...context, threadId });
            return normalized === null ? [] : [normalized];
          });
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const nextDraft: ComposerThreadDraftState = {
              ...existing,
              pickedElementContexts: normalizedContexts,
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        setDrawingContexts: (threadRef, contexts) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          const threadId = resolveComposerThreadId(get(), threadRef);
          if (!threadKey || !threadId) {
            return;
          }
          const normalizedContexts = contexts.map((context) => ({ ...context, threadId }));
          const keptIds = new Set(normalizedContexts.map((context) => context.id));
          let removedBlobKeys: string[] = [];
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const preservedHydrationIds = new Set<string>([
              ...existing.hydratingDrawingContextIds,
              ...existing.failedHydrationDrawingContextIds,
            ]);
            const droppedIds = new Set<string>();
            for (const drawing of existing.drawingContexts) {
              if (!keptIds.has(drawing.id)) droppedIds.add(drawing.id);
            }
            for (const drawing of existing.persistedDrawingContexts) {
              if (!keptIds.has(drawing.id) && !preservedHydrationIds.has(drawing.id)) {
                droppedIds.add(drawing.id);
              }
            }
            removedBlobKeys = Array.from(droppedIds, drawingAttachmentBlobKey);
            const nextDraft: ComposerThreadDraftState = {
              ...existing,
              drawingContexts: normalizedContexts,
              persistedDrawingContexts: existing.persistedDrawingContexts.filter(
                (drawing) => keptIds.has(drawing.id) || preservedHydrationIds.has(drawing.id),
              ),
              nonPersistedDrawingContextIds: existing.nonPersistedDrawingContextIds.filter((id) =>
                keptIds.has(id),
              ),
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
          if (removedBlobKeys.length > 0) {
            deleteAttachmentBlobs(removedBlobKeys);
          }
        },
        setTranscriptHighlightContexts: (threadRef, contexts) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          const threadId = resolveComposerThreadId(get(), threadRef);
          if (!threadKey || !threadId) {
            return;
          }
          const normalizedContexts = normalizeTranscriptHighlightContextsForThread(
            threadId,
            contexts,
          );
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const nextDraft: ComposerThreadDraftState = {
              ...existing,
              transcriptHighlightContexts: normalizedContexts,
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        setModelSelection: (threadRef, modelSelection) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          const normalized = normalizeModelSelection(modelSelection);
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey];
            if (!existing && normalized === null) {
              return state;
            }
            const base = existing ?? createEmptyThreadDraft();
            const nextMap = { ...base.modelSelectionByProvider };
            if (normalized) {
              nextMap[normalized.instanceId] = withKeptOptions(
                normalized,
                nextMap[normalized.instanceId],
              );
            }
            const nextActiveProvider = normalized?.instanceId ?? base.activeProvider;
            // Picking a model, even the one already there, makes it the user's.
            const picked = normalized !== null || base.modelPicked === true;
            if (
              Equal.equals(base.modelSelectionByProvider, nextMap) &&
              base.activeProvider === nextActiveProvider &&
              (base.modelPicked === true) === picked
            ) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...base,
              modelSelectionByProvider: nextMap,
              activeProvider: nextActiveProvider,
              ...(picked ? { modelPicked: true } : {}),
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        setModelOptions: (threadRef, modelOptions) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey];
            if (!existing && (!modelOptions || Object.keys(modelOptions).length === 0)) {
              return state;
            }
            const base = existing ?? createEmptyThreadDraft();
            const nextMap = { ...base.modelSelectionByProvider };
            for (const provider of ["codex", "claudeAgent", "cursor", "opencode"] as const) {
              if (!modelOptions || !(provider in modelOptions)) continue;
              const opts = modelOptions[provider];
              const driverKind = ProviderDriverKind.make(provider);
              const instanceKey = defaultInstanceIdForDriver(driverKind);
              const current = nextMap[instanceKey];
              if (opts && opts.length > 0) {
                nextMap[instanceKey] = createModelSelection(
                  instanceKey,
                  current?.model ?? DEFAULT_MODEL_BY_PROVIDER[driverKind] ?? DEFAULT_MODEL,
                  opts,
                );
              } else if (current?.options) {
                const { options: _, ...rest } = current;
                nextMap[instanceKey] = rest as ModelSelection;
              }
            }
            if (Equal.equals(base.modelSelectionByProvider, nextMap)) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...base,
              modelSelectionByProvider: nextMap,
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        setProviderModelOptions: (threadRef, provider, nextProviderOptions, options) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          const normalizedProvider = normalizeProviderDriverKind(provider);
          if (normalizedProvider === null) {
            return;
          }
          const instanceKey = options?.instanceId ?? defaultInstanceIdForDriver(normalizedProvider);
          const fallbackModel =
            normalizeModelSlug(options?.model, normalizedProvider) ??
            DEFAULT_MODEL_BY_PROVIDER[normalizedProvider] ??
            DEFAULT_MODEL;
          const providerOpts =
            nextProviderOptions && nextProviderOptions.length > 0 ? nextProviderOptions : undefined;

          set((state) => {
            const existing = state.draftsByThreadKey[threadKey];
            const base = existing ?? createEmptyThreadDraft();

            // Update the map entry for this provider
            const nextMap = { ...base.modelSelectionByProvider };
            const currentForProvider = nextMap[instanceKey];
            if (providerOpts) {
              nextMap[instanceKey] = createModelSelection(
                instanceKey,
                currentForProvider?.model ?? fallbackModel,
                providerOpts,
              );
            } else if (currentForProvider && (currentForProvider.options?.length ?? 0) > 0) {
              const { options: _, ...rest } = currentForProvider;
              nextMap[instanceKey] = rest as ModelSelection;
            }

            // Handle sticky persistence
            let nextStickyMap = state.stickyModelSelectionByProvider;
            let nextStickyActiveProvider = state.stickyActiveProvider;
            if (options?.persistSticky === true) {
              nextStickyMap = { ...state.stickyModelSelectionByProvider };
              const stickyBase =
                nextStickyMap[instanceKey] ??
                base.modelSelectionByProvider[instanceKey] ??
                createModelSelection(instanceKey, fallbackModel);
              if (providerOpts) {
                nextStickyMap[instanceKey] = createModelSelection(
                  instanceKey,
                  stickyBase.model,
                  providerOpts,
                );
              } else if ((stickyBase.options?.length ?? 0) > 0) {
                const { options: _, ...rest } = stickyBase;
                nextStickyMap[instanceKey] = rest as ModelSelection;
              }
              nextStickyActiveProvider = options.instanceId
                ? instanceKey
                : (base.activeProvider ?? instanceKey);
            }

            if (
              Equal.equals(base.modelSelectionByProvider, nextMap) &&
              Equal.equals(state.stickyModelSelectionByProvider, nextStickyMap) &&
              state.stickyActiveProvider === nextStickyActiveProvider
            ) {
              return state;
            }

            const nextDraft: ComposerThreadDraftState = {
              ...base,
              ...(options?.instanceId ? { activeProvider: instanceKey } : {}),
              modelSelectionByProvider: nextMap,
              // Reasoning picked by the user: the model setup is theirs now.
              modelPicked: true,
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }

            return {
              draftsByThreadKey: nextDraftsByThreadKey,
              ...(options?.persistSticky === true
                ? {
                    stickyModelSelectionByProvider: nextStickyMap,
                    stickyActiveProvider: nextStickyActiveProvider,
                  }
                : {}),
            };
          });
        },
        setRuntimeMode: (threadRef, runtimeMode) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          const nextRuntimeMode = isRuntimeMode(runtimeMode) ? runtimeMode : null;
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey];
            if (!existing && nextRuntimeMode === null) {
              return state;
            }
            const base = existing ?? createEmptyThreadDraft();
            if (base.runtimeMode === nextRuntimeMode) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...base,
              runtimeMode: nextRuntimeMode,
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        setInteractionMode: (threadRef, interactionMode) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          const nextInteractionMode =
            interactionMode === "plan" || interactionMode === "default" ? interactionMode : null;
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey];
            if (!existing && nextInteractionMode === null) {
              return state;
            }
            const base = existing ?? createEmptyThreadDraft();
            if (base.interactionMode === nextInteractionMode) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...base,
              interactionMode: nextInteractionMode,
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        addAttachment: (threadRef, attachment) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          const threadId = resolveComposerThreadId(get(), threadRef);
          if (!threadKey || !threadId) {
            return;
          }
          get().addAttachments(
            typeof threadRef === "string" ? DraftId.make(threadKey) : threadRef,
            [attachment],
          );
        },
        addAttachments: (threadRef, attachments) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0 || attachments.length === 0) {
            return;
          }
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const existingIds = new Set(existing.attachments.map((attachment) => attachment.id));
            const existingDedupKeys = new Set(
              existing.attachments.map((attachment) => composerAttachmentDedupKey(attachment)),
            );
            const acceptedPreviewUrls = new Set(
              existing.attachments.map((attachment) => attachment.previewUrl),
            );
            const dedupedIncoming: ComposerAttachment[] = [];
            for (const attachment of attachments) {
              const dedupKey = composerAttachmentDedupKey(attachment);
              if (existingIds.has(attachment.id) || existingDedupKeys.has(dedupKey)) {
                // Avoid revoking a blob URL that's still referenced by an accepted image.
                if (!acceptedPreviewUrls.has(attachment.previewUrl)) {
                  revokeObjectPreviewUrl(attachment.previewUrl);
                }
                continue;
              }
              dedupedIncoming.push(attachment);
              existingIds.add(attachment.id);
              existingDedupKeys.add(dedupKey);
              acceptedPreviewUrls.add(attachment.previewUrl);
            }
            if (dedupedIncoming.length === 0) {
              return state;
            }
            return {
              draftsByThreadKey: {
                ...state.draftsByThreadKey,
                [threadKey]: {
                  ...existing,
                  attachments: [...existing.attachments, ...dedupedIncoming],
                },
              },
            };
          });
        },
        removeAttachment: (threadRef, attachmentId) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          const existing = get().draftsByThreadKey[threadKey];
          if (!existing) {
            return;
          }
          const removedAttachment = existing.attachments.find(
            (attachment) => attachment.id === attachmentId,
          );
          if (removedAttachment) {
            revokeObjectPreviewUrl(removedAttachment.previewUrl);
          }
          void deleteAttachmentBlobs([draftAttachmentBlobKey(attachmentId)]);
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              attachments: current.attachments.filter(
                (attachment) => attachment.id !== attachmentId,
              ),
              nonPersistedAttachmentIds: current.nonPersistedAttachmentIds.filter(
                (id) => id !== attachmentId,
              ),
              persistedAttachments: current.persistedAttachments.filter(
                (attachment) => attachment.id !== attachmentId,
              ),
              hydratingAttachmentIds: current.hydratingAttachmentIds.filter(
                (id) => id !== attachmentId,
              ),
              failedHydrationAttachmentIds: current.failedHydrationAttachmentIds.filter(
                (id) => id !== attachmentId,
              ),
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        insertTerminalContext: (threadRef, prompt, context, index) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          const threadId = resolveComposerThreadId(get(), threadRef);
          if (!threadKey || !threadId) {
            return false;
          }
          let inserted = false;
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const normalizedContext = normalizeTerminalContextForThread(threadId, context);
            if (!normalizedContext) {
              return state;
            }
            const dedupKey = terminalContextDedupKey(normalizedContext);
            if (
              existing.terminalContexts.some((entry) => entry.id === normalizedContext.id) ||
              existing.terminalContexts.some((entry) => terminalContextDedupKey(entry) === dedupKey)
            ) {
              return state;
            }
            inserted = true;
            const boundedIndex = Math.max(0, Math.min(existing.terminalContexts.length, index));
            const nextDraft: ComposerThreadDraftState = {
              ...existing,
              prompt,
              terminalContexts: [
                ...existing.terminalContexts.slice(0, boundedIndex),
                normalizedContext,
                ...existing.terminalContexts.slice(boundedIndex),
              ],
            };
            return {
              draftsByThreadKey: {
                ...state.draftsByThreadKey,
                [threadKey]: nextDraft,
              },
            };
          });
          return inserted;
        },
        addTerminalContext: (threadRef, context) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          const threadId = resolveComposerThreadId(get(), threadRef);
          if (!threadKey || !threadId) {
            return;
          }
          get().addTerminalContexts(
            typeof threadRef === "string" ? DraftId.make(threadKey) : threadRef,
            [context],
          );
        },
        addTerminalContexts: (threadRef, contexts) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          const threadId = resolveComposerThreadId(get(), threadRef);
          if (!threadKey || !threadId || contexts.length === 0) {
            return;
          }
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            let nextTerminalContexts: ReadonlyArray<TerminalContextDraft> =
              existing.terminalContexts;
            for (const context of contexts) {
              const normalizedContext = normalizeTerminalContextForThread(threadId, context);
              if (!normalizedContext) {
                continue;
              }
              nextTerminalContexts = upsertNormalizedTerminalContext(
                nextTerminalContexts,
                normalizedContext,
              );
            }
            if (nextTerminalContexts === existing.terminalContexts) {
              return state;
            }
            return {
              draftsByThreadKey: {
                ...state.draftsByThreadKey,
                [threadKey]: {
                  ...existing,
                  terminalContexts: [...nextTerminalContexts],
                },
              },
            };
          });
        },
        removeTerminalContext: (threadRef, contextId) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0 || contextId.length === 0) {
            return;
          }
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              terminalContexts: current.terminalContexts.filter(
                (context) => context.id !== contextId,
              ),
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        removeTerminalContextsForTerminal: (threadRef, terminalId) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          const normalizedTerminalId = terminalId.trim();
          if (threadKey.length === 0 || normalizedTerminalId.length === 0) {
            return;
          }
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (
              !current ||
              !current.terminalContexts.some(
                (context) => context.terminalId === normalizedTerminalId,
              )
            ) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              terminalContexts: current.terminalContexts.filter(
                (context) => context.terminalId !== normalizedTerminalId,
              ),
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        clearTerminalContexts: (threadRef) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current || current.terminalContexts.length === 0) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              terminalContexts: [],
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        addTranscriptHighlightContext: (threadRef, context) => {
          get().addTranscriptHighlightContexts(threadRef, [context]);
        },
        addTranscriptHighlightContexts: (threadRef, contexts) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          const threadId = resolveComposerThreadId(get(), threadRef);
          if (!threadKey || !threadId || contexts.length === 0) {
            return;
          }
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const acceptedContexts = normalizeTranscriptHighlightContextsForThread(threadId, [
              ...existing.transcriptHighlightContexts,
              ...contexts,
            ]).slice(existing.transcriptHighlightContexts.length);
            if (acceptedContexts.length === 0) {
              return state;
            }
            return {
              draftsByThreadKey: {
                ...state.draftsByThreadKey,
                [threadKey]: {
                  ...existing,
                  transcriptHighlightContexts: [
                    ...existing.transcriptHighlightContexts,
                    ...acceptedContexts,
                  ],
                },
              },
            };
          });
        },
        addFileSelectionContext: (threadRef, context) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          const threadId = resolveComposerThreadId(get(), threadRef);
          if (!threadKey || !threadId) {
            return;
          }
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const normalized = normalizeFileSelectionContextDraft(threadId, context);
            if (!normalized) {
              return state;
            }
            const dedupKey = fileSelectionContextDedupKey(normalized);
            if (
              existing.fileSelectionContexts.some(
                (entry) =>
                  entry.id === normalized.id || fileSelectionContextDedupKey(entry) === dedupKey,
              )
            ) {
              return state;
            }
            return {
              draftsByThreadKey: {
                ...state.draftsByThreadKey,
                [threadKey]: {
                  ...existing,
                  fileSelectionContexts: [...existing.fileSelectionContexts, normalized],
                },
              },
            };
          });
        },
        removeFileSelectionContext: (threadRef, contextId) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0 || contextId.length === 0) {
            return;
          }
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              fileSelectionContexts: current.fileSelectionContexts.filter(
                (context) => context.id !== contextId,
              ),
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        clearFileSelectionContexts: (threadRef) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current || current.fileSelectionContexts.length === 0) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              fileSelectionContexts: [],
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        removeTranscriptHighlightContext: (threadRef, contextId) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0 || contextId.length === 0) {
            return;
          }
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              transcriptHighlightContexts: current.transcriptHighlightContexts.filter(
                (context) => context.id !== contextId,
              ),
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        updateTranscriptHighlightContextNote: (threadRef, contextId, note) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          const threadId = resolveComposerThreadId(get(), threadRef);
          if (threadKey.length === 0 || !threadId || contextId.length === 0) {
            return;
          }
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current) {
              return state;
            }
            const target = current.transcriptHighlightContexts.find(
              (context) => context.id === contextId,
            );
            if (!target) {
              return state;
            }
            const normalized = normalizeTranscriptHighlightContextDraft(threadId, {
              ...target,
              note,
            });
            if (!normalized || normalized.note === target.note) {
              return state;
            }
            const nextDedupKey = transcriptHighlightContextDedupKey(normalized);
            const collidesWithOther = current.transcriptHighlightContexts.some(
              (context) =>
                context.id !== contextId &&
                transcriptHighlightContextDedupKey(context) === nextDedupKey,
            );
            if (collidesWithOther) {
              return state;
            }
            return {
              draftsByThreadKey: {
                ...state.draftsByThreadKey,
                [threadKey]: {
                  ...current,
                  transcriptHighlightContexts: current.transcriptHighlightContexts.map((context) =>
                    context.id === contextId ? normalized : context,
                  ),
                },
              },
            };
          });
        },
        clearTranscriptHighlightContexts: (threadRef) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current || current.transcriptHighlightContexts.length === 0) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              transcriptHighlightContexts: [],
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        clearPersistedAttachments: (threadRef) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          const deletedBlobKeys: string[] = [];
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current) {
              return state;
            }
            const preservedIdSet = new Set<string>([
              ...current.hydratingAttachmentIds,
              ...current.failedHydrationAttachmentIds,
            ]);
            const keptPersisted = current.persistedAttachments.filter((attachment) =>
              preservedIdSet.has(attachment.id),
            );
            for (const attachment of current.persistedAttachments) {
              if (!preservedIdSet.has(attachment.id)) {
                deletedBlobKeys.push(draftAttachmentBlobKey(attachment.id));
              }
            }
            if (
              keptPersisted.length === current.persistedAttachments.length &&
              current.nonPersistedAttachmentIds.length === 0
            ) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              persistedAttachments: keptPersisted,
              nonPersistedAttachmentIds: [],
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
          if (deletedBlobKeys.length > 0) {
            void deleteAttachmentBlobs(deletedBlobKeys);
          }
        },
        syncPersistedAttachments: (threadRef, attachments) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey) {
            return Promise.resolve();
          }
          const attachmentIdSet = new Set(attachments.map((attachment) => attachment.id));
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              // Stage attempted attachments so persist middleware can try writing them.
              persistedAttachments: attachments,
              nonPersistedAttachmentIds: current.nonPersistedAttachmentIds.filter(
                (id) => !attachmentIdSet.has(id),
              ),
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
          return Promise.resolve().then(() => {
            verifyPersistedAttachments(threadKey, attachments, set);
          });
        },
        removeDrawingContext: (threadRef, drawingId) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) return;
          void deleteAttachmentBlobs([drawingAttachmentBlobKey(drawingId)]);
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current) return state;
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              drawingContexts: current.drawingContexts.filter(
                (drawing) => drawing.id !== drawingId,
              ),
              persistedDrawingContexts: current.persistedDrawingContexts.filter(
                (drawing) => drawing.id !== drawingId,
              ),
              nonPersistedDrawingContextIds: current.nonPersistedDrawingContextIds.filter(
                (id) => id !== drawingId,
              ),
              hydratingDrawingContextIds: current.hydratingDrawingContextIds.filter(
                (id) => id !== drawingId,
              ),
              failedHydrationDrawingContextIds: current.failedHydrationDrawingContextIds.filter(
                (id) => id !== drawingId,
              ),
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        clearPersistedDrawingContexts: (threadRef) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) return;
          const deletedBlobKeys: string[] = [];
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current) return state;
            const preservedIdSet = new Set<string>([
              ...current.hydratingDrawingContextIds,
              ...current.failedHydrationDrawingContextIds,
            ]);
            const keptPersisted = current.persistedDrawingContexts.filter((drawing) =>
              preservedIdSet.has(drawing.id),
            );
            for (const drawing of current.persistedDrawingContexts) {
              if (!preservedIdSet.has(drawing.id)) {
                deletedBlobKeys.push(drawingAttachmentBlobKey(drawing.id));
              }
            }
            if (
              keptPersisted.length === current.persistedDrawingContexts.length &&
              current.nonPersistedDrawingContextIds.length === 0
            ) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              persistedDrawingContexts: keptPersisted,
              nonPersistedDrawingContextIds: [],
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
          if (deletedBlobKeys.length > 0) {
            deleteAttachmentBlobs(deletedBlobKeys);
          }
        },
        syncPersistedDrawingContexts: (threadRef, drawings) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey) return Promise.resolve();
          const drawingIdSet = new Set(drawings.map((drawing) => drawing.id));
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current) return state;
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              persistedDrawingContexts: drawings,
              nonPersistedDrawingContextIds: current.nonPersistedDrawingContextIds.filter(
                (id) => !drawingIdSet.has(id),
              ),
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
          return Promise.resolve().then(() => {
            verifyPersistedDrawingContexts(threadKey, drawings, set);
          });
        },
        clearComposerContent: (threadRef, send) => {
          clearDraftContent(threadRef, { includeDrawingContexts: true, ...(send ? { send } : {}) });
          if (send) flushDraftSend();
        },
        clearStashableComposerContent: (threadRef, snapshot) => {
          clearDraftContent(threadRef, {
            includeDrawingContexts: false,
            ...(snapshot ? { snapshot } : {}),
          });
        },
      };
    },
    {
      name: COMPOSER_DRAFT_STORAGE_KEY,
      version: COMPOSER_DRAFT_STORAGE_VERSION,
      storage: composerDebouncedStorage,
      // Loading from storage is not a change of this tab's; hydrate IndexedDB
      // blobs and migrate any legacy inline dataUrls in the background.
      onRehydrateStorage: () => (state) => {
        if (state) syncedDrafts = partializeComposerDraftStoreState(state).draftsByThreadKey;
        resetChangedSinceWrite();
        void scheduleComposerDraftPostRehydrate();
      },
      migrate: migratePersistedComposerDraftStoreState,
      partialize: partializeComposerDraftStoreState,
      merge: (persistedState, currentState) => {
        const normalizedPersisted =
          normalizeCurrentPersistedComposerDraftStoreState(persistedState);
        const draftsByThreadKey = Object.fromEntries(
          Object.entries(normalizedPersisted.draftsByThreadKey).map(([threadKey, draft]) => [
            draft.send ? sendingKey(draft.send) : threadKey,
            toHydratedThreadDraft(draft),
          ]),
        );
        const draftThreadsByThreadKey = Object.fromEntries(
          Object.entries(normalizedPersisted.draftThreadsByThreadKey).map(
            ([threadKey, draftThread]) => [threadKey, toHydratedDraftThreadState(draftThread)],
          ),
        ) as Record<string, DraftThreadState>;
        return {
          ...currentState,
          draftsByThreadKey,
          draftThreadsByThreadKey,
          logicalProjectDraftThreadKeyByLogicalProjectKey:
            normalizedPersisted.logicalProjectDraftThreadKeyByLogicalProjectKey,
          stickyModelSelectionByProvider: normalizedPersisted.stickyModelSelectionByProvider ?? {},
          stickyActiveProvider: normalizedPersisted.stickyActiveProvider ?? null,
        };
      },
    },
  ),
);

export const useComposerDraftStore = composerDraftStore;

function submittedContent(draft: ComposerThreadDraftState) {
  return JSON.stringify([
    draft.prompt,
    collectDraftAttachmentBlobKeys(draft).sort(),
    // Live notes take precedence while an edit is still being saved.
    Object.fromEntries(
      [...draft.persistedDrawingContexts, ...draft.drawingContexts].map(({ id, note }) => [
        id,
        note,
      ]),
    ),
    draft.terminalContexts,
    draft.transcriptHighlightContexts,
    draft.fileSelectionContexts,
    draft.pickedElementContexts,
  ]);
}

export function unchangedDraftSend(draft: ComposerThreadDraftState | null) {
  return draft?.send && draft.submitted === submittedContent(draft) ? draft.send : undefined;
}

export function sendingKey({ threadKey, commandId, messageId, creatingWorktree }: DraftSend) {
  return `sending/${JSON.stringify({ threadKey, commandId, messageId, creatingWorktree })}`;
}

function flushDraftSend() {
  try {
    composerDebouncedStorage.flush();
  } catch {
    // A full or unavailable store must not prevent sending.
  }
}

function joinDrafts(older: ComposerThreadDraftState, newer: ComposerThreadDraftState) {
  const { send: _send, submitted: _submitted, ...joined } = newer;
  joined.prompt = [older.prompt, newer.prompt].filter(Boolean).join("\n\n");
  // Each list belongs to the message, including the IDs of files still loading.
  for (const [field, items] of Object.entries(older)) {
    if (!Array.isArray(items)) continue;
    const later = newer[field as keyof ComposerThreadDraftState];
    Object.assign(joined, { [field]: items.concat(later ?? []) });
  }
  return joined;
}

export function finishDraftSend(
  send: DraftSend,
  outcome: "accepted" | "missing" | "refused",
  restored = false,
) {
  const state = composerDraftStore.getState();
  const ref = parseScopedThreadKey(send.threadKey);
  const key = ref && resolveComposerDraftKey(state, ref);
  if (!ref || !key) return;
  const { [sendingKey(send)]: saved, ...drafts } = state.draftsByThreadKey;
  const current = drafts[key];
  if (!saved) {
    if (
      outcome === "accepted" &&
      unchangedDraftSend(current ?? null)?.commandId === send.commandId
    ) {
      state.clearComposerContent(ref);
      flushDraftSend();
    }
    return;
  }
  if (outcome === "accepted" || (outcome === "refused" && !restored)) {
    deleteAttachmentBlobs(collectDraftAttachmentBlobKeys(saved));
  } else if (restored && current) {
    // The normal failure path already put back the text and cloned the previews.
    drafts[key] = {
      ...current,
      persistedAttachments: [...saved.persistedAttachments, ...current.persistedAttachments],
      persistedDrawingContexts: [
        ...saved.persistedDrawingContexts,
        ...current.persistedDrawingContexts,
      ],
      ...(outcome === "missing" ? { send, submitted: submittedContent(current) } : {}),
    };
  } else {
    drafts[key] =
      current && composerDraftHasUserContent(current) ? joinDrafts(saved, current) : saved;
  }
  composerDraftStore.setState({ draftsByThreadKey: drafts });
  flushDraftSend();
  if (outcome === "missing") void hydrateDraftAttachmentsByKey(key);
}

function createDraftHydrationContext() {
  return {
    storageKey: COMPOSER_DRAFT_STORAGE_KEY,
    storageVersion: COMPOSER_DRAFT_STORAGE_VERSION,
    getRawStorageItem: (key: string) => composerRawStorage.getItem(key),
    setRawStorageItem: (key: string, value: string) => composerRawStorage.setItem(key, value),
    retireLegacyKeys: retireLegacyComposerDraftKeys,
    getDrafts: () => composerDraftStore.getState().draftsByThreadKey,
    partializeCurrentState: () => partializeComposerDraftStoreState(composerDraftStore.getState()),
    normalizePersistedAttachment,
    composerAttachmentFromFile,
    hydratePersistedComposerAttachment,
    revokePreviewUrl: revokeObjectPreviewUrl,
    shouldRemoveDraft,
    updateDraftsInternally: (
      updater: (
        draftsByThreadKey: Record<string, ComposerThreadDraftState>,
      ) => Record<string, ComposerThreadDraftState> | null,
    ) => {
      runInternalHydrationUpdate(() => {
        composerDraftStore.setState((state) => {
          const next = updater(state.draftsByThreadKey);
          return next ? { draftsByThreadKey: next } : state;
        });
      });
    },
  };
}

/**
 * Takes in the drafts another window saved, so this one never adds a picture
 * to an old copy of a draft, or shows one that has gone out of date. A draft
 * this window changed and hasn't saved yet stays as it is.
 */
export function adoptStoredComposerDrafts(): void {
  let stored: StorageValue<PersistedComposerDraftStoreState> | null;
  try {
    composerDebouncedStorage.flush();
    const saved = composerRawStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string | null;
    stored = JSON.parse(saved ?? "null");
  } catch {
    // Storage is full or can't be read: what is held here stands.
    return;
  }
  if (stored?.version !== COMPOSER_DRAFT_STORAGE_VERSION) return;
  const saved = normalizeCurrentPersistedComposerDraftStoreState(stored.state).draftsByThreadKey;
  const state = composerDraftStore.getState();
  const own = normalizeCurrentPersistedComposerDraftStoreState(
    partializeComposerDraftStoreState(state),
  ).draftsByThreadKey;
  const drafts = { ...state.draftsByThreadKey };
  const adopted = Object.keys({ ...own, ...saved }).filter(
    (key) =>
      !changedSinceWrite.drafts.has(key) && JSON.stringify(own[key]) !== JSON.stringify(saved[key]),
  );
  if (adopted.length === 0) return;
  for (const key of adopted) {
    const draft = saved[key];
    const held = drafts[key] ?? createEmptyThreadDraft();
    const next = draft === undefined ? createEmptyThreadDraft() : toHydratedThreadDraft(draft);
    // What is open here stays open, so only new files have to load. One that
    // storage doesn't have yet, or couldn't take, has its only copy here.
    const attachments = held.attachments.filter(
      ({ id }) => hasId(next.persistedAttachments, id) || !hasId(held.persistedAttachments, id),
    );
    const drawingContexts = held.drawingContexts.flatMap((drawing) => {
      const saved = next.persistedDrawingContexts.find(({ id }) => id === drawing.id);
      if (saved === undefined && hasId(held.persistedDrawingContexts, drawing.id)) return [];
      return [{ ...drawing, ...saved } as DrawingContextDraft];
    });
    if (draft === undefined && attachments.length + drawingContexts.length === 0) {
      delete drafts[key];
      continue;
    }
    drafts[key] = {
      ...next,
      attachments: [
        ...attachments,
        ...next.attachments.filter(({ id }) => !hasId(attachments, id)),
      ],
      nonPersistedAttachmentIds: held.nonPersistedAttachmentIds,
      hydratingAttachmentIds: next.hydratingAttachmentIds.filter((id) => !hasId(attachments, id)),
      drawingContexts,
      nonPersistedDrawingContextIds: held.nonPersistedDrawingContextIds,
      hydratingDrawingContextIds: next.hydratingDrawingContextIds.filter(
        (id) => !hasId(drawingContexts, id),
      ),
      // Storage never has a terminal's output, only which lines it was: a chip
      // that covers other lines now has its output in the other window.
      terminalContexts: next.terminalContexts.map(
        (context) =>
          held.terminalContexts.find(
            ({ id, lineStart, lineEnd }) =>
              id === context.id && lineStart === context.lineStart && lineEnd === context.lineEnd,
          ) ?? context,
      ),
    };
  }
  runInternalHydrationUpdate(() => composerDraftStore.setState({ draftsByThreadKey: drafts }));
  // Nothing changed here is waiting: the flush above wrote it.
  syncedDrafts = partializeComposerDraftStoreState(composerDraftStore.getState()).draftsByThreadKey;
  for (const key of adopted) void hydrateDraftAttachmentsByKey(key);
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  // Sent to every window but the one that saved.
  window.addEventListener("storage", (event) => {
    if (event.key === COMPOSER_DRAFT_STORAGE_KEY) adoptStoredComposerDrafts();
  });
}

async function hydrateDraftAttachmentsByKey(
  threadKey: string,
  options?: { readonly retryFailed?: boolean },
): Promise<void> {
  if (threadKey.length === 0) return;
  if (threadKey.startsWith("sending/")) return;
  // The load under way knows only the files it started with.
  for (;;) {
    const existing = hydrationInFlightByThreadKey.get(threadKey);
    if (!existing) break;
    await existing;
  }

  const initialDraft = composerDraftStore.getState().draftsByThreadKey[threadKey];
  if (!initialDraft) return;
  const hasWork =
    initialDraft.hydratingAttachmentIds.length > 0 ||
    initialDraft.hydratingDrawingContextIds.length > 0 ||
    (options?.retryFailed === true &&
      (initialDraft.failedHydrationAttachmentIds.length > 0 ||
        initialDraft.failedHydrationDrawingContextIds.length > 0));
  if (!hasWork) return;

  const promise = import("./lib/attachmentBlobMaintenance")
    .then(({ runHydrateDraftAttachments }) =>
      runHydrateDraftAttachments(createDraftHydrationContext(), threadKey, options),
    )
    .finally(() => {
      if (hydrationInFlightByThreadKey.get(threadKey) === promise) {
        hydrationInFlightByThreadKey.delete(threadKey);
      }
    });
  hydrationInFlightByThreadKey.set(threadKey, promise);
  await promise;
}

/**
 * Ensures any IndexedDB-backed attachments for `target` have finished loading
 * (instant no-op when nothing is pending). Pass `retryFailed: true` before
 * sending or stashing so a transient IndexedDB error gets a second chance.
 */
export async function ensureDraftAttachmentsHydrated(
  target: ComposerThreadTarget,
  options?: { readonly retryFailed?: boolean },
): Promise<void> {
  const threadKey = resolveComposerDraftKey(composerDraftStore.getState(), target);
  if (!threadKey) return;
  await hydrateDraftAttachmentsByKey(threadKey, options);
}

function scheduleComposerDraftPostRehydrate(): Promise<void> {
  const run = async () => {
    const drafts = composerDraftStore.getState().draftsByThreadKey;
    const threadKeys = Object.entries(drafts)
      .filter(
        ([, draft]) =>
          draft.hydratingAttachmentIds.length > 0 || draft.hydratingDrawingContextIds.length > 0,
      )
      .map(([threadKey]) => threadKey);
    const hasLegacy = Object.values(drafts).some((draft) =>
      draft.persistedAttachments.some((attachment) => typeof attachment.dataUrl === "string"),
    );
    if (threadKeys.length === 0 && !hasLegacy) return;
    await Promise.all(threadKeys.map((threadKey) => hydrateDraftAttachmentsByKey(threadKey)));
    if (hasLegacy) {
      const { runMigrateLegacyDraftAttachments } = await import("./lib/attachmentBlobMaintenance");
      await runMigrateLegacyDraftAttachments(createDraftHydrationContext());
    }
  };
  postRehydratePromise = postRehydratePromise.then(run, run);
  return postRehydratePromise;
}

/** Waits for startup IndexedDB hydration and legacy draft migration to finish. */
export function waitForComposerDraftHydration(): Promise<void> {
  return postRehydratePromise;
}

/** Reads a raw composer draft storage key for background maintenance. */
export function readComposerDraftRawStorageItem(
  key: string,
): string | null | Promise<string | null> {
  return composerRawStorage.getItem(key);
}

composerDraftStore.subscribe((state, previous) => {
  if (internalHydrationDepth > 0) {
    return;
  }
  if (state.draftsByThreadKey !== previous.draftsByThreadKey) {
    for (const key of Object.keys(previous.draftsByThreadKey)) {
      if (
        !(key in state.draftsByThreadKey) &&
        !composerDraftHasUserContent(previous.draftsByThreadKey[key])
      ) {
        changedSinceWrite.emptiedRemovals.add(key);
      }
    }
  }
  if (state.draftThreadsByThreadKey !== previous.draftThreadsByThreadKey) {
    for (const key of Object.keys(previous.draftThreadsByThreadKey)) {
      if (
        !(key in state.draftThreadsByThreadKey) &&
        !composerDraftHasUserContent(previous.draftsByThreadKey[key])
      ) {
        changedSinceWrite.emptiedRemovals.add(key);
      }
    }
  }
  noteChangedKeys(changedSinceWrite.drafts, state.draftsByThreadKey, previous.draftsByThreadKey);
  noteChangedKeys(
    changedSinceWrite.draftThreads,
    state.draftThreadsByThreadKey,
    previous.draftThreadsByThreadKey,
  );
  noteChangedKeys(
    changedSinceWrite.projectDraftKeys,
    state.logicalProjectDraftThreadKeyByLogicalProjectKey,
    previous.logicalProjectDraftThreadKeyByLogicalProjectKey,
  );
  if (
    state.stickyModelSelectionByProvider !== previous.stickyModelSelectionByProvider ||
    state.stickyActiveProvider !== previous.stickyActiveProvider
  ) {
    changedSinceWrite.sticky = true;
  }
});

export function useComposerThreadDraft(threadRef: ComposerThreadTarget): ComposerThreadDraftState {
  return useComposerDraftStore((state) => {
    return getComposerDraftState(state, threadRef) ?? EMPTY_THREAD_DRAFT;
  });
}

/** The model a draft's own agent has right now: its active instance's pick, if any. */
export function composerDraftActiveModelSelection(
  draft: Pick<ComposerThreadDraftState, "activeProvider" | "modelSelectionByProvider"> | null,
): ModelSelection | null {
  const active = draft?.activeProvider ?? null;
  return active === null ? null : (draft?.modelSelectionByProvider[active] ?? null);
}

export function useComposerDraftModelState(
  threadRef: ComposerThreadTarget,
): ComposerDraftModelState {
  return useComposerDraftStore(
    useShallow((state) => {
      const draft = getComposerDraftState(state, threadRef);
      return draft
        ? {
            activeProvider: draft.activeProvider,
            modelSelectionByProvider: draft.modelSelectionByProvider,
          }
        : EMPTY_COMPOSER_DRAFT_MODEL_STATE;
    }),
  );
}

export function useEffectiveComposerModelState(input: {
  threadRef?: ComposerThreadTarget;
  draftId?: DraftId;
  providers: ReadonlyArray<ServerProvider>;
  selectedProvider: ProviderDriverKind;
  /**
   * When supplied, the draft's saved selection for this instance takes
   * precedence over the driver-kind bucket — so a custom `codex_personal`
   * instance reads its own model, not the default Codex's.
   */
  selectedInstanceId?: ProviderInstanceId | null | undefined;
  threadModelSelection: ModelSelection | null | undefined;
  settings: UnifiedSettings;
}): EffectiveComposerModelState {
  const draft = useComposerDraftModelState(input.threadRef ?? input.draftId ?? DraftId.make(""));

  return useMemo(
    () =>
      deriveEffectiveComposerModelState({
        draft,
        providers: input.providers,
        selectedProvider: input.selectedProvider,
        selectedInstanceId: input.selectedInstanceId,
        threadModelSelection: input.threadModelSelection,
        settings: input.settings,
      }),
    [
      draft,
      input.providers,
      input.settings,
      input.selectedInstanceId,
      input.selectedProvider,
      input.threadModelSelection,
    ],
  );
}

/**
 * Mark a draft thread as promoting once the server has materialized the same thread id.
 *
 * Use the single-thread helper for live `thread.created` events and the
 * iterable helper for bootstrap/recovery paths that discover multiple server
 * threads at once.
 */
export function markPromotedDraftThread(threadId: ThreadId): void {
  const store = useComposerDraftStore.getState();
  const draftThreadTargets: ComposerThreadTarget[] = [];
  for (const [draftId, draftThread] of Object.entries(store.draftThreadsByThreadKey)) {
    if (draftThread.threadId === threadId) {
      draftThreadTargets.push(DraftId.make(draftId));
    }
  }
  if (draftThreadTargets.length === 0) {
    return;
  }
  for (const draftThreadTarget of draftThreadTargets) {
    store.markDraftThreadPromoting(draftThreadTarget);
  }
}

export function markPromotedDraftThreadByRef(threadRef: ScopedThreadRef): void {
  const draftStore = useComposerDraftStore.getState();
  for (const [draftId, draftThread] of Object.entries(draftStore.draftThreadsByThreadKey)) {
    if (
      draftThread.environmentId === threadRef.environmentId &&
      draftThread.threadId === threadRef.threadId
    ) {
      draftStore.markDraftThreadPromoting(DraftId.make(draftId), threadRef);
    }
  }
}

export function markPromotedDraftThreads(serverThreadIds: Iterable<ThreadId>): void {
  for (const threadId of serverThreadIds) {
    markPromotedDraftThread(threadId);
  }
}

export function markPromotedDraftThreadsByRef(serverThreadRefs: Iterable<ScopedThreadRef>): void {
  for (const threadRef of serverThreadRefs) {
    markPromotedDraftThreadByRef(threadRef);
  }
}

export function finalizePromotedDraftThreadByRef(threadRef: ScopedThreadRef): void {
  const draftStore = useComposerDraftStore.getState();
  for (const [draftId, draftThread] of Object.entries(draftStore.draftThreadsByThreadKey)) {
    if (
      draftThread.promotedTo &&
      draftThread.promotedTo.environmentId === threadRef.environmentId &&
      draftThread.promotedTo.threadId === threadRef.threadId
    ) {
      draftStore.finalizePromotedDraftThread(DraftId.make(draftId));
    }
  }
}

export function finalizePromotedDraftThreadsByRef(
  serverThreadRefs: Iterable<ScopedThreadRef>,
): void {
  for (const threadRef of serverThreadRefs) {
    finalizePromotedDraftThreadByRef(threadRef);
  }
}
