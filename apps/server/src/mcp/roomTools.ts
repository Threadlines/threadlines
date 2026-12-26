/**
 * The room tools, described to a model.
 *
 * As with the browser tools, these sentences are the whole interface. Each
 * says what the tool does and what the other agent sees, because that is the
 * part a model gets wrong: an independent review is independent only if the
 * model leaves its own conclusions out of the request, and a hand-off works
 * only if the model then ends its turn.
 *
 * Every tool answers with an `outcome`, never an error, for anything the room
 * decides (busy, the limit, a refusal): those are answers an agent can act
 * on. Agents are named by participant id, key, or an unambiguous name.
 */
import {
  MAX_LIVE_SIDE_TURNS,
  OrchestrationAgentRequestStatus,
  RoomAgentRequestOutcome,
} from "@threadlines/contracts";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import type { McpInvocationScope } from "./McpSessionRegistry.ts";
import { ROOM_DIFF_VIEWS } from "./roomGit.ts";
import { ROOM_HISTORY_MAX_LIMIT } from "./roomHistory.ts";
import { loadedOnDemand, loadedUpFront } from "./toolLoading.ts";

/**
 * Who called a room tool, from the credential the request arrived with (see
 * McpSessionRegistry). Provided per request by the room endpoint.
 */
export class McpRoomInvocation extends Context.Service<McpRoomInvocation, McpInvocationScope>()(
  "@threadlines/server/mcp/McpRoomInvocation",
) {}

const AgentName = Schema.String.annotate({
  description: "Agent key, participantId, or unambiguous name from room_agents.",
});

const AgentLabel = Schema.Struct({ key: Schema.String, name: Schema.String });

/**
 * Outcomes a request can end with, as the calling agent sees them.
 * `continuing`: the call stopped waiting (out of time, or the user wrote to the
 * caller) and the answer will come as a message.
 */
const RequestOutcome = Schema.Literals([
  "answered",
  "continuing",
  "failed",
  "stopped",
  "timeout",
  "busy",
  "refused",
]);

const RoomAnswerFields = {
  outcome: RequestOutcome,
  /** Why, for anything but `answered`. */
  detail: Schema.optional(Schema.String),
  agent: Schema.optional(AgentLabel),
  requestId: Schema.optional(Schema.String),
  sideTurnId: Schema.optional(Schema.String),
  /** The answer, bounded; the full text is in the chat. */
  answer: Schema.optional(Schema.String),
  answerClipped: Schema.optional(Schema.Boolean),
  answerMessageId: Schema.optional(Schema.String),
};

/** One agent's part of a review asked of several. */
export const RoomReviewEntry = Schema.Struct(RoomAnswerFields);
export type RoomReviewEntry = typeof RoomReviewEntry.Type;

export const RoomAnswerResult = Schema.Struct({
  ...RoomAnswerFields,
  /**
   * A review asked of several agents (`agents`): each one's result, in the
   * order asked. `outcome` then sums them up.
   */
  reviews: Schema.optional(Schema.Array(RoomReviewEntry)),
});
export type RoomAnswerResult = typeof RoomAnswerResult.Type;

export const RoomHandOffResult = Schema.Struct({
  outcome: Schema.Literals(["queued", "failed", "busy", "refused"]),
  detail: Schema.optional(Schema.String),
  agent: Schema.optional(AgentLabel),
  requestId: Schema.optional(Schema.String),
});
export type RoomHandOffResult = typeof RoomHandOffResult.Type;

