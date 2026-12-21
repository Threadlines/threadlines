import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  ChatAttachment,
  ChatAttachmentListLenient,
  CodexInlineVisualizationReadInput,
  ClientOrchestrationCommand,
  DEFAULT_NEW_THREAD_RUNTIME_MODE,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  ModelSelection,
  OrchestrationThreadSearchInput,
  OrchestrationGetTurnDiffInput,
  ProjectCreatedPayload,
  OrchestrationProposedPlan,
  OrchestrationSession,
  OrchestrationThread,
  OrchestrationCheckBack,
  OrchestrationThreadMove,
  OrchestrationThreadParticipant,
  ProjectCreateCommand,
  ThreadMovePhase,
  ThreadPendingMove,
  ThreadRemoteChildUpdatedPayload,
  ThreadTurnStartCommand,
  ThreadCreatedPayload,
  ThreadTurnDiff,
  ThreadTurnStartRequestedPayload,
} from "./orchestration.ts";
import {
  ChildRequestId,
  EnvironmentId,
  MessageId,
  ThreadId,
  ThreadMoveBatchId,
  ThreadMoveFamilyId,
  ThreadMoveId,
  ThreadMoveRequestId,
  ThreadParticipantId,
} from "./baseSchemas.ts";
import { ThreadMovePreview, ThreadMoveQueueInput } from "./moves.ts";
import { PeerDescriptor, PeerMoveGitManifest, PeerMovePart, PeerMoveState } from "./peerRpc.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

const decodeTurnDiffInput = Schema.decodeUnknownEffect(OrchestrationGetTurnDiffInput);
const decodeThreadSearchInput = Schema.decodeUnknownEffect(OrchestrationThreadSearchInput);
const decodeThreadTurnDiff = Schema.decodeUnknownEffect(ThreadTurnDiff);
const decodeProjectCreateCommand = Schema.decodeUnknownEffect(ProjectCreateCommand);
const decodeProjectCreatedPayload = Schema.decodeUnknownEffect(ProjectCreatedPayload);
const decodeThreadTurnStartCommand = Schema.decodeUnknownEffect(ThreadTurnStartCommand);
const decodeThreadTurnStartRequestedPayload = Schema.decodeUnknownEffect(
  ThreadTurnStartRequestedPayload,
);
const decodeOrchestrationProposedPlan = Schema.decodeUnknownEffect(OrchestrationProposedPlan);
const decodeOrchestrationSession = Schema.decodeUnknownEffect(OrchestrationSession);
const decodeOrchestrationThread = Schema.decodeUnknownEffect(OrchestrationThread);
const encodeThreadCreatedPayload = Schema.encodeEffect(ThreadCreatedPayload);
const decodeThreadCreatedPayload = Schema.decodeUnknownEffect(ThreadCreatedPayload);
const decodeChatAttachment = Schema.decodeUnknownEffect(ChatAttachment);
const decodeClientOrchestrationCommand = Schema.decodeUnknownEffect(ClientOrchestrationCommand);
const decodeCodexInlineVisualizationReadInput = Schema.decodeUnknownEffect(
  CodexInlineVisualizationReadInput,
);

it("defaults new composers to auto access without changing the historical wire fallback", () => {
  assert.strictEqual(DEFAULT_NEW_THREAD_RUNTIME_MODE, "auto");
  assert.strictEqual(DEFAULT_RUNTIME_MODE, "full-access");
});

it.effect("defaults the durable subagent roster for older thread snapshots", () =>
  Effect.gen(function* () {
    const thread = yield* decodeOrchestrationThread({
      id: "thread-1",
      projectId: "project-1",
      title: "Legacy thread",
      modelSelection: { provider: "codex", model: "gpt-5.6-sol" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      voiceActive: false,
      latestTurn: null,
      createdAt: "2026-08-13T12:00:00.000Z",
      updatedAt: "2026-08-13T12:00:00.000Z",
      archivedAt: null,
      pinnedAt: null,
      doneOverride: null,
      lastSeenAt: null,
      deletedAt: null,
      messages: [],
      proposedPlans: [],
      activities: [],
      checkpoints: [],
      session: null,
    });

    assert.deepEqual(thread.subagents, []);
  }),
);

it.effect("accepts only path-free kebab-case Codex visualization filenames", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeCodexInlineVisualizationReadInput({
      threadId: "thread-1",
      file: "connection-map.html",
    });
    assert.strictEqual(parsed.file, "connection-map.html");

    const traversal = yield* decodeCodexInlineVisualizationReadInput({
      threadId: "thread-1",
      file: "../connection-map.html",
    }).pipe(Effect.result);
    assert.strictEqual(traversal._tag, "Failure");
  }),
);

