/**
 * The thread tools, described to a model (child threads).
 *
 * They live on the room endpoint beside the room tools and follow the same
 * house rules (roomTools.ts): every decision is an `outcome`, never an
 * error, and no tool waits on another thread's work. A started or messaged
 * thread's answer comes back as a message after the caller's turn, so each
 * description that starts work says to end the turn rather than wait; a
 * model left to guess polls.
 */
import {
  AgentThreadAgent,
  AgentThreadReadResult,
  AgentThreadStatusWord,
  AgentThreadSummary,
  CHILD_THREADS_PER_CALL,
  NonNegativeInt,
  RuntimeMode,
} from "@threadlines/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import { loadedOnDemand } from "./toolLoading.ts";

/** How a thread is doing, in one word an agent can act on (shared with linked computers). */
export const ThreadStatusWord = AgentThreadStatusWord;
export type ThreadStatusWord = typeof ThreadStatusWord.Type;

const ThreadSummary = AgentThreadSummary;
export type ThreadSummary = typeof ThreadSummary.Type;

/** An agent's model as thread_agents shows it; `reasoning` absent: its provider's default. */
const RoomAgentModel = Schema.Struct({
  instanceId: Schema.String,
  model: Schema.String,
  reasoning: Schema.optional(Schema.String),
});

export const ThreadAgentsResult = Schema.Struct({
  outcome: Schema.Literals(["ok", "off", "not_allowed", "refused"]),
  detail: Schema.optional(Schema.String),
  /** `ask`: the user approves each start; `auto`: threads start at once. */
  approval: Schema.optional(Schema.Literals(["ask", "auto"])),
  /** What a thread runs on when `agent` is left out: your own model and reasoning. */
  yours: Schema.optional(RoomAgentModel),
  /**
   * The other agents in this room, each with the reasoning the user set for
   * it. A thread you start on one of their models runs at that reasoning.
   */
  room: Schema.optional(
    Schema.Array(Schema.Struct({ name: Schema.String, ...RoomAgentModel.fields })),
  ),
  agents: Schema.Array(AgentThreadAgent),
  /** Providers that are set up but can't take a thread now, and why. */
  unavailable: Schema.Array(
    Schema.Struct({ instanceId: Schema.String, name: Schema.String, reason: Schema.String }),
  ),
  /**
   * Linked computers a thread can be started on (thread_start's `computer`),
   * with their own agents. `reachable: false`: offline right now; its agents
   * are as last seen.
   */
  computers: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        environmentId: Schema.String,
        reachable: Schema.Boolean,
        agents: Schema.Array(AgentThreadAgent),
      }),
    ),
  ),
  /** With no linked computers: where the user links one. */
  computersNote: Schema.optional(Schema.String),
});
export type ThreadAgentsResult = typeof ThreadAgentsResult.Type;

export const ThreadStartResult = Schema.Struct({
  /**
   * `started`: they are being set up now. `asked_user`: the user decides
   * first. `unavailable_agent`: a requested agent can't take a thread.
   */
  outcome: Schema.Literals([
    "started",
    "asked_user",
    "off",
    "not_allowed",
    "unavailable_agent",
    "refused",
    "failed",
  ]),
  detail: Schema.optional(Schema.String),
  threads: Schema.optional(
    Schema.Array(
      Schema.Struct({
        threadId: Schema.String,
        title: Schema.String,
        model: Schema.String,
        /** The reasoning level it runs at; absent: its provider's default. */
        reasoning: Schema.optional(Schema.String),
        /**
         * `worktree`: its own new worktree. `project_folder`: shares the
         * project folder. `checkout`: works in the checkout of the thread its
         * `checkout` named. `remote`: on a linked computer, in its own checkout.
         */
        workspace: Schema.Literals(["worktree", "project_folder", "checkout", "remote"]),
        /** The linked computer it runs on; absent: this one. */
        computer: Schema.optional(Schema.String),
        /**
         * The access it runs with: never more than yours, so lower than you
         * asked for when you asked for more.
         */
        access: Schema.optional(RuntimeMode),
      }),
    ),
  ),
});
export type ThreadStartResult = typeof ThreadStartResult.Type;

export const ThreadListResult = Schema.Struct({
  outcome: Schema.Literals(["ok", "off", "not_allowed", "refused"]),
  detail: Schema.optional(Schema.String),
  threads: Schema.Array(ThreadSummary),
});
export type ThreadListResult = typeof ThreadListResult.Type;

export const ThreadReadResult = AgentThreadReadResult;
export type ThreadReadResult = typeof ThreadReadResult.Type;