export const RoomAgentsResult = Schema.Struct({
  outcome: Schema.Literals(["ok", "refused"]),
  detail: Schema.optional(Schema.String),
  agents: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      participantId: Schema.NullOr(Schema.String),
      name: Schema.String,
      model: Schema.String,
      /** The level it works at. An agent that couldn't see it invited a second one to be sure. */
      reasoning: Schema.optional(Schema.String),
      status: Schema.Literals(["working", "answering", "idle"]),
      /** Can answer a question from its own conversation on the side. */
      canAnswer: Schema.Boolean,
      canReview: Schema.Boolean,
      reviewAccess: Schema.optional(Schema.Literals(["checkout", "snapshot"])),
      /**
       * Whether it can use the room tools itself: `attached`, `unavailable`
       * (its provider cannot reach them from where it runs), or `next_turn`
       * (it gets them the next time it works).
       */
      roomTools: Schema.Literals(["attached", "unavailable", "next_turn"]),
      you: Schema.Boolean,
    }),
  ),
});
export type RoomAgentsResult = typeof RoomAgentsResult.Type;

export const RoomHistoryResult = Schema.Struct({
  outcome: Schema.Literals(["ok", "refused"]),
  detail: Schema.optional(Schema.String),
  messages: Schema.Array(
    Schema.Struct({
      messageId: Schema.String,
      sequence: Schema.Number,
      at: Schema.String,
      author: Schema.String,
      to: Schema.optional(Schema.String),
      origin: Schema.Literals(["user", "agent"]),
      requestKind: Schema.optional(Schema.String),
      requestStatus: Schema.optional(OrchestrationAgentRequestStatus),
      requestOutcome: Schema.optional(RoomAgentRequestOutcome),
      notSent: Schema.optional(Schema.Boolean),
      onTheSide: Schema.optional(Schema.Boolean),
      text: Schema.String,
      clipped: Schema.optional(Schema.Boolean),
      nextOffset: Schema.optional(Schema.Number),
      streaming: Schema.optional(Schema.Boolean),
      attachments: Schema.optional(
        Schema.Array(
          Schema.Struct({
            type: Schema.String,
            name: Schema.String,
            mimeType: Schema.String,
            sizeBytes: Schema.Number,
          }),
        ),
      ),
    }),
  ),
  /** Pass as `before` for older messages; null when there are none. */
  before: Schema.NullOr(Schema.Number),
});
export type RoomHistoryResult = typeof RoomHistoryResult.Type;

export const RoomDiffResult = Schema.Struct({
  outcome: Schema.Literals(["ok", "refused", "failed"]),
  detail: Schema.optional(Schema.String),
  view: Schema.optional(Schema.String),
  base: Schema.optional(Schema.String),
  head: Schema.optional(Schema.String),
  output: Schema.optional(Schema.String),
  truncated: Schema.optional(Schema.Boolean),
});
export type RoomDiffResult = typeof RoomDiffResult.Type;

export const RoomAvailableAgentsResult = Schema.Struct({
  outcome: Schema.Literals(["ok", "refused"]),
  detail: Schema.optional(Schema.String),
  /** `ask`: the user decides each invite; `auto`: invites start without asking. */
  invites: Schema.optional(Schema.Literals(["ask", "auto"])),
  providers: Schema.Array(
    Schema.Struct({
      provider: Schema.String,
      name: Schema.String,
      /** How it is paid for: "Codex · ChatGPT Pro Subscription". */
      billing: Schema.String,
      /** Billed per use (an API key) rather than by a plan's limits. */
      perUse: Schema.Boolean,
      models: Schema.Array(
        Schema.Struct({
          /** Pass as room_invite's `agent`. */
          key: Schema.String,
          name: Schema.String,
          /** Already in this thread: ask it with room_review instead. */
          inThread: Schema.Boolean,
          /** Its reasoning levels, for room_invite's `reasoning`. */
          reasoning: Schema.optional(Schema.Array(Schema.String)),
        }),
      ),
    }),
  ),
});
export type RoomAvailableAgentsResult = typeof RoomAvailableAgentsResult.Type;