it.effect("parses turn diff input when fromTurnCount <= toTurnCount", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeTurnDiffInput({
      threadId: "thread-1",
      fromTurnCount: 1,
      toTurnCount: 2,
    });
    assert.strictEqual(parsed.fromTurnCount, 1);
    assert.strictEqual(parsed.toTurnCount, 2);
  }),
);

it.effect("trims and validates bounded thread search input", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeThreadSearchInput({
      query: "  navbar spacing  ",
      includeArchived: true,
      projectIds: ["project-1"],
      limit: 25,
    });
    assert.strictEqual(parsed.query, "navbar spacing");
    assert.strictEqual(parsed.includeArchived, true);
    assert.deepStrictEqual(parsed.projectIds, ["project-1"]);
    assert.strictEqual(parsed.limit, 25);
  }),
);

it.effect("rejects an empty thread search query", () =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(decodeThreadSearchInput({ query: "   ", limit: 25 }));
    assert.strictEqual(result._tag, "Failure");
  }),
);

it.effect("rejects turn diff input when fromTurnCount > toTurnCount", () =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(
      decodeTurnDiffInput({
        threadId: "thread-1",
        fromTurnCount: 3,
        toTurnCount: 2,
      }),
    );
    assert.strictEqual(result._tag, "Failure");
  }),
);

it.effect("rejects thread turn diff when fromTurnCount > toTurnCount", () =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(
      decodeThreadTurnDiff({
        threadId: "thread-1",
        fromTurnCount: 3,
        toTurnCount: 2,
        diff: "patch",
      }),
    );
    assert.strictEqual(result._tag, "Failure");
  }),
);

it.effect("trims branded ids and command string fields at decode boundaries", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeProjectCreateCommand({
      type: "project.create",
      commandId: " cmd-1 ",
      projectId: " project-1 ",
      title: " Project Title ",
      workspaceRoot: " /tmp/workspace ",
      defaultModelSelection: {
        provider: "codex",
        model: " gpt-5.2 ",
      },
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(parsed.commandId, "cmd-1");
    assert.strictEqual(parsed.projectId, "project-1");
    assert.strictEqual(parsed.title, "Project Title");
    assert.strictEqual(parsed.workspaceRoot, "/tmp/workspace");
    assert.strictEqual(parsed.createWorkspaceRootIfMissing, undefined);
    assert.deepStrictEqual(parsed.defaultModelSelection, {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.2",
    });
  }),
);

it.effect("decodes historical project.created payloads with a default provider", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeProjectCreatedPayload({
      projectId: "project-1",
      title: "Project Title",
      workspaceRoot: "/tmp/workspace",
      defaultModelSelection: {
        provider: "codex",
        model: "gpt-5.4",
      },
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(parsed.defaultModelSelection?.instanceId, "codex");
  }),
);

