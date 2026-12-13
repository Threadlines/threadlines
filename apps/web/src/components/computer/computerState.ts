/**
 * Agent control of Mac apps and real Chrome tabs on the web side
 * (docs/design/native-computer-use-and-chrome.md): one
 * `computer.subscribeState` stream per computer, shared by every view that
 * follows it (Settings › Computer & Chrome, the thread's approval cards and
 * live control row) and dropped when the last one leaves. The stream follows a
 * reconnect on its own; the last state stays until then.
 *
 * Also the calls those views make, each naming the computer it acts on.
 */
import type {
  ChromeBrowserId,
  ComputerActiveGrantSummary,
  ComputerApprovalRequest,
  ComputerControlStatus,
  ComputerRespondApprovalInput,
  ComputerUpdateAppListInput,
  EnvironmentApi,
  EnvironmentId,
  ThreadId,
} from "@threadlines/contracts";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";

import { isEnvironmentApiAvailable, readEnvironmentApi } from "../../environmentApi";
import { usePrimaryEnvironmentDescriptor } from "../../environments/primary";
import {
  readEnvironmentConnection,
  subscribeEnvironmentConnections,
  useSavedEnvironmentRuntimeStore,
} from "../../environments/runtime";

/**
 * Whether a computer's server offers Mac app and Chrome control: it reports
 * `computerControl` and runs on macOS. Read from the primary computer's
 * descriptor or a saved computer's, again whenever one changes.
 */
export function useComputerControlSupported(environmentId: EnvironmentId | null): boolean {
  const primaryDescriptor = usePrimaryEnvironmentDescriptor();
  const linked = useSavedEnvironmentRuntimeStore((state) => {
    if (environmentId === null) return false;
    const descriptor = state.byId[environmentId]?.descriptor;
    return descriptor?.capabilities.computerControl === true && descriptor.platform.os === "darwin";
  });
  if (environmentId === null) return false;
  if (primaryDescriptor?.environmentId === environmentId) {
    return (
      primaryDescriptor.capabilities.computerControl === true &&
      primaryDescriptor.platform.os === "darwin"
    );
  }
  return linked;
}

interface Followed {
  refs: number;
  /** What the subscription runs on: the connection, or a stand-in API in tests. */
  connection: object | null;
  unsubscribe: (() => void) | null;
}

const STAND_IN_CONNECTION = {};
let stopWatchingConnections: (() => void) | null = null;

const followed = new Map<EnvironmentId, Followed>();
let states: Readonly<Record<string, ComputerControlStatus>> = {};
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function receive(environmentId: EnvironmentId, state: ComputerControlStatus) {
  if (!followed.has(environmentId)) return;
  states = { ...states, [environmentId]: state };
  emit();
}

/** Subscribes each followed computer on its current connection, once. */
function syncConnections() {
  let cleared = false;
  for (const [environmentId, entry] of followed) {
    const connection =
      readEnvironmentConnection(environmentId) ??
      (isEnvironmentApiAvailable(environmentId) ? STAND_IN_CONNECTION : null);
    if (entry.connection === connection) continue;
    entry.unsubscribe?.();
    entry.unsubscribe = null;
    entry.connection = connection;
    const api = connection === null ? undefined : readEnvironmentApi(environmentId);
    if (api === undefined) {
      if (environmentId in states) {
        const { [environmentId]: _stale, ...rest } = states;
        states = rest;
        cleared = true;
      }
      continue;
    }
    entry.unsubscribe = api.computer.subscribeState((state) => {
      // A late answer from a subscription already dropped is not this one's.
      if (followed.get(environmentId) !== entry || entry.connection !== connection) return;
      receive(environmentId, state);
    });
  }
  if (cleared) emit();
}

function follow(environmentId: EnvironmentId): () => void {
  let entry = followed.get(environmentId);
  if (entry === undefined) {
    entry = { refs: 0, connection: null, unsubscribe: null };
    followed.set(environmentId, entry);
  }
  stopWatchingConnections ??= subscribeEnvironmentConnections(syncConnections);
  syncConnections();
  entry.refs += 1;
  const held = entry;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    held.refs -= 1;
    if (held.refs > 0) return;
    held.unsubscribe?.();
    followed.delete(environmentId);
    if (environmentId in states) {
      const { [environmentId]: _stale, ...rest } = states;
      states = rest;
    }
    if (followed.size === 0) {
      stopWatchingConnections?.();
      stopWatchingConnections = null;
    }
  };
}