export const RoomInviteResult = Schema.Struct({
  /**
   * `asked_user`: the user decides; `started`: the review is running
   * (invites need no approval here). Either way its review comes back to you
   * as a message (into your turn if you are still working), if it runs.
   */
  outcome: Schema.Literals(["asked_user", "started", "failed", "busy", "refused"]),
  detail: Schema.optional(Schema.String),
  agent: Schema.optional(AgentLabel),
  /** The reasoning level it reviews at, when the invite named one. */
  reasoning: Schema.optional(Schema.String),
  requestId: Schema.optional(Schema.String),
});
export type RoomInviteResult = typeof RoomInviteResult.Type;

export const RoomReviewBasisParameter = Schema.Union([
  Schema.Literal("uncommitted"),
  Schema.Struct({
    base: Schema.String.annotate({
      description: "Branch, tag, or commit for base..HEAD.",
    }),
  }),
]);

const readsRoom = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.OpenWorld, false) as T;

const asksAgent = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.OpenWorld, false) as T;

export const RoomAgentsTool = loadedUpFront(
  readsRoom(
    Tool.make("room_agents", {
      description:
        "List room agents, their reasoning level, and who can answer or review. Snapshot reviewers can only inspect the supplied diff.",
      success: RoomAgentsResult,
    }).annotate(Tool.Title, "List the room's agents"),
  ),
);

export const RoomAskTool = loadedUpFront(
  asksAgent(
    Tool.make("room_ask", {
      description:
        "Ask another room agent a read-only question (it sees room conversation). Long answers or user interruptions return `continuing` and arrive later as a message. Up to 3 side answers at once.",
      parameters: Schema.Struct({
        agent: AgentName,
        question: Schema.String.annotate({ description: "Question to ask." }),
      }),
      success: RoomAnswerResult,
    }).annotate(Tool.Title, "Ask another agent"),
  ),
);

export const RoomReviewTool = loadedOnDemand(
  asksAgent(
    Tool.make("room_review", {
      description:
        "Request a fresh, independent code review from one agent (`agent`) or 2-3 agents in parallel (`agents`, returning `reviews`). Reviewer sees no room history, only `request` and code; omit your conclusions. `basis` defaults to uncommitted changes or `{ base }` for base..HEAD. Returns immediately. Each review arrives as a message when ready. Check reviews for unavailable agents. Set wait to true to wait here instead.",
      parameters: Schema.Struct({
        agent: Schema.optionalKey(AgentName),
        agents: Schema.optionalKey(
          Schema.Array(Schema.String).annotate({
            description: `2-${MAX_LIVE_SIDE_TURNS} agents from room_agents to review in parallel instead of \`agent\`.`,
          }),
        ),
        request: Schema.String.annotate({
          description:
            "Goal, requirements, and what to check (omit conclusions). Write the brief here, not in a file.",
        }),
        title: Schema.optionalKey(
          Schema.String.annotate({
            description:
              "Always give one: what is under review in 3-6 words, shown to the user in place of `request`.",
          }),
        ),
        wait: Schema.optionalKey(Schema.Boolean),
        basis: Schema.optionalKey(RoomReviewBasisParameter),
      }),
      success: RoomAnswerResult,
    }).annotate(Tool.Title, "Get an independent review"),
  ),
);

export const RoomHandOffTool = loadedOnDemand(
  asksAgent(
    Tool.make("room_hand_off", {
      description:
        "Hand the next working turn to another room agent (it sees room conversation and can edit). End your turn after calling; its reply comes back as a message.",
      parameters: Schema.Struct({
        agent: AgentName,
        message: Schema.String.annotate({ description: "What it should do." }),
      }),
      success: RoomHandOffResult,
    }).annotate(Tool.Title, "Hand off to another agent"),
  ),
);

export const RoomHistoryTool = loadedUpFront(
  readsRoom(
    Tool.make("room_history", {
      description: `Room messages oldest first, including side answers. Use before, limit (max ${ROOM_HISTORY_MAX_LIMIT}) or query. For full text use messageId alone, then repeat with offset=nextOffset until absent.`,
      parameters: Schema.Struct({
        before: Schema.optionalKey(Schema.Finite),
        limit: Schema.optionalKey(Schema.Finite),
        query: Schema.optionalKey(Schema.String),
        messageId: Schema.optionalKey(Schema.String),
        offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      }),
      success: RoomHistoryResult,
    }).annotate(Tool.Title, "Read earlier room messages"),
  ),
);