export const ThreadSendResult = Schema.Struct({
  /** A lead's one-way pass may require a decision before it enters the target's queue. */
  outcome: Schema.Literals([
    "sent",
    /** In the thread's running turn, with `steer`. */
    "steered",
    "queued",
    "asked_user",
    "denied",
    "not_yours",
    "off",
    "not_allowed",
    "refused",
    "failed",
  ]),
  detail: Schema.optional(Schema.String),
  threadId: Schema.optional(Schema.String),
  requestId: Schema.optional(Schema.String),
  /**
   * False for a lead chat's pass to a thread it did not start
   * because the reply stays in the destination thread.
   */
  reportsBack: Schema.optional(Schema.Boolean),
});
export type ThreadSendResult = typeof ThreadSendResult.Type;

export const ThreadStopResult = Schema.Struct({
  outcome: Schema.Literals([
    "stopped",
    "not_running",
    "not_yours",
    "off",
    "not_allowed",
    "refused",
    "failed",
  ]),
  detail: Schema.optional(Schema.String),
  threadId: Schema.optional(Schema.String),
});
export type ThreadStopResult = typeof ThreadStopResult.Type;

export const ThreadWrapResult = Schema.Struct({
  outcome: Schema.Literals(["ok", "off", "not_allowed", "refused"]),
  detail: Schema.optional(Schema.String),
  /** With `ok`: one entry per thread named, in the order given. */
  threads: Schema.optional(
    Schema.Array(
      Schema.Struct({
        threadId: Schema.String,
        /** `working`: it is still at work or waiting for the user, so it stays. */
        outcome: Schema.Literals(["wrapped", "working", "not_yours", "refused", "failed"]),
        detail: Schema.optional(Schema.String),
      }),
    ),
  ),
});
export type ThreadWrapResult = typeof ThreadWrapResult.Type;

/** A recorded request still needs the user's answer in the app. */
export const ThreadRequestActionResult = Schema.Struct({
  outcome: Schema.Literals(["requested", "off", "not_allowed", "refused", "failed"]),
  detail: Schema.String,
});
export type ThreadRequestActionResult = typeof ThreadRequestActionResult.Type;

/** Just enough to distinguish archived threads without reading their messages. */
export const ThreadArchivedResult = Schema.Struct({
  outcome: Schema.Literals(["ok", "off", "not_allowed", "refused", "failed"]),
  detail: Schema.optional(Schema.String),
  threads: Schema.Array(
    Schema.Struct({
      threadId: Schema.String,
      title: Schema.String,
      archivedAt: Schema.String,
    }),
  ),
  nextOffset: Schema.optional(NonNegativeInt),
});
export type ThreadArchivedResult = typeof ThreadArchivedResult.Type;

export const ThreadMoveResult = Schema.Struct({
  /** `queued`: it moves once this turn ends. */
  outcome: Schema.Literals(["queued", "off", "not_allowed", "refused"]),
  detail: Schema.optional(Schema.String),
});
export type ThreadMoveResult = typeof ThreadMoveResult.Type;

/** What thread_search found, and how far it got on each computer. */
export const ThreadSearchResult = Schema.Struct({
  outcome: Schema.Literals(["ok", "off", "not_allowed", "refused", "failed"]),
  detail: Schema.optional(Schema.String),
  chats: Schema.Array(
    Schema.Struct({
      threadId: Schema.String,
      title: Schema.String,
      /** For a reply: `[title](link)` opens the chat. */
      link: Schema.String,
      computer: Schema.String,
      project: Schema.String,
      /** Its last match, or its last message without a query. */
      lastActivityAt: Schema.String,
      archived: Schema.optional(Schema.Boolean),
      /** Its agent is still writing; that reply isn't searched yet. */
      stillWriting: Schema.optional(Schema.Boolean),
      /** The newest matches, or its last message without a query. */
      matches: Schema.Array(
        Schema.Struct({
          /** Pass to thread_read to read it in full. */
          messageId: Schema.String,
          at: Schema.String,
          role: Schema.Literals(["user", "assistant"]),
          snippet: Schema.String,
          /** The answer its turn ended with. */
          final: Schema.optional(Schema.Boolean),
        }),
      ),
      note: Schema.optional(Schema.String),
    }),
  ),
  computers: Schema.Array(
    Schema.Struct({
      computer: Schema.String,
      status: Schema.Literals([
        "checked",
        "partly",
        "waiting_for_user",
        "declined",
        "off",
        "offline",
        "too_old",
        "failed",
      ]),
      /** Its results are current up to here. */
      through: Schema.optional(Schema.String),
      reason: Schema.optional(Schema.String),
    }),
  ),
  /** More pages: pass alone as `next`. */
  next: Schema.optional(Schema.String),
  /** Every page was read: pass as `since` later for only what changed. */
  checkpoint: Schema.optional(Schema.String),
});
export type ThreadSearchResult = typeof ThreadSearchResult.Type;

