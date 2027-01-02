/** Bind continued runs to the actual provider send, not the speaker at call time. */
import type { MessageId, ThreadId, TurnId } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import {
  mcpSessionRegistry,
  type McpInvocationScope,
  type McpSessionRegistryShape,
} from "./McpSessionRegistry.ts";

export const scheduledFollowUpNote = (receipt: string) =>
  `For this scheduled follow-up only, include dispatch: "${receipt}" in every scheduled_run_finish call. Skip progress messages because they make the check visible. If nothing needs attention, call it with nothing_to_report: true, and once recorded end your turn with an empty reply. Report problems, including a failed or unavailable finish call, and actionable results normally.`;

/** Read last, right before the agent would otherwise sum up. */
export const QUIET_FINISH_DETAIL =
  "Recorded for this check only. End your turn now with an empty reply.";

/** A new send invalidates earlier receipts, even when the same runtime is reused. */
export function makeScheduledDispatches(registry: McpSessionRegistryShape) {
  const current = new Map<
    ThreadId,
    {
      agentId: string;
      generation: number;
      receipt: string;
      messageId: MessageId;
      turnId?: TurnId;
    }
  >();
  registry.onRevoke((key, generation) => {
    if (current.get(key)?.generation === generation) current.delete(key);
  });
  return {
    // A fresh correlation value is carried only on this provider send. It never
    // selects a run. The scheduled repository still matches the persisted turn.
    prepare: (key: ThreadId, messageId: MessageId | undefined) =>
      Effect.gen(function* () {
        current.delete(key);
        if (messageId === undefined) return;
        const runtime = yield* registry.soleFollowUpRuntime(key);
        if (!runtime) return;
        const entry = { ...runtime, messageId, receipt: crypto.randomUUID() };
        current.set(key, entry);
        return {
          receipt: entry.receipt,
          note: scheduledFollowUpNote(entry.receipt),
          bind: (turnId: TurnId) => {
            if (current.get(key) === entry) current.set(key, { ...entry, turnId });
          },
        };
      }),
    match: (scope: McpInvocationScope, turnId: TurnId, receipt: string) =>
      Effect.gen(function* () {
        if (scope.side || scope.toolDirectory !== undefined) return;
        const sole = yield* registry.soleFollowUpRuntime(scope.sessionKey);
        const entry = current.get(scope.sessionKey);
        return entry &&
          entry.turnId === turnId &&
          entry.receipt === receipt &&
          entry.agentId === scope.agentId &&
          entry.generation === scope.generation &&
          sole?.agentId === scope.agentId &&
          sole.generation === scope.generation
          ? entry.messageId
          : undefined;
      }),
  };
}

export const scheduledDispatches = makeScheduledDispatches(mcpSessionRegistry);