it.effect("rejects command fields that become empty after trim", () =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(
      decodeProjectCreateCommand({
        type: "project.create",
        commandId: "cmd-1",
        projectId: "project-1",
        title: "  ",
        workspaceRoot: "/tmp/workspace",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    assert.strictEqual(result._tag, "Failure");
  }),
);

it.effect("decodes thread.turn.start defaults for provider and runtime mode", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeThreadTurnStartCommand({
      type: "thread.turn.start",
      commandId: "cmd-turn-1",
      threadId: "thread-1",
      message: {
        messageId: "msg-1",
        role: "user",
        text: "hello",
        attachments: [],
      },
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(parsed.modelSelection, undefined);
    assert.strictEqual(parsed.runtimeMode, DEFAULT_RUNTIME_MODE);
    assert.strictEqual(parsed.interactionMode, DEFAULT_PROVIDER_INTERACTION_MODE);
  }),
);

it.effect("decodes thread.created runtime mode for historical events", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeThreadCreatedPayload({
      threadId: "thread-1",
      projectId: "project-1",
      title: "Thread title",
      modelSelection: {
        provider: "codex",
        model: "gpt-5.4",
      },
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    assert.strictEqual(parsed.runtimeMode, DEFAULT_RUNTIME_MODE);
    assert.strictEqual(parsed.modelSelection.instanceId, "codex");
  }),
);

it.effect("normalizes legacy object-shaped modelSelection.options on decode", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeThreadCreatedPayload({
      threadId: "thread-1",
      projectId: "project-1",
      title: "Legacy options thread",
      modelSelection: {
        provider: "claudeAgent",
        model: "claude-opus-4-6",
        options: {
          effort: "max",
          fastMode: true,
          // Falsy/garbage entries are dropped, matching migration 026.
          emptyStr: "   ",
          nullish: null,
          nested: { foo: 1 },
        },
      },
      branch: null,
      worktreePath: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    assert.strictEqual(parsed.modelSelection.instanceId, ProviderInstanceId.make("claudeAgent"));
    assert.deepStrictEqual(parsed.modelSelection.options, [
      { id: "effort", value: "max" },
      { id: "fastMode", value: true },
    ]);
  }),
);

it.effect("normalizes legacy object-shaped defaultModelSelection.options on decode", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeProjectCreatedPayload({
      projectId: "project-1",
      title: "Legacy default project",
      workspaceRoot: "/tmp/legacy",
      defaultModelSelection: {
        provider: "codex",
        model: "gpt-5.4",
        options: { reasoningEffort: "low" },
      },
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    assert.deepStrictEqual(parsed.defaultModelSelection?.options, [
      { id: "reasoningEffort", value: "low" },
    ]);
  }),
);

it.effect(
  "normalizes legacy object-shaped options on decode and re-encodes as canonical array",
  () =>
    Effect.gen(function* () {
      const decoded = yield* decodeThreadCreatedPayload({
        threadId: "thread-1",
        projectId: "project-1",
        title: "Round trip thread",
        modelSelection: {
          provider: "codex",
          model: "gpt-5.4",
          options: { fastMode: true },
        },
        branch: null,
        worktreePath: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });

      const encoded = yield* encodeThreadCreatedPayload(decoded);
      assert.deepStrictEqual(encoded.modelSelection.options, [{ id: "fastMode", value: true }]);
    }),
);

it.effect("decodes thread.fork client command defaults", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeClientOrchestrationCommand({
      type: "thread.fork",
      commandId: "cmd-fork-1",
      threadId: "thread-fork",
      sourceThreadId: "thread-source",
      sourceMessageId: "msg-source",
      message: {
        messageId: "msg-fork",
        role: "user",
        text: "Continue from here",
      },
      modelSelection: {
        instanceId: "codex",
        model: "gpt-5.4",
      },
      runtimeMode: "full-access",
      workspaceMode: "current",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    assert.strictEqual(parsed.type, "thread.fork");
    if (parsed.type !== "thread.fork") {
      return;
    }
    assert.strictEqual(parsed.includeAttachments, true);
    assert.strictEqual(parsed.interactionMode, DEFAULT_PROVIDER_INTERACTION_MODE);
    assert.strictEqual(parsed.modelSelection.instanceId, "codex");
    assert.strictEqual(parsed.workspaceMode, "current");
  }),
);

it.effect("decodes thread.follow-up.send-now client command", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeClientOrchestrationCommand({
      type: "thread.follow-up.send-now",
      commandId: "cmd-send-now-1",
      threadId: "thread-1",
      messageId: "msg-queued-1",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    assert.strictEqual(parsed.type, "thread.follow-up.send-now");
    if (parsed.type !== "thread.follow-up.send-now") {
      return;
    }
    assert.strictEqual(parsed.threadId, "thread-1");
    assert.strictEqual(parsed.messageId, "msg-queued-1");
  }),
);

it.effect(
  "decodes thread.turn-start-requested defaults for provider, runtime mode, and interaction mode",
  () =>
    Effect.gen(function* () {
      const parsed = yield* decodeThreadTurnStartRequestedPayload({
        threadId: "thread-1",
        messageId: "msg-1",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      assert.strictEqual(parsed.modelSelection, undefined);
      assert.strictEqual(parsed.providerMessageId, undefined);
      assert.strictEqual(parsed.runtimeMode, DEFAULT_RUNTIME_MODE);
      assert.strictEqual(parsed.interactionMode, DEFAULT_PROVIDER_INTERACTION_MODE);
      assert.strictEqual(parsed.sourceProposedPlan, undefined);
      assert.strictEqual(parsed.providerContext, undefined);
      assert.strictEqual(parsed.providerAttachments, undefined);
    }),
);

it.effect("decodes orchestration session runtime mode defaults", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeOrchestrationSession({
      threadId: "thread-1",
      status: "idle",
      providerName: null,
      providerSessionId: null,
      providerThreadId: null,
      activeTurnId: null,
      lastError: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(parsed.runtimeMode, DEFAULT_RUNTIME_MODE);
  }),
);

it.effect("defaults proposed plan implementation metadata for historical rows", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeOrchestrationProposedPlan({
      id: "plan-1",
      turnId: "turn-1",
      planMarkdown: "# Plan",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(parsed.implementedAt, null);
    assert.strictEqual(parsed.implementationThreadId, null);
  }),
);

// ── ModelSelection: instance-keyed wire shape + legacy decoder ────────
//
// `ModelSelection` is routing-keyed on `instanceId` — never a driver kind.
// Persisted and in-flight payloads from pre-instance builds carry a
// `provider` field whose value was a driver kind; those payloads are migrated
// at the wire boundary by
// promoting `provider` to the default instance id for that driver
// (built-in drivers use the driver kind slug as their default instance id, so
// the migration is a 1:1 rename).
//
// These tests pin the rollback/fork tolerance invariant: legacy payloads
// decode cleanly for fork-provided drivers, and the decoded form uses
// `instanceId` uniformly regardless of origin.

const decodeModelSelection = Schema.decodeUnknownEffect(ModelSelection);
const encodeModelSelection = Schema.encodeUnknownEffect(ModelSelection);

it.effect("ModelSelection migrates legacy `provider` field to `instanceId`", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeModelSelection({
      provider: "codex",
      model: "gpt-5-codex",
      options: [{ id: "reasoningEffort", value: "high" }],
    });
    assert.strictEqual(parsed.instanceId, ProviderInstanceId.make("codex"));
    assert.strictEqual(parsed.model, "gpt-5-codex");
    assert.deepStrictEqual(parsed.options, [{ id: "reasoningEffort", value: "high" }]);
  }),
);

it.effect("ModelSelection prefers explicit instanceId over legacy provider", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeModelSelection({
      provider: "codex",
      instanceId: "codex_personal",
      model: "gpt-5-codex",
    });
    assert.strictEqual(parsed.instanceId, ProviderInstanceId.make("codex_personal"));
  }),
);