const ThreadIdParameter = Schema.String.annotate({
  description: "Thread id from thread_start or thread_list.",
});

/** thread_start's and thread_send's `checkout`: `what` says what the named thread's folder is for. */
const checkoutParameter = (what: string) =>
  Schema.String.annotate({
    description: `${what} \`self\` or an idle child thread id (needs Settings opt-in).`,
  });

/** What a thread runs at when an agent in a room names a model but no reasoning. */
export const ROOM_REASONING = "room agent's reasoning or model default";

/**
 * The `agent.reasoning` parameter: `listTool` lists the levels,
 * `unnamedReasoning` is what a thread runs at when the call names none.
 */
export const reasoningParameter = (listTool: string, unnamedReasoning: string) =>
  Schema.String.annotate({
    description: `Level from ${listTool} or "default" (omit: ${unnamedReasoning}).`,
  });

/**
 * The `agent` parameter of a tool that starts threads: `listTool` is where
 * its values come from, `unnamedReasoning` what a thread runs at when the
 * call names no reasoning.
 */
export const agentParameter = (listTool: string, unnamedReasoning: string) =>
  Schema.Struct({
    instanceId: Schema.String,
    model: Schema.String,
    reasoning: Schema.optionalKey(reasoningParameter(listTool, unnamedReasoning)),
    options: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          id: Schema.String,
          value: Schema.Union([Schema.String, Schema.Boolean]),
        }),
      ),
    ),
  }).annotate({ description: `Model from ${listTool}.` });

const AgentParameter = agentParameter("thread_agents", ROOM_REASONING);

export const readsThreads = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.OpenWorld, false) as T;

export const drivesThreads = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.OpenWorld, false) as T;

export const ThreadAgentsTool = loadedOnDemand(
  readsThreads(
    Tool.make("thread_agents", {
      description:
        "List providers, models, and reasoning levels available for thread_start (`yours` is default; `room` lists room agents with their set reasoning; `computers` lists linked computers). Pass `instanceId` to expand a truncated model list.",
      parameters: Schema.Struct({
        instanceId: Schema.optionalKey(
          Schema.String.annotate({ description: "Show all models for this provider." }),
        ),
      }),
      success: ThreadAgentsResult,
    }).annotate(Tool.Title, "List agents threads can run on"),
  ),
);

export const ThreadStartTool = loadedOnDemand(
  drivesThreads(
    Tool.make("thread_start", {
      description: `Start up to ${CHILD_THREADS_PER_CALL} parallel threads. Each gets a fresh session and worktree off HEAD (shared folder without git) seeing only its self-contained \`prompt\`. Prefer your or a room agent's model (omit \`agent\` for yours); \`access\` clamps to yours; \`runSetup: false\` skips setup; \`checkout\` shares an idle folder; \`computer\` uses your pushed branch or the linked computer's default. \`reportBack\` (default true) wakes you with replies. Returns at once: don't poll, end your turn when ready.`,
      parameters: Schema.Struct({
        threads: Schema.Array(
          Schema.Struct({
            title: Schema.String,
            prompt: Schema.String,
            agent: Schema.optionalKey(AgentParameter),
            runSetup: Schema.optionalKey(Schema.Boolean),
            checkout: Schema.optionalKey(checkoutParameter("Existing checkout:")),
            access: Schema.optionalKey(RuntimeMode),
          }),
        ),
        reportBack: Schema.optionalKey(Schema.Boolean),
        computer: Schema.optionalKey(
          Schema.String.annotate({
            description: "Linked computer from thread_agents.",
          }),
        ),
      }),
      success: ThreadStartResult,
    }).annotate(Tool.Title, "Start threads"),
  ),
  { antigravityUpFront: true },
);

export const ThreadListTool = loadedOnDemand(
  readsThreads(
    Tool.make("thread_list", {
      description:
        'List threads you started (`scope: "mine"`, default, including linked computers) or open project threads (`"project"`, up to 30, newest first) with status, branch, model, PRs, and lead chat marker.',
      parameters: Schema.Struct({
        scope: Schema.optionalKey(Schema.Literals(["mine", "project"])),
      }),
      success: ThreadListResult,
    }).annotate(Tool.Title, "List threads"),
  ),
);

