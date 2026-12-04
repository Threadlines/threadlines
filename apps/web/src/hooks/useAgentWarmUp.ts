import {
  AGENT_STANDBY_WARM_UP_DEBOUNCE_MS,
  AGENT_WARM_UP_DEBOUNCE_MS,
  nextAgentStandbyWarmUp,
  nextAgentWarmUp,
  type AgentWarmUpInput,
  type AgentWarmUpSent,
} from "@threadlines/client-runtime";
import type { EnvironmentId } from "@threadlines/contracts";
import { useCallback, useEffect, useRef } from "react";

import { readEnvironmentApi } from "../environmentApi";

/**
 * Two-tier composer warm-up (docs/early-agent-start.md):
 * - Empty composer focus sends a zero-session standby hint (`warmUpStandby`)
 *   after a short settling delay, renewed at most once per renewal window.
 * - Typing sends the full warm-up (`warmUpTurn`) on the leading edge after a
 *   short delay that continued typing does not reset. A prior standby hint
 *   never suppresses the first typed full warm-up.
 */
export function useAgentWarmUp(
  environmentId: EnvironmentId,
  input: Omit<AgentWarmUpInput, "hasText">,
  text: string,
  focusState: { readonly focused: boolean; readonly epoch: number } = { focused: false, epoch: 0 },
) {
  const lastSentFullRef = useRef<{
    readonly environmentId: EnvironmentId;
    readonly sent: AgentWarmUpSent;
  } | null>(null);
  const lastSentStandbyRef = useRef<{
    readonly environmentId: EnvironmentId;
    readonly sent: AgentWarmUpSent;
  } | null>(null);
  const inputRef = useRef(input);
  const environmentIdRef = useRef(environmentId);
  const hasTextRef = useRef(text.trim().length > 0);
  const focusedRef = useRef(focusState.focused);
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
    focusedRef.current = focusState.focused;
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
      lastSentFullRef.current = null;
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
    const baseInput = {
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
    };
    if (!hasText) {
      const lastSentStandbyForEnv =
        lastSentStandbyRef.current?.environmentId === environmentId
          ? lastSentStandbyRef.current.sent
          : null;
      const candidate = nextAgentStandbyWarmUp(
        { ...baseInput, focused: focusState.focused },
        lastSentStandbyForEnv,
        Date.now(),
      );
      if (candidate === null) {
        if (pendingKeyRef.current !== null) {
          clearPendingTimer();
        }
        return;
      }
      const pendingKey = `${environmentId}\u0000${candidate.sent.key}`;
      if (timerRef.current !== null && pendingKeyRef.current === pendingKey) {
        return;
      }
      clearPendingTimer();
      pendingKeyRef.current = pendingKey;
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        pendingKeyRef.current = null;
        if (hasTextRef.current || !focusedRef.current) {
          return;
        }
        const targetEnv = environmentIdRef.current;
        const lastSent =
          lastSentStandbyRef.current?.environmentId === targetEnv
            ? lastSentStandbyRef.current.sent
            : null;
        const next = nextAgentStandbyWarmUp(
          { ...inputRef.current, hasText: hasTextRef.current, focused: focusedRef.current },
          lastSent,
          Date.now(),
        );
        if (next === null) {
          return;
        }
        lastSentStandbyRef.current = { environmentId: targetEnv, sent: next.sent };
        void readEnvironmentApi(targetEnv)
          ?.orchestration.warmUpStandby?.(next.request)
          .catch(() => undefined);
      }, AGENT_STANDBY_WARM_UP_DEBOUNCE_MS);
      return;
    }

    const lastSentFullForEnv =
      lastSentFullRef.current?.environmentId === environmentId
        ? lastSentFullRef.current.sent
        : null;
    const candidate = nextAgentWarmUp({ ...baseInput, hasText }, lastSentFullForEnv, Date.now());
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
        lastSentFullRef.current?.environmentId === targetEnv ? lastSentFullRef.current.sent : null;
      const next = nextAgentWarmUp(
        { ...inputRef.current, hasText: hasTextRef.current },
        lastSent,
        Date.now(),
      );
      if (next === null) {
        return;
      }
      lastSentFullRef.current = { environmentId: targetEnv, sent: next.sent };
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
    focusState.focused,
    focusState.epoch,
  ]);
}