it.effect(
  "ModelSelection decodes unknown driver kinds via legacy provider (rollback / fork invariant)",
  () =>
    Effect.gen(function* () {
      const parsed = yield* decodeModelSelection({
        provider: "ollama",
        model: "llama3:70b",
        options: [{ id: "temperature", value: "0.4" }],
      });
      assert.strictEqual(parsed.instanceId, ProviderInstanceId.make("ollama"));
      assert.strictEqual(parsed.model, "llama3:70b");
    }),
);

it.effect("ModelSelection encodes to the canonical instanceId wire form", () =>
  Effect.gen(function* () {
    const decoded = yield* decodeModelSelection({
      provider: "ollama",
      model: "llama3:70b",
      options: [{ id: "temperature", value: "0.4" }],
    });
    const encoded = yield* encodeModelSelection(decoded);
    assert.deepStrictEqual(encoded, {
      instanceId: "ollama",
      model: "llama3:70b",
      options: [{ id: "temperature", value: "0.4" }],
    });
  }),
);

it.effect("ModelSelection rejects malformed instance ids", () =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(
      decodeModelSelection({
        instanceId: "1invalid", // must start with a letter
        model: "x",
      }),
    );
    assert.strictEqual(result._tag, "Failure");
  }),
);

const decodeLenientAttachments = Schema.decodeUnknownEffect(ChatAttachmentListLenient);
const encodeLenientAttachments = Schema.encodeEffect(ChatAttachmentListLenient);

it.effect("ChatAttachmentListLenient keeps decodable attachments and drops unknown kinds", () =>
  Effect.gen(function* () {
    const image = {
      type: "image",
      id: "attachment-1",
      name: "screenshot.png",
      mimeType: "image/png",
      sizeBytes: 1024,
    };
    const file = {
      type: "file",
      kind: "pdf",
      id: "attachment-2",
      name: "datasheet.pdf",
      mimeType: "application/pdf",
      sizeBytes: 689467,
    };
    const newerBuildKind = {
      type: "file",
      kind: "archive",
      id: "attachment-3",
      name: "bundle.zip",
      mimeType: "application/zip",
      sizeBytes: 4096,
    };
    const decoded = yield* decodeLenientAttachments([
      file,
      image,
      newerBuildKind,
      { garbage: true },
    ]);
    assert.deepStrictEqual(decoded, [file, image]);
  }),
);

it.effect("ChatAttachmentListLenient round-trips retained attachments on encode", () =>
  Effect.gen(function* () {
    const image = {
      type: "image",
      id: "attachment-1",
      name: "screenshot.png",
      mimeType: "image/png",
      sizeBytes: 1024,
    };
    const decoded = yield* decodeLenientAttachments([image]);
    const encoded = yield* encodeLenientAttachments(decoded);
    assert.deepStrictEqual(encoded, [image]);
  }),
);

