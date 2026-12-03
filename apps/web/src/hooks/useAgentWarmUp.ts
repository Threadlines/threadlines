import {
  AGENT_WARM_UP_DEBOUNCE_MS,
  nextAgentWarmUp,
  type AgentWarmUpInput,
  type AgentWarmUpSent,
} from "@threadlines/client-runtime";
import type { EnvironmentId } from "@threadlines/contracts";
import { useCallback, useEffect, useRef } from "react";

import { readEnvironmentApi } from "../environmentApi";

/**
 * Starts the thread's stopped agent while the user types
 * (docs/early-agent-start.md). Fires on the leading edge after a short delay
 * that continued typing does not reset, so uninterrupted typing up to Enter
 * still warms the agent. Renews only while the user continues typing past the
 * renewal window. Once the composer empties (the message went out, or was
 * cleared), the next message gets its own warm-up.
 */
export function useAgentWarmUp(
  environmentId: EnvironmentId,
  input: Omit<AgentWarmUpInput, "hasText">,
  text: string,
) {
  const lastSentRef = useRef<{
    readonly environmentId: EnvironmentId;
    readonly sent: AgentWarmUpSent;
  } | null>(null);
  const inputRef = useRef(input);
  const environmentIdRef = useRef(environmentId);
  const hasTextRef = useRef(text.trim().length > 0);
  const timerRef = useRef<number | null>(null);
  const pendingKeyRef = useRef<string | null>(null);

  const clearPendingTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    pendingKeyRef.current = null;
  }, []);

  useEffect(() => {
    inputRef.current = input;
    environmentIdRef.current = environmentId;
    hasTextRef.current = text.trim().length > 0;
  });

  useEffect(() => clearPendingTimer, [clearPendingTimer]);

  const {
    enabled,
    threadId,
    serverThreadExists,
    draft,
    turnActive,
    participantId,
    runtimeMode,
    interactionMode,
  } = input;
  const draftProjectId = draft?.projectId;
  const draftWorktreeBaseBranch = draft?.worktreeBaseBranch;
  const { instanceId, model } = input.modelSelection;
  useEffect(() => {
    const hasText = text.trim().length > 0;
    hasTextRef.current = hasText;
    if (!hasText) {
      lastSentRef.current = null;
      clearPendingTimer();
      return;
    }
    if (
      !enabled ||
      threadId === null ||
      (!serverThreadExists && draftProjectId === undefined) ||
      turnActive
    ) {
      clearPendingTimer();
      return;
    }
    const lastSentForEnv =
      lastSentRef.current?.environmentId === environmentId ? lastSentRef.current.sent : null;
    const candidate = nextAgentWarmUp(
      {
        ...inputRef.current,
        enabled,
        threadId,
        serverThreadExists,
        ...(draftProjectId !== undefined
          ? {
              draft: {
                projectId: draftProjectId,
                ...(draftWorktreeBaseBranch !== undefined
                  ? { worktreeBaseBranch: draftWorktreeBaseBranch }
                  : {}),
              },
            }
          : {}),
        turnActive,
        participantId,
        modelSelection: {
          ...inputRef.current.modelSelection,
          instanceId,
          model,
        },
        runtimeMode,
        ...(interactionMode !== undefined ? { interactionMode } : {}),
        hasText,
      },
      lastSentForEnv,
      Date.now(),
    );
    if (candidate === null) {
      if (pendingKeyRef.current !== null) {
        clearPendingTimer();
      }
      return;
    }
    const pendingKey = `${environmentId}\u0000${candidate.sent.key}`;
    // Keep the leading-edge timer running across continued typing for the same target.
    if (timerRef.current !== null && pendingKeyRef.current === pendingKey) {
      return;
    }
    clearPendingTimer();
    pendingKeyRef.current = pendingKey;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      pendingKeyRef.current = null;
      if (!hasTextRef.current) {
        return;
      }
      const targetEnv = environmentIdRef.current;
      const lastSent =
        lastSentRef.current?.environmentId === targetEnv ? lastSentRef.current.sent : null;
      const next = nextAgentWarmUp(
        { ...inputRef.current, hasText: hasTextRef.current },
        lastSent,
        Date.now(),
      );
      if (next === null) {
        return;
      }
      lastSentRef.current = { environmentId: targetEnv, sent: next.sent };
      void readEnvironmentApi(targetEnv)
        ?.orchestration.warmUpTurn(next.request)
        .catch(() => undefined);
    }, AGENT_WARM_UP_DEBOUNCE_MS);
  }, [
    clearPendingTimer,
    environmentId,
    enabled,
    threadId,
    serverThreadExists,
    draftProjectId,
    draftWorktreeBaseBranch,
    turnActive,
    participantId,
    instanceId,
    model,
    runtimeMode,
    interactionMode,
    text,
  ]);
}