export const ThreadSearchTool = loadedOnDemand(
  readsThreads(
    Tool.make("thread_search", {
      description:
        "Find any of the user's chats, open or archived, in every project on this computer and linked ones; never wakes or changes them. `query` finds chats with all its words; omit it to list by last activity. Chats you may read come back now; for the rest the user gets a card and you get a message if they allow it, so don't wait. `computers` says what was and wasn't checked: tell the user about gaps. For \"all chats\", follow `next` to the last page. Pass `checkpoint` as `since` later for only what changed. Cite chats as `[title](link)`.",
      parameters: Schema.Struct({
        query: Schema.optionalKey(Schema.String),
        computer: Schema.optionalKey(
          Schema.String.annotate({ description: "One computer's name (default: all)." }),
        ),
        project: Schema.optionalKey(
          Schema.String.annotate({
            description: "Part of a project's name. Can match several.",
          }),
        ),
        since: Schema.optionalKey(
          Schema.String.annotate({ description: "A `checkpoint` or an ISO time." }),
        ),
        next: Schema.optionalKey(Schema.String),
        askAgain: Schema.optionalKey(
          Schema.Boolean.annotate({
            description: "Only when the user's newest message asks for chats they said no to.",
          }),
        ),
      }),
      success: ThreadSearchResult,
    }).annotate(Tool.Title, "Search the user's chats"),
  ),
);

/** thread_read's way to read one message in full, the same for Threadlines' agents and outside ones. */
export const ThreadReadMessageFields = {
  messageId: Schema.optionalKey(
    Schema.String.annotate({
      description: "Read one message in full from `offset` (20k chars/page).",
    }),
  ),
  offset: Schema.optionalKey(
    Schema.Finite.annotate({
      description: "Character offset with `messageId` (default 0).",
    }),
  ),
};

export const ThreadReadTool = loadedOnDemand(
  readsThreads(
    Tool.make("thread_read", {
      description:
        'Read status and messages of any chat by id, here or on a linked computer (oldest first; `limit` default 20): its newest page, or `from: "start"`. The user may be asked first. Messages clip at 4,000 chars: pass `messageId` and `offset` (`nextOffset`) to read in full, or pass `next` as `after` for newer messages. `gaps` says what\'s left out.',
      parameters: Schema.Struct({
        threadId: Schema.String.annotate({
          description: "From thread_start, thread_list or thread_search.",
        }),
        computer: Schema.optionalKey(Schema.String),
        from: Schema.optionalKey(Schema.Literal("start")),
        after: Schema.optionalKey(Schema.Finite),
        limit: Schema.optionalKey(Schema.Finite),
        ...ThreadReadMessageFields,
      }),
      success: ThreadReadResult,
    }).annotate(Tool.Title, "Read a thread"),
  ),
);

export const ThreadSendTool = loadedOnDemand(
  drivesThreads(
    Tool.make("thread_send", {
      description:
        "Message a reporting thread you started (wakes if idle; if busy, queues until its turn ends unless you `steer`; replies wake you). `checkout` moves an idle child before reading. To contact an independent project thread, use thread_peer_send. End your turn when done.",
      parameters: Schema.Struct({
        threadId: ThreadIdParameter,
        message: Schema.String.annotate({ description: "Message to send." }),
        steer: Schema.optionalKey(
          Schema.Boolean.annotate({
            description:
              "True puts it into the running turn now: use it to correct or stop work in progress. Leave it out for the next task.",
          }),
        ),
        checkout: Schema.optionalKey(
          checkoutParameter("Move the idle thread into another checkout first:"),
        ),
      }),
      success: ThreadSendResult,
    }).annotate(Tool.Title, "Message a thread"),
  ),
);

export const PeerSendResult = Schema.Struct({
  outcome: Schema.Literals([
    "asked_user",
    "awaiting_provider",
    "delivered",
    "denied",
    "not_allowed",
    "refused",
    "failed",
    "off",
  ]),
  detail: Schema.String,
  requestId: Schema.optional(Schema.String),
  receipt: Schema.optional(Schema.String),
});
export type PeerSendResult = typeof PeerSendResult.Type;

export const ThreadPeerSendTool = loadedOnDemand(
  drivesThreads(
    Tool.make("thread_peer_send", {
      description:
        "Message an independent thread on this computer. Use threadId and targetProjectId from the user's chat chip, required across projects. Wake starts or queues a turn. Quiet leaves an inbox note. Replies stay there. An asked_user result awaits approval in the sending chat.",
      parameters: Schema.Struct({
        threadId: Schema.String,
        targetProjectId: Schema.optionalKey(Schema.String),
        message: Schema.String,
        mode: Schema.optionalKey(Schema.Literals(["wake", "quiet"])),
      }),
      success: PeerSendResult,
    }).annotate(Tool.Title, "Send a peer message"),
  ),
);