it.effect("ChatAttachment decodes persisted image attachments (back-compat)", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeChatAttachment({
      type: "image",
      id: "thread-1-00000000-0000-4000-8000-000000000001",
      name: "diagram.png",
      mimeType: "image/png",
      sizeBytes: 1024,
    });
    assert.strictEqual(parsed.type, "image");
  }),
);

it.effect("ChatAttachment rejects unknown file kinds", () =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(
      decodeChatAttachment({
        type: "file",
        kind: "archive",
        id: "thread-1-00000000-0000-4000-8000-000000000003",
        name: "bundle.zip",
        mimeType: "application/zip",
        sizeBytes: 2048,
      }),
    );
    assert.strictEqual(result._tag, "Failure");
  }),
);

// An app from before Move v2 step 2 decodes
// thread shells with the move schema below, copied from that revision. Every
// new move state must reach it as an optional field it ignores, never as a
// new member of a closed union it reads: one value it can't decode fails its
// whole shell stream.
const BaseThreadMovePhase = Schema.Literals([
  "exporting",
  "awaiting_approval",
  "sending",
  "importing",
]);
const BaseOrchestrationThreadMove = Schema.Struct({
  transferId: Schema.String,
  target: Schema.Struct({ environmentId: Schema.String, label: Schema.String }),
  agent: ModelSelection,
  phase: BaseThreadMovePhase,
  sentBytes: Schema.optional(Schema.Number),
  totalBytes: Schema.optional(Schema.Number),
  cancelRequested: Schema.Boolean,
  startedAt: Schema.String,
  queuedRequestId: Schema.optional(Schema.String),
  movedAway: Schema.optional(Schema.Struct({ threadId: Schema.String, movedAt: Schema.String })),
});

it("an app from before step 2 still reads a move waiting for its target", () => {
  assert.deepStrictEqual(ThreadMovePhase.literals, BaseThreadMovePhase.literals);
  const move = Schema.encodeSync(OrchestrationThreadMove)({
    transferId: ThreadMoveId.make("move-1"),
    target: { environmentId: EnvironmentId.make("environment-mac"), label: "Mac mini" },
    agent: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    phase: "exporting",
    waitingForTarget: true,
    cancelRequested: false,
    startedAt: "2026-11-16T09:00:00.000Z",
    batchId: ThreadMoveBatchId.make("batch-1"),
  });
  const read = Schema.decodeUnknownSync(BaseOrchestrationThreadMove)(move);
  assert.strictEqual(read.phase, "exporting");
});

// What an app from before step 4a decodes of a
// queued move and a check-back: the fields it knew, no more.
const BaseThreadPendingMove = Schema.Struct({
  requestId: Schema.String,
  target: Schema.Struct({ environmentId: Schema.String, label: Schema.String }),
  mode: Schema.Literals(["when-done", "stop-now"]),
  stage: Schema.Literals(["waiting", "quiescing"]),
  requestedAt: Schema.String,
  requestedBy: Schema.Struct({ kind: Schema.Literal("user") }),
});
const BaseOrchestrationCheckBack = Schema.Struct({
  id: Schema.String,
  participantId: Schema.NullOr(Schema.String),
  scheduledFor: Schema.String,
  exact: Schema.Boolean,
  recurring: Schema.Boolean,
  durable: Schema.Boolean,
});

it("an app from before step 4a still reads a move that carries what its thread had going", () => {
  const checkBack = Schema.decodeUnknownSync(OrchestrationCheckBack)({
    id: "job-1",
    participantId: null,
    scheduledFor: "2026-11-17T14:32:00.000Z",
    exact: true,
    recurring: false,
    prompt: "Check CI on #212",
    cron: "32 14 17 11 *",
    durable: false,
  });
  const encodedCheckBack = Schema.encodeSync(OrchestrationCheckBack)(checkBack);
  assert.strictEqual(
    Schema.decodeUnknownSync(BaseOrchestrationCheckBack)(encodedCheckBack).id,
    "job-1",
  );
  const interrupted = { goalActive: true as const, checkBacks: [checkBack] };
  const targetTakes = { threadState: true as const, generalChats: true as const };
  const pending = Schema.encodeSync(ThreadPendingMove)({
    requestId: ThreadMoveRequestId.make("request-1"),
    target: { environmentId: EnvironmentId.make("environment-mac"), label: "Mac mini" },
    mode: "stop-now",
    stage: "quiescing",
    requestedAt: "2026-11-17T14:00:00.000Z",
    requestedBy: { kind: "user" },
    interrupted,
    targetTakes,
  });
  assert.strictEqual(Schema.decodeUnknownSync(BaseThreadPendingMove)(pending).stage, "quiescing");
  const move = Schema.encodeSync(OrchestrationThreadMove)({
    transferId: ThreadMoveId.make("move-1"),
    target: { environmentId: EnvironmentId.make("environment-mac"), label: "Mac mini" },
    agent: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    phase: "exporting",
    cancelRequested: false,
    startedAt: "2026-11-17T14:01:00.000Z",
    interrupted,
    targetTakes,
  });
  assert.strictEqual(
    Schema.decodeUnknownSync(BaseOrchestrationThreadMove)(move).phase,
    "exporting",
  );
});