/** Observe the shared state without starting a second stream for the composer. */
export function subscribeComputerControlState(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Recheck the composer's approval card before acting on a follow-up click. */
export function hasPendingComputerApproval(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): boolean {
  return states[environmentId]?.pendingApprovals.some((r) => r.threadId === threadId) ?? false;
}

/**
 * A computer's Mac app and Chrome control state, followed while mounted. Null
 * until its first state arrives, and always when `supported` is false.
 */
export function useComputerControlState(
  environmentId: EnvironmentId | null,
  supported: boolean,
): ComputerControlStatus | null {
  const following = supported && environmentId !== null;
  useEffect(
    () => (following && environmentId !== null ? follow(environmentId) : undefined),
    [environmentId, following],
  );
  const read = useCallback(
    () => (environmentId === null ? undefined : states[environmentId]),
    [environmentId],
  );
  const state = useSyncExternalStore(subscribeComputerControlState, read, read);
  return following ? (state ?? null) : null;
}

/** What one thread shows: its approvals, its grants, and what waits or runs elsewhere. */
export interface ThreadComputerControl {
  readonly state: ComputerControlStatus;
  /** Requests from this thread's agents, oldest first. */
  readonly approvals: ReadonlyArray<ComputerApprovalRequest>;
  /** Apps and tabs this thread's agents control now, active or paused. */
  readonly grants: ReadonlyArray<ComputerActiveGrantSummary>;
  /** Apps and tabs agents in other threads on this computer control. */
  readonly otherGrants: ReadonlyArray<ComputerActiveGrantSummary>;
  /** Requests waiting in other threads on this computer, oldest first. */
  readonly otherApprovals: ReadonlyArray<ComputerApprovalRequest>;
  /** This connection may answer approvals and resume grants. */
  readonly trusted: boolean;
}

export function selectThreadComputerControl(
  state: ComputerControlStatus,
  threadId: ThreadId,
): ThreadComputerControl {
  const byCreated = (a: ComputerApprovalRequest, b: ComputerApprovalRequest) =>
    a.createdAt.localeCompare(b.createdAt);
  return {
    state,
    approvals: state.pendingApprovals.filter((r) => r.threadId === threadId).toSorted(byCreated),
    grants: state.activeGrants.filter((g) => g.threadId === threadId),
    otherGrants: state.activeGrants.filter((g) => g.threadId !== threadId),
    otherApprovals: state.pendingApprovals
      .filter((r) => r.threadId !== threadId)
      .toSorted(byCreated),
    // Older servers don't say; only trusted clients ever see approvals there.
    trusted: state.trustedClient ?? state.pendingApprovals.length > 0,
  };
}

/** A thread's Mac app and Chrome control, or null when its computer has none or nothing is going on. */
export function useThreadComputerControl(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ThreadComputerControl | null {
  const supported = useComputerControlSupported(environmentId);
  const state = useComputerControlState(environmentId, supported);
  return useMemo(
    () => (state === null ? null : selectThreadComputerControl(state, threadId)),
    [state, threadId],
  );
}

// ── Calls ──────────────────────────────────────────────────────────────

function computerApi(environmentId: EnvironmentId): EnvironmentApi["computer"] {
  const api = readEnvironmentApi(environmentId);
  if (api === undefined) {
    throw new Error("That computer is offline. Try again when it is back.");
  }
  return api.computer;
}

/** What went wrong with a computer control call, in words a card can show. */
export function computerErrorText(error: unknown): string {
  const message =
    error instanceof Error
      ? error.message
      : typeof (error as { detail?: unknown } | null)?.detail === "string"
        ? (error as { detail: string }).detail
        : typeof (error as { message?: unknown } | null)?.message === "string"
          ? (error as { message: string }).message
          : "";
  return message.trim().length > 0 ? message : "That did not work. Try again.";
}

/** Asks the computer to check permissions and Chrome again, and keeps what it says. */
export async function refreshComputerState(environmentId: EnvironmentId): Promise<void> {
  const state = await computerApi(environmentId).getState({ refresh: true });
  receive(environmentId, state);
}

export function respondComputerApproval(
  environmentId: EnvironmentId,
  input: ComputerRespondApprovalInput,
) {
  return computerApi(environmentId).respondApproval(input);
}

export function refreshComputerApprovalTabs(
  environmentId: EnvironmentId,
  requestId: string,
  options?: { readonly allowReconnect?: boolean | undefined },
) {
  return computerApi(environmentId).refreshApprovalTabs({
    requestId,
    ...(options?.allowReconnect !== undefined ? { allowReconnect: options.allowReconnect } : {}),
  });
}

export function pauseComputerGrant(environmentId: EnvironmentId, grantId: string, paused: boolean) {
  return computerApi(environmentId).pauseGrant({ grantId, paused });
}

export function stopComputerGrant(environmentId: EnvironmentId, grantId: string) {
  return computerApi(environmentId).stopGrant({ grantId, reason: "USER_STOP" });
}

export function stopAllComputerGrants(environmentId: EnvironmentId) {
  return computerApi(environmentId).stopAll({ reason: "USER_STOP_ALL" });
}

export function updateComputerAppList(
  environmentId: EnvironmentId,
  input: ComputerUpdateAppListInput,
) {
  return computerApi(environmentId).updateAppList(input);
}

export function disconnectChromeControl(environmentId: EnvironmentId, browserId?: ChromeBrowserId) {
  return computerApi(environmentId).disconnectChrome({
    ...(browserId !== undefined ? { browserId } : {}),
    reason: "USER_DISCONNECTED",
  });
}

export function resetComputerStateForTests() {
  for (const entry of followed.values()) entry.unsubscribe?.();
  followed.clear();
  stopWatchingConnections?.();
  stopWatchingConnections = null;
  states = {};
  emit();
}
