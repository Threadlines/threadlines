/**
 * Native swarm snapshots and RPC payloads for providers that coordinate a
 * shared message board and roster on disk (Antigravity's `/swarm`).
 *
 * Every roster member and channel carries a separate lookup id and display
 * label so secret scrubbing can redact display text without breaking filters,
 * references, or member transcript lookups.
 */
import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const SwarmMemberState = Schema.Literals(["working", "waiting", "stopped", "killed"]);
export type SwarmMemberState = typeof SwarmMemberState.Type;

export const SwarmChannel = Schema.Struct({
  /** Raw channel id for filtering. */
  id: TrimmedNonEmptyString,
  /** Display channel label, scrubbed before leaving the server. */
  label: TrimmedNonEmptyString,
});
export type SwarmChannel = typeof SwarmChannel.Type;

export const SwarmMention = Schema.Struct({
  /** Raw roster id for filtering or opening a member transcript. */
  id: TrimmedNonEmptyString,
  /** Display handle without `@`, scrubbed before leaving the server. */
  label: TrimmedNonEmptyString,
});
export type SwarmMention = typeof SwarmMention.Type;

export const SwarmMember = Schema.Struct({
  /** Raw roster key for RPC lookup and filtering. */
  id: TrimmedNonEmptyString,
  /** Display handle without `@`, scrubbed before leaving the server. */
  name: TrimmedNonEmptyString,
  conversationId: TrimmedNonEmptyString,
  /** Display role (`coordinator`, `worker`, `narrator`, `monitor`, or custom). */
  role: TrimmedNonEmptyString,
  isCoordinator: Schema.Boolean,
  /** True for narrator/monitor role workers excluded from task-worker counts. */
  isRoleWorker: Schema.Boolean,
  state: SwarmMemberState,
  model: Schema.optional(TrimmedNonEmptyString),
  wakeMode: Schema.optional(TrimmedNonEmptyString),
  workspace: Schema.optional(TrimmedNonEmptyString),
  unreadCount: NonNegativeInt,
  postCount: NonNegativeInt,
  latestActivity: Schema.optional(TrimmedNonEmptyString),
  lastError: Schema.optional(TrimmedNonEmptyString),
  /** True only for verified non-coordinator members whose transcript may be opened. */
  canOpenTranscript: Schema.Boolean,
});
export type SwarmMember = typeof SwarmMember.Type;

export const SwarmBoardPost = Schema.Struct({
  seq: NonNegativeInt,
  /** Raw roster key for filtering. */
  agentId: TrimmedNonEmptyString,
  /** Display handle without `@`, scrubbed before leaving the server. */
  agent: TrimmedNonEmptyString,
  /** Raw channel key for filtering (`main` by default). */
  channelId: TrimmedNonEmptyString,
  /** Display channel label, scrubbed before leaving the server. */
  channel: TrimmedNonEmptyString,
  text: Schema.String,
  time: Schema.optional(TrimmedNonEmptyString),
  kind: Schema.optional(TrimmedNonEmptyString),
  mentions: Schema.Array(SwarmMention),
  mentionsAll: Schema.Boolean,
});
export type SwarmBoardPost = typeof SwarmBoardPost.Type;

export const SwarmOverviewRef = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("seq"),
    seq: NonNegativeInt,
  }),
  Schema.Struct({
    kind: Schema.Literal("member"),
    memberId: TrimmedNonEmptyString,
    memberLabel: TrimmedNonEmptyString,
  }),
]);
export type SwarmOverviewRef = typeof SwarmOverviewRef.Type;

export const SwarmOverviewPhase = Schema.Struct({
  label: TrimmedNonEmptyString,
  index: NonNegativeInt,
  total: NonNegativeInt,
});
export type SwarmOverviewPhase = typeof SwarmOverviewPhase.Type;

export const SwarmOverviewAttentionKind = Schema.Literals([
  "decision",
  "failure",
  "review",
  "stuck",
  "quota",
  "error",
  "fyi",
]);
export type SwarmOverviewAttentionKind = typeof SwarmOverviewAttentionKind.Type;

export const SwarmOverviewAttentionSeverity = Schema.Literals(["high", "med", "low"]);
export type SwarmOverviewAttentionSeverity = typeof SwarmOverviewAttentionSeverity.Type;

export const SwarmOverviewAttention = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: SwarmOverviewAttentionKind,
  severity: SwarmOverviewAttentionSeverity,
  title: TrimmedNonEmptyString,
  why: Schema.optional(TrimmedNonEmptyString),
  refs: Schema.Array(SwarmOverviewRef),
});
export type SwarmOverviewAttention = typeof SwarmOverviewAttention.Type;