// What an app or a computer from before step 4b
// decodes of a room's move, a moved-in agent and a computer that takes
// rooms: the fields it knew, no more. A room is never sent to such a computer
// (`moveRooms`), but it still reads the thread shells and descriptors.
const BaseOrchestrationThreadParticipant = Schema.Struct({
  id: Schema.String,
  handle: Schema.String,
  modelSelection: ModelSelection,
  joinedAt: Schema.String,
  leftAt: Schema.NullOr(Schema.String),
  guest: Schema.optional(Schema.Boolean),
});
const BasePeerMovePart = Schema.Struct({
  kind: Schema.Literals(["bundle", "diff", "file", "attachment", "session"]),
  offset: Schema.Number,
  length: Schema.Number,
  sha256: Schema.String,
  path: Schema.optional(Schema.String),
});
const BasePeerDescriptor = Schema.Struct({
  environmentId: Schema.String,
  label: Schema.String,
  moves: Schema.optional(Schema.Boolean),
  moveThreadState: Schema.optional(Schema.Boolean),
});

it("an app or computer from before step 4b still reads a room's move", () => {
  const participantId = ThreadParticipantId.make("6f1d7c2a-1b2c-4d3e-8f90-0a1b2c3d4e5f");
  const agent = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
  const targetTakes = {
    threadState: true as const,
    rooms: true as const,
    outsideWork: true as const,
  };
  const pending = Schema.encodeSync(ThreadPendingMove)({
    requestId: ThreadMoveRequestId.make("request-1"),
    target: { environmentId: EnvironmentId.make("environment-mac"), label: "Mac mini" },
    mode: "when-done",
    stage: "waiting",
    requestedAt: "2026-11-17T14:00:00.000Z",
    requestedBy: { kind: "user" },
    targetTakes,
    roomAgents: [{ participantId, agent }],
  });
  assert.strictEqual(Schema.decodeUnknownSync(BaseThreadPendingMove)(pending).stage, "waiting");
  const move = Schema.encodeSync(OrchestrationThreadMove)({
    transferId: ThreadMoveId.make("move-1"),
    target: { environmentId: EnvironmentId.make("environment-mac"), label: "Mac mini" },
    agent,
    phase: "exporting",
    cancelRequested: false,
    startedAt: "2026-11-17T14:01:00.000Z",
    targetTakes,
    roomAgents: [{ participantId, agent: null }],
  });
  assert.strictEqual(
    Schema.decodeUnknownSync(BaseOrchestrationThreadMove)(move).phase,
    "exporting",
  );
  const participant = Schema.encodeSync(OrchestrationThreadParticipant)({
    id: participantId,
    handle: "Sol",
    modelSelection: agent,
    joinedAt: "2026-11-17T13:00:00.000Z",
    leftAt: null,
    movedIn: true,
    nativeSession: "carried",
  });
  assert.strictEqual(
    Schema.decodeUnknownSync(BaseOrchestrationThreadParticipant)(participant).handle,
    "Sol",
  );
  const part = Schema.encodeSync(PeerMovePart)({
    kind: "session",
    offset: 0,
    length: 10,
    sha256: "abc",
    path: "rollout.jsonl",
    participantId,
  });
  assert.strictEqual(Schema.decodeUnknownSync(BasePeerMovePart)(part).kind, "session");
  const descriptor = Schema.encodeSync(PeerDescriptor)({
    environmentId: EnvironmentId.make("environment-mac"),
    label: "Mac mini",
    platform: "darwin",
    serverVersion: "1.0.0",
    directRoutes: [],
    access: "allowed",
    maxRuntimeMode: "full-access",
    agents: [],
    defaultAgent: null,
    projects: [],
    moves: true,
    moveThreadState: true,
    moveRooms: true,
    moveOutsideWork: true,
  });
  assert.strictEqual(Schema.decodeUnknownSync(BasePeerDescriptor)(descriptor).moves, true);
});

