/**
 * An agent here, as a request to read chats describes it: the chat it works
 * in, its name, and the AI provider the text would go to
 * (docs/design/reading-chats.md, "Ask first").
 */
import type {
  ChatReadAsker,
  ModelSelection,
  OrchestrationThread,
  ServerProvider,
  ThreadParticipantId,
} from "@threadlines/contracts";

import { roomAgentEntries, roomAgentName } from "../mcp/roomAgents.ts";
import { inviteProviderName } from "../orchestration/agentInvites.ts";
import { parseOpenCodeModelSlug } from "../provider/opencode/OpenCodeClient.ts";
import { parsePiModelSlug, piProviderName } from "../provider/pi/PiProtocol.ts";
import { modelLabel } from "../threads/threadOperations.ts";

/** Drivers that send the text to the company that makes them. */
const COMPANIES: Readonly<Record<string, string>> = {
  codex: "OpenAI",
  claudeAgent: "Anthropic",
  antigravity: "Google",
  grok: "xAI",
  muse: "Meta",
};

/**
 * Who would get the text: a provider instance and, where one instance reaches
 * several companies (Pi, OpenCode), the one behind this model. What the user
 * allows is for that pair, so a switch to another asks again.
 */
export function chatReadProvider(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
): { readonly key: string; readonly name: string } {
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  const name = provider === undefined ? selection.instanceId : inviteProviderName(provider);
  const upstream =
    provider?.driver === "pi"
      ? parsePiModelSlug(selection.model)?.provider
      : provider?.driver === "opencode"
        ? parseOpenCodeModelSlug(selection.model)?.providerID
        : undefined;
  if (upstream !== undefined) {
    const listed = provider?.models.find((model) => model.slug === selection.model)?.subProvider;
    return {
      key: `${selection.instanceId}/${upstream}`,
      name: `${listed ?? piProviderName(upstream)} (through ${name})`,
    };
  }
  const company = provider === undefined ? undefined : COMPANIES[provider.driver];
  return {
    key: selection.instanceId,
    name: company === undefined ? name : `${company} (${name})`,
  };
}

/** When the user last wrote here themselves, not a message something sent for them. */
export function lastWrittenByUser(thread: Pick<OrchestrationThread, "messages">): string | null {
  const last = thread.messages.findLast(
    (message) =>
      message.role === "user" &&
      (message.composer !== undefined || message.sentFrom !== undefined) &&
      message.fromThread === undefined &&
      message.fromAgent === undefined &&
      message.fromOutside === undefined &&
      message.trigger === undefined &&
      message.imported !== true &&
      message.afterMove !== true,
  );
  return last?.createdAt ?? null;
}

export function chatReadAsker(
  thread: OrchestrationThread,
  participantId: ThreadParticipantId | null,
  providers: ReadonlyArray<ServerProvider>,
): ChatReadAsker {
  const selection =
    (participantId === null
      ? undefined
      : thread.participants.find((participant) => participant.id === participantId)
          ?.modelSelection) ?? thread.modelSelection;
  const provider = chatReadProvider(selection, providers);
  return {
    threadId: thread.id,
    threadTitle: thread.title,
    participantId,
    agentName: roomAgentName(
      roomAgentEntries(thread, modelLabel(thread.modelSelection, providers)),
      participantId,
    ),
    providerKey: provider.key,
    providerName: provider.name,
    lastUserMessageAt: lastWrittenByUser(thread),
  };
}