export const SwarmOverviewWorkstreamState = Schema.Literals([
  "queued",
  "active",
  "blocked",
  "review",
  "done",
  "failed",
]);
export type SwarmOverviewWorkstreamState = typeof SwarmOverviewWorkstreamState.Type;

export const SwarmOverviewWorkstream = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  owners: Schema.Array(SwarmMention),
  state: SwarmOverviewWorkstreamState,
  note: Schema.optional(TrimmedNonEmptyString),
  refs: Schema.Array(SwarmOverviewRef),
});
export type SwarmOverviewWorkstream = typeof SwarmOverviewWorkstream.Type;

export const SwarmOverviewNote = Schema.Struct({
  id: TrimmedNonEmptyString,
  text: TrimmedNonEmptyString,
  refs: Schema.Array(SwarmOverviewRef),
});
export type SwarmOverviewNote = typeof SwarmOverviewNote.Type;

export const SwarmOverview = Schema.Struct({
  asOfSeq: Schema.optional(NonNegativeInt),
  updatedAt: Schema.optional(TrimmedNonEmptyString),
  headline: Schema.optional(TrimmedNonEmptyString),
  phase: Schema.optional(SwarmOverviewPhase),
  attention: Schema.Array(SwarmOverviewAttention),
  workstreams: Schema.Array(SwarmOverviewWorkstream),
  milestones: Schema.Array(SwarmOverviewNote),
  risks: Schema.Array(SwarmOverviewNote),
  stale: Schema.Boolean,
});
export type SwarmOverview = typeof SwarmOverview.Type;

export const SwarmSnapshot = Schema.Struct({
  /** Stable id within the thread (distinguishes multiple swarms in a room). */
  swarmId: TrimmedNonEmptyString,
  /** True while the coordinator session is live in memory; false for persisted last-recorded data. */
  sessionLive: Schema.Boolean,
  title: Schema.optional(TrimmedNonEmptyString),
  coordinatorId: Schema.optional(TrimmedNonEmptyString),
  coordinatorName: Schema.optional(TrimmedNonEmptyString),
  headSeq: NonNegativeInt,
  members: Schema.Array(SwarmMember),
  /** True when members.json exceeded the read cap or byte budget. */
  membersTruncated: Schema.Boolean,
  totalRosterEntries: NonNegativeInt,
  channels: Schema.Array(SwarmChannel),
  posts: Schema.Array(SwarmBoardPost),
  /** True when older posts precede the loaded board tail. */
  postsTruncated: Schema.Boolean,
  /** Specific post found outside the recent tail when `aroundSeq` was requested. */
  targetPost: Schema.optional(SwarmBoardPost),
  /** True when `aroundSeq` was requested and not found within the bounded scan. */
  targetSeqMissing: Schema.optional(Schema.Boolean),
  overview: Schema.optional(SwarmOverview),
  activeWorkerCount: NonNegativeInt,
  totalWorkerCount: NonNegativeInt,
  updatedAt: Schema.optional(TrimmedNonEmptyString),
});
export type SwarmSnapshot = typeof SwarmSnapshot.Type;

export const SwarmReadStateInput = Schema.Struct({
  threadId: ThreadId,
  /** Optional swarm id to narrow the read (e.g. when looking up `aroundSeq`). */
  swarmId: Schema.optional(TrimmedNonEmptyString),
  postLimit: Schema.optional(PositiveInt),
  /** Optional board sequence number to locate when jumping from an Overview ref. */
  aroundSeq: Schema.optional(NonNegativeInt),
});
export type SwarmReadStateInput = typeof SwarmReadStateInput.Type;

export const SwarmReadStateResult = Schema.Struct({
  swarms: Schema.Array(SwarmSnapshot),
});
export type SwarmReadStateResult = typeof SwarmReadStateResult.Type;

export const SwarmReadMemberTranscriptInput = Schema.Struct({
  threadId: ThreadId,
  swarmId: TrimmedNonEmptyString,
  memberId: TrimmedNonEmptyString,
  limit: Schema.optional(NonNegativeInt),
  offset: Schema.optional(NonNegativeInt),
  fromEnd: Schema.optional(Schema.Boolean),
});
export type SwarmReadMemberTranscriptInput = typeof SwarmReadMemberTranscriptInput.Type;

export class SwarmRequestError extends Schema.TaggedError<SwarmRequestError>()(
  "SwarmRequestError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