// What an app or a computer from before families moved
// decodes of a family's move, a thread that moved with its
// family, and its manifest: the fields it knew, no more. A family is never
// sent to such a computer (`moveFamilies`), and an app that sends no
// `familySelection` gets the whole family.
const BasePeerMoveGitManifest = Schema.Struct({
  totalBytes: Schema.Number,
  sha256: Schema.String,
  parts: Schema.Array(BasePeerMovePart),
  source: Schema.Struct({ threadId: Schema.String }),
  git: Schema.Struct({ headSha: Schema.String, baseSha: Schema.NullOr(Schema.String) }),
});
const BaseThreadMoveQueueInput = Schema.Struct({
  threadId: Schema.String,
  targetEnvironmentId: Schema.String,
  mode: Schema.Literals(["when-done", "stop-now"]),
});

it("an app or computer from before families moved still reads a family's move", () => {
  const family = { id: ThreadMoveFamilyId.make("family-1"), parentThreadId: ThreadId.make("p") };
  const target = { environmentId: EnvironmentId.make("environment-mac"), label: "Mac mini" };
  const agent = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
  const pending = Schema.encodeSync(ThreadPendingMove)({
    requestId: ThreadMoveRequestId.make("request-1"),
    target,
    mode: "stop-now",
    stage: "quiescing",
    requestedAt: "2026-11-17T14:00:00.000Z",
    requestedBy: { kind: "user" },
    targetTakes: { threadState: true, families: true },
    interrupted: { childRequestsStopped: 2 },
    family,
  });
  assert.strictEqual(Schema.decodeUnknownSync(BaseThreadPendingMove)(pending).stage, "quiescing");
  const move = Schema.encodeSync(OrchestrationThreadMove)({
    transferId: ThreadMoveId.make("move-1"),
    target,
    agent,
    phase: "importing",
    cancelRequested: false,
    startedAt: "2026-11-17T14:01:00.000Z",
    family,
  });
  assert.strictEqual(
    Schema.decodeUnknownSync(BaseOrchestrationThreadMove)(move).phase,
    "importing",
  );
  const manifest = Schema.encodeSync(PeerMoveGitManifest)({
    totalBytes: 0,
    sha256: "x",
    parts: [],
    source: {
      environmentId: EnvironmentId.make("environment-windows"),
      environmentLabel: "Windows PC",
      threadId: ThreadId.make("c"),
    },
    project: { canonicalKey: "example.com/repo", title: "Threadlines" },
    git: { headSha: "h", branch: "main", baseSha: null },
    thread: {
      title: "Fix tests",
      runtimeMode: "auto-accept-edits",
      interactionMode: "default",
      messages: [
        {
          messageId: MessageId.make("m-1"),
          role: "user",
          text: "Tests pass now.",
          turnId: null,
          fromThread: {
            threadId: ThreadId.make("c"),
            requestId: ChildRequestId.make("r-1"),
            kind: "report",
          },
          createdAt: "2026-11-17T13:00:00.000Z",
        },
      ],
      activities: [],
    },
    agent,
    summary: { messageCount: 1, trackedFiles: 0, untrackedFiles: 0, unpushedCommits: 0 },
    family: { ...family, sharesCheckoutOf: ThreadId.make("p"), stayed: [{ title: "Review" }] },
  });
  assert.strictEqual(Schema.decodeUnknownSync(BasePeerMoveGitManifest)(manifest).totalBytes, 0);
  const queued = Schema.encodeSync(ThreadMoveQueueInput)({
    threadId: ThreadId.make("p"),
    targetEnvironmentId: EnvironmentId.make("environment-mac"),
    mode: "when-done",
    familySelection: "explicit",
    children: [ThreadId.make("c")],
  });
  assert.strictEqual(Schema.decodeUnknownSync(BaseThreadMoveQueueInput)(queued).mode, "when-done");
  const descriptor = Schema.encodeSync(PeerDescriptor)({
    environmentId: EnvironmentId.make("environment-mac"),
    label: "Mac mini",
    platform: "darwin",
    serverVersion: "1.0.0",
    directRoutes: [],
    access: "allowed",
    maxRuntimeMode: "full-access",
    agents: [],
    defaultAgent: null,
    projects: [],
    moves: true,
    moveFamilies: true,
  });
  assert.strictEqual(Schema.decodeUnknownSync(BasePeerDescriptor)(descriptor).moves, true);
});

