import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  ChatAttachmentListLenient,
  CodexInlineVisualizationReadInput,
  ModelSelection,
  OrchestrationCheckBack,
  OrchestrationThreadMove,
  OrchestrationThreadParticipant,
  ThreadMovePhase,
  ThreadPendingMove,
  ThreadRemoteChildUpdatedPayload,
  ThreadCreatedPayload,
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

const decodeThreadCreatedPayload = Schema.decodeUnknownEffect(ThreadCreatedPayload);
const decodeCodexInlineVisualizationReadInput = Schema.decodeUnknownEffect(
  CodexInlineVisualizationReadInput,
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
