/** The client and the server must agree which labels the latest reply offers. */
import type {
  ClientOrchestrationCommand,
  OrchestrationCommand,
  OrchestrationMessage,
  OrchestrationThread,
} from "@threadlines/contracts";
import { hasLiveCommandRun } from "./commandRuns.ts";
import { createFenceTracker } from "./markdownBlocks.ts";
import { liveSideTurns } from "./sideTurns.ts";
import { roomAgentKey } from "./threadParticipants.ts";

const lookups = ["Show my plan", "Summarize this chat", "What's left?", "Check PR status"] as const;
/** Only these exact labels can be dispatched without going through the editor. */
export type LookupPrompt = (typeof lookups)[number];

/** The original answer stays intact for copy, replay and clients without buttons. */
export interface ReplyPrompts {
  readonly body?: string;
  readonly send: readonly LookupPrompt[];
  readonly draft: readonly string[];
}

type PromptTurn = Extract<
  ClientOrchestrationCommand | OrchestrationCommand,
  { type: "thread.turn.start" }
>;

/** Reject attachments and special send paths before normalizing uploads or bootstrapping a thread. */
export function isPlainReplyPrompt(command: PromptTurn): boolean {
  return (
    command.message.attachments.length === 0 &&
    !command.message.skills?.length &&
    command.modelSelection !== undefined &&
    command.bootstrap === undefined &&
    command.sourceProposedPlan === undefined &&
    command.trigger === undefined &&
    command.composer === undefined &&
    lookups.some((label) => label === command.message.text)
  );
}

/** A suggestion's author is the agent as recorded on the message, even after a switch. */
export function replyPromptAuthor(
  reply: Pick<OrchestrationMessage, "agentModels" | "participantId">,
) {
  return reply.agentModels?.[roomAgentKey(reply.participantId)]?.modelSelection.instanceId;
}

type PromptThread = Pick<OrchestrationThread, "latestTurn" | "archivedAt"> &
  Partial<
    Pick<
      OrchestrationThread,
      | "move"
      | "pendingMove"
      | "voiceActive"
      | "agentRequests"
      | "childRequests"
      | "commandRuns"
      | "workflowRuns"
      | "subagents"
      | "sideTurn"
      | "sideTurns"
    >
  >;
type PromptReply = Pick<OrchestrationMessage, "id" | "role" | "streaming" | "sideTurnId" | "text"> &
  Partial<Pick<OrchestrationMessage, "turnId">>;

/** Only the current main answer can offer a new turn. Preserve any outstanding handoff. */
export function isPromptReply(thread: PromptThread, reply: PromptReply): boolean {
  const turn = thread.latestTurn;
  return (
    turn?.state === "completed" &&
    // Without a checkpoint the live command projection can leave this id
    // null. The final message must still belong to the completed turn.
    (turn.assistantMessageId === null || reply.id === turn.assistantMessageId) &&
    reply.role === "assistant" &&
    reply.turnId === turn.turnId &&
    !reply.streaming &&
    reply.sideTurnId === undefined &&
    reply.text.trim().length > 0 &&
    !thread.archivedAt &&
    !thread.move &&
    !thread.pendingMove &&
    !thread.voiceActive &&
    !thread.agentRequests?.hold &&
    !thread.agentRequests?.open.length &&
    !thread.childRequests?.open.length &&
    !hasLiveCommandRun(thread.commandRuns) &&
    !thread.workflowRuns?.some((run) => run.status === "running") &&
    !thread.subagents?.some((agent) => ["running", "starting", "waiting"].includes(agent.status)) &&
    liveSideTurns(thread).length === 0
  );
}

// Keep the optional format readable on older clients. Do not turn an example
// inside a longer code listing into a control, or accept hidden text or commands.
const marker = "\n\n```threadlines-prompts\n";
const plainLine = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .,?!'’“”()&+#%-]{0,79}$/u;

/** A standalone final block can select up to three prompts. No metadata is needed for old replies. */
export function replyPrompts(text: string, linkedPr: boolean): ReplyPrompts {
  const defaults: ReplyPrompts = {
    send: ["Show my plan", linkedPr ? "Check PR status" : "Summarize this chat"],
    draft: [],
  };
  if (!text.includes("```threadlines-prompts")) return defaults;
  const answer = text.replaceAll("\r\n", "\n").trimEnd();
  const start = answer.lastIndexOf(marker);
  if (start < 1 || !answer.endsWith("\n```")) return defaults;
  const body = answer.slice(0, start).trimEnd();
  if (!body) return defaults;
  const fences = createFenceTracker();
  for (const line of body.split("\n")) {
    if (fences.feed(line) === "open" && line === "```threadlines-prompts") return defaults;
  }
  if (fences.isOpen()) return defaults;

  const lines = answer.slice(start + marker.length, -4).split("\n");
  if (lines.length > 3 || new Set(lines).size !== lines.length) return defaults;
  const send: LookupPrompt[] = [];
  const draft: string[] = [];
  for (const line of lines) {
    if (
      line.trim() !== line ||
      !plainLine.test(line) ||
      /\p{Default_Ignorable_Code_Point}/u.test(line)
    )
      return defaults;
    const lookup = lookups.find((label) => label === line);
    if (lookup && (linkedPr || lookup !== "Check PR status")) {
      send.push(lookup);
    } else {
      draft.push(line);
    }
  }
  return { body, send, draft };
}