export const RoomDiffTool = loadedUpFront(
  readsRoom(
    Tool.make("room_diff", {
      description:
        "Read-only git views of this checkout: `status`, `diff` / `diff_stat` (uncommitted, or from `base` to HEAD), `log` (last 20, or from `base`; optional `search` for `-S`, plus `regex: true` for `-G`), `show` (`base` or HEAD; `rev:path` reads a file or folder), `blame` (`path` required, optional `base`, `startLine`/`endLine`), `grep` (`search` or regex in the current files; use this, not `log`, to find callers). `base` is a revision, or for `diff` and `log` also a range (`a..b`, `a...b`). `path` narrows to a relative path.",
      parameters: Schema.Struct({
        view: Schema.Literals(ROOM_DIFF_VIEWS),
        base: Schema.optionalKey(Schema.String),
        path: Schema.optionalKey(Schema.String),
        search: Schema.optionalKey(Schema.String),
        regex: Schema.optionalKey(Schema.Boolean),
        startLine: Schema.optionalKey(Schema.Finite),
        endLine: Schema.optionalKey(Schema.Finite),
      }),
      success: RoomDiffResult,
    }).annotate(Tool.Title, "Read the checkout's changes"),
  ),
);

export const RoomAvailableAgentsTool = loadedOnDemand(
  readsRoom(
    Tool.make("room_available_agents", {
      description:
        "List other models available for room_invite: signed-in providers, billing, models, reasoning levels, and which are already in this thread.",
      success: RoomAvailableAgentsResult,
    }).annotate(Tool.Title, "List agents that could be brought in"),
  ),
);

export const RoomInviteTool = loadedOnDemand(
  asksAgent(
    Tool.make("room_invite", {
      description:
        "Bring another model into this thread for a fresh, independent review (for risky changes or hard bugs, not routine work). Reviewer sees only `request` and code; omit your conclusions. `basis` defaults to uncommitted or `{ base }`. Returns immediately (keep working or end your turn); review arrives as a message if approved. If declined, do not ask again.",
      parameters: Schema.Struct({
        agent: Schema.String.annotate({
          description: "Model key or unambiguous name from room_available_agents.",
        }),
        request: Schema.String.annotate({
          description:
            "Goal, requirements, and what to check (omit conclusions). Write the brief here, not in a file.",
        }),
        reason: Schema.String.annotate({
          description: "One short sentence shown to the user.",
        }),
        suggestion: Schema.optionalKey(Schema.Literals(["review", "teammate"])),
        reasoning: Schema.optionalKey(
          Schema.String.annotate({
            description: "Reasoning level from room_available_agents; omit for default.",
          }),
        ),
        basis: Schema.optionalKey(RoomReviewBasisParameter),
      }),
      success: RoomInviteResult,
    }).annotate(Tool.Title, "Ask the user to bring in another agent"),
  ),
);

export const RoomToolkit = Toolkit.make(
  loadedOnDemand(
    readsRoom(
      Tool.make("setup_status", {
        description:
          "Check this worktree's setup script before installing dependencies. Returns the exit code and recent output on failure.",
        success: Schema.Struct({
          status: Schema.String,
          exitCode: Schema.optional(Schema.Number),
          detail: Schema.optional(Schema.String),
        }),
      }).annotate(Tool.Title, "Check worktree setup"),
    ),
  ),
  RoomAgentsTool,
  RoomAskTool,
  RoomReviewTool,
  RoomHandOffTool,
  RoomHistoryTool,
  RoomDiffTool,
  RoomAvailableAgentsTool,
  RoomInviteTool,
);