// What an app or a computer from before threads crossed the link they came
// over decodes of that move: the fields
// it knew, no more. A child alone and a thread going home are never sent to
// such a computer (`moveLinkLineage`), but it still reads descriptors, move
// answers, previews and a parent's record of its children.
const BasePeerMoveState = Schema.Struct({
  status: Schema.Literals([
    "awaiting_approval",
    "receiving",
    "staged_awaiting_approval",
    "importing",
    "committed",
    "aborted",
  ]),
  bytesReceived: Schema.Number,
  threadId: Schema.optional(Schema.String),
});
const BaseThreadRemoteChildUpdatedPayload = Schema.Struct({
  threadId: Schema.String,
  child: Schema.Struct({ environmentId: Schema.String, threadId: Schema.String }),
  updatedAt: Schema.String,
});
const BaseThreadMovePreview = Schema.Struct({
  family: Schema.optional(
    Schema.Struct({
      parent: Schema.optional(Schema.Struct({ threadId: Schema.String, title: Schema.String })),
      children: Schema.Array(Schema.Struct({ threadId: Schema.String })),
      remoteChildren: Schema.Array(Schema.Struct({ label: Schema.String })),
    }),
  ),
  targets: Schema.Array(Schema.Struct({ environmentId: Schema.String, label: Schema.String })),
});

it("an app or computer from before threads crossed their link still reads that move", () => {
  const environmentId = EnvironmentId.make("environment-mac");
  const state = Schema.encodeSync(PeerMoveState)({
    status: "committed",
    bytesReceived: 10,
    threadId: ThreadId.make("there"),
    keptParent: true,
  });
  assert.strictEqual(Schema.decodeUnknownSync(BasePeerMoveState)(state).threadId, "there");
  const manifest = Schema.encodeSync(PeerMoveGitManifest)({
    totalBytes: 0,
    sha256: "x",
    parts: [],
    source: {
      environmentId: EnvironmentId.make("environment-windows"),
      environmentLabel: "Windows PC",
      threadId: ThreadId.make("c"),
    },
    project: { canonicalKey: "example.com/repo", title: "Threadlines" },
    git: { headSha: "h", branch: "main", baseSha: null },
    thread: {
      title: "Fix tests",
      runtimeMode: "auto-accept-edits",
      interactionMode: "default",
      messages: [],
      activities: [],
    },
    agent: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    summary: { messageCount: 0, trackedFiles: 0, untrackedFiles: 0, unpushedCommits: 0 },
    linkLineage: { remoteParent: { threadId: ThreadId.make("p"), title: "Ship it" } },
  });
  assert.strictEqual(Schema.decodeUnknownSync(BasePeerMoveGitManifest)(manifest).sha256, "x");
  const removed = Schema.encodeSync(ThreadRemoteChildUpdatedPayload)({
    threadId: ThreadId.make("p"),
    child: {
      environmentId,
      label: "Mac mini",
      threadId: ThreadId.make("there"),
      handle: "Agent",
      title: "Fix tests",
      attachmentEpoch: 0,
      cachedStatus: "idle",
      updatedAt: "2026-11-17T14:00:00.000Z",
    },
    removed: true,
    updatedAt: "2026-11-17T14:00:00.000Z",
  });
  assert.strictEqual(
    Schema.decodeUnknownSync(BaseThreadRemoteChildUpdatedPayload)(removed).child.threadId,
    "there",
  );
  const preview = Schema.encodeSync(ThreadMovePreview)({
    family: {
      parent: { threadId: ThreadId.make("p"), title: "Ship it", familySize: 3 },
      children: [],
      remoteChildren: [],
    },
    targets: [
      {
        environmentId,
        label: "Mac mini",
        agents: [],
        aloneRefusal:
          "Update Threadlines on Mac mini to move it without the thread that started it.",
      },
    ],
  });
  assert.strictEqual(
    Schema.decodeUnknownSync(BaseThreadMovePreview)(preview).family?.parent?.title,
    "Ship it",
  );
  const descriptor = Schema.encodeSync(PeerDescriptor)({
    environmentId,
    label: "Mac mini",
    platform: "darwin",
    serverVersion: "1.0.0",
    directRoutes: [],
    access: "allowed",
    maxRuntimeMode: "full-access",
    agents: [],
    defaultAgent: null,
    projects: [],
    moves: true,
    moveFamilies: true,
    moveLinkLineage: true,
  });
  assert.strictEqual(Schema.decodeUnknownSync(BasePeerDescriptor)(descriptor).moves, true);
});