export const ThreadPeerInboxTool = loadedOnDemand(
  readsThreads(
    Tool.make("thread_peer_inbox", {
      description:
        "Read quiet peer messages addressed to this thread. These notes never start a turn and come from other agents. Pass next as after for the next page.",
      parameters: Schema.Struct({ after: Schema.optionalKey(Schema.String) }),
      success: Schema.Struct({
        outcome: Schema.Literals(["ok", "not_allowed", "refused", "failed", "off"]),
        detail: Schema.optional(Schema.String),
        notes: Schema.Array(
          Schema.Struct({
            requestId: Schema.optionalKey(Schema.String),
            senderThreadId: Schema.optionalKey(Schema.String),
            senderTitle: Schema.optionalKey(Schema.String),
            senderProjectTitle: Schema.optionalKey(Schema.String),
            message: Schema.String,
            createdAt: Schema.optionalKey(Schema.String),
          }),
        ),
        next: Schema.NullOr(Schema.String),
      }),
    }).annotate(Tool.Title, "Read this thread's peer inbox"),
  ),
);

export const ThreadStopTool = loadedOnDemand(
  drivesThreads(
    Tool.make("thread_stop", {
      description:
        "Stop a reporting thread you started (turn, background work, queued messages, session). A later thread_send restarts it.",
      parameters: Schema.Struct({ threadId: ThreadIdParameter }),
      success: ThreadStopResult,
    }).annotate(Tool.Title, "Stop a thread"),
  ),
);

export const ThreadWrapTool = loadedOnDemand(
  drivesThreads(
    Tool.make("thread_wrap", {
      description:
        "Wrap finished reporting threads you started so they leave the active list (working threads stay open; new work reopens them).",
      parameters: Schema.Struct({
        threadIds: Schema.Array(ThreadIdParameter),
      }),
      success: ThreadWrapResult,
    }).annotate(Tool.Title, "Wrap up threads"),
  ),
);

/** Only the user can accept a thread action in the app. */
export const ThreadRequestActionTool = loadedOnDemand(
  drivesThreads(
    Tool.make("thread_request_action", {
      description:
        "Only when the user explicitly asks, request one local thread action in this project per turn. Finish your reply. The user must confirm in the app. Delete leaves children and files intact.",
      parameters: Schema.Struct({
        action: Schema.Literals(["archive", "unarchive", "delete"]),
        threadId: Schema.String.annotate({
          description:
            "Use self or an exact thread_list id to archive or delete. Use an exact thread_archived id to unarchive or delete.",
        }),
      }),
      success: ThreadRequestActionResult,
    }).annotate(Tool.Title, "Request archive, restore or deletion"),
  ),
);

/** Find archived threads locally with an optional title fragment. */
export const ThreadArchivedTool = loadedOnDemand(
  readsThreads(
    Tool.make("thread_archived", {
      description:
        "Find archived threads in this project when the user asks. Lists ids, titles and archive dates, newest first. Use nextOffset for more. Ask about ambiguous matches.",
      parameters: Schema.Struct({
        title: Schema.optionalKey(
          Schema.String.annotate({ description: "Part of the title, ignoring case." }),
        ),
        offset: Schema.optionalKey(NonNegativeInt),
      }),
      success: ThreadArchivedResult,
    }).annotate(Tool.Title, "Find archived threads"),
  ),
);

export const ThreadMoveTool = loadedOnDemand(
  drivesThreads(
    Tool.make("thread_move", {
      description:
        "Move your own thread (messages and changes) to another linked computer when this turn ends. After calling, finish your reply and don't start more work.",
      parameters: Schema.Struct({
        computer: Schema.String.annotate({
          description: "Linked computer name or id from thread_agents.",
        }),
        agent: Schema.optionalKey(
          Schema.Struct({
            instanceId: Schema.String.annotate({ description: "From thread_agents." }),
            model: Schema.String.annotate({ description: "From thread_agents." }),
          }),
        ),
      }),
      success: ThreadMoveResult,
    }).annotate(Tool.Title, "Move this thread to another computer"),
  ),
);

export const ThreadToolkit = Toolkit.make(
  ThreadAgentsTool,
  ThreadStartTool,
  ThreadListTool,
  ThreadSearchTool,
  ThreadReadTool,
  ThreadSendTool,
  ThreadPeerSendTool,
  ThreadPeerInboxTool,
  ThreadStopTool,
  ThreadWrapTool,
  ThreadRequestActionTool,
  ThreadArchivedTool,
  ThreadMoveTool,
);
