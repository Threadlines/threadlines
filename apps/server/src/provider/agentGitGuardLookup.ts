/**
 * Live Agent Git rule lookup for provider hooks and approval callbacks
 * (mirrors `outsideWorkLookup` in `provider/outsideWorkLookup.ts`).
 *
 * Provider adapters are built before orchestration projections start, so the
 * server binds the live implementation once projections and ServerSettings are
 * up (`AgentGitGuardLookupLive`). Until then, and in unit tests that do not
 * provide a custom lookup, every command is allowed and attribution is untouched.
 *
 * Also holds in-memory per-session active turn context (`activeTurnOrigins`)
 * and pending native `/goal` bindings (`pendingGoals`), both tokened so a late
 * cleanup from turn N never wipes turn N+1's context.
 */
import type { ProviderTurnOrigin, ThreadId } from "@threadlines/contracts";
import {
  evaluateUnconditionalAgentGitCommand,
  hasAnyDetectedAgentGitAction,
  hasAnyRestrictionForPolicy,
  inspectAgentGitCommand,
  type AgentGitCommandInspection,
  type AgentGitGuardVerdict,
  type AgentGitTurnPolicy,
} from "@threadlines/shared/agentGitGuardrails";
import type { ShellDialect } from "@threadlines/shared/shellCommandSafety";
import * as Effect from "effect/Effect";

export interface ActiveAgentGitTurnContext {
  /** Unique dispatch token (for example, the user message id) guarding cleanup. */
  readonly token: string;
  /** Provider turn id once `sendTurn` resolves, so late completions cannot wipe a newer turn. */
  readonly turnId?: string | undefined;
  readonly origin: ProviderTurnOrigin;
  readonly fromThreadKind: "request" | "report" | undefined;
  readonly scheduledTaskId: string | undefined;
  /** True when a person initiated or continued this turn in a scheduled-run thread. */
  readonly continuesPerson: boolean;
}

export interface AgentGitGuardLookupImpl {
  readonly checkInspection: (input: {
    readonly sessionKey: ThreadId;
    readonly inspection: AgentGitCommandInspection;
  }) => Effect.Effect<AgentGitGuardVerdict>;
  readonly resolvePolicy: (sessionKey: ThreadId) => Effect.Effect<AgentGitTurnPolicy | null>;
  readonly isAttributionBlocked?: (sessionKey: ThreadId) => Effect.Effect<boolean>;
  readonly hasAnyRestriction?: (sessionKey: ThreadId) => Effect.Effect<boolean>;
}

let current: AgentGitGuardLookupImpl | undefined;
const activeTurnOrigins = new Map<string, ActiveAgentGitTurnContext>();
const pendingGoals = new Map<string, string>();
/**
 * Records turn completions that arrived via ingestion before `sendTurn`
 * resolved to call `bindActiveTurnId` so the late bind immediately clears
 * instead of leaving stale turn scope behind.
 */
const earlyCompletedTurns = new Set<string>();
const EARLY_COMPLETED_TURNS_MAX = 64;

function earlyTurnKey(sessionKey: ThreadId, turnId: string): string {
  return `${sessionKey}\0${turnId}`;
}

function recordEarlyCompletedTurn(sessionKey: ThreadId, turnId: string): void {
  const key = earlyTurnKey(sessionKey, turnId);
  earlyCompletedTurns.delete(key);
  earlyCompletedTurns.add(key);
  while (earlyCompletedTurns.size > EARLY_COMPLETED_TURNS_MAX) {
    const oldest = earlyCompletedTurns.values().next().value;
    if (oldest === undefined) break;
    earlyCompletedTurns.delete(oldest);
  }
}

export function defaultShellDialectForPlatform(
  platform: NodeJS.Platform = process.platform,
): ShellDialect {
  return platform === "win32" ? "powershell" : "posix";
}

export const agentGitGuardLookup = {
  /** Bind the live lookup for this process; releasing restores the previous one. */
  provide: (impl: AgentGitGuardLookupImpl) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const previous = current;
        current = impl;
        return previous;
      }),
      (previous) =>
        Effect.sync(() => {
          current = previous;
        }),
    ),

  setActiveTurn: (sessionKey: ThreadId, context: ActiveAgentGitTurnContext): void => {
    activeTurnOrigins.set(sessionKey, context);
  },

  getActiveTurn: (sessionKey: ThreadId): ActiveAgentGitTurnContext | undefined =>
    activeTurnOrigins.get(sessionKey),

  clearActiveTurn: (sessionKey: ThreadId, token?: string): void => {
    if (token === undefined) {
      activeTurnOrigins.delete(sessionKey);
      return;
    }
    if (activeTurnOrigins.get(sessionKey)?.token === token) {
      activeTurnOrigins.delete(sessionKey);
    }
  },

  bindActiveTurnId: (sessionKey: ThreadId, token: string, turnId: string): void => {
    const currentTurn = activeTurnOrigins.get(sessionKey);
    if (currentTurn?.token !== token) {
      return;
    }
    if (earlyCompletedTurns.delete(earlyTurnKey(sessionKey, turnId))) {
      activeTurnOrigins.delete(sessionKey);
      return;
    }
    activeTurnOrigins.set(sessionKey, { ...currentTurn, turnId });
  },

  clearActiveTurnByTurnId: (sessionKey: ThreadId, turnId: string | undefined): void => {
    if (turnId === undefined) {
      return;
    }
    const currentTurn = activeTurnOrigins.get(sessionKey);
    if (currentTurn?.turnId === turnId) {
      activeTurnOrigins.delete(sessionKey);
      return;
    }
    if (currentTurn !== undefined && currentTurn.turnId === undefined) {
      recordEarlyCompletedTurn(sessionKey, turnId);
    }
  },

  setPendingGoal: (sessionKey: ThreadId, token: string): void => {
    pendingGoals.set(sessionKey, token);
  },

  hasPendingGoal: (sessionKey: ThreadId): boolean => pendingGoals.has(sessionKey),

  clearPendingGoal: (sessionKey: ThreadId, token?: string): void => {
    if (token === undefined) {
      pendingGoals.delete(sessionKey);
      return;
    }
    if (pendingGoals.get(sessionKey) === token) {
      pendingGoals.delete(sessionKey);
    }
  },

  clearSessionState: (sessionKey: ThreadId): void => {
    activeTurnOrigins.delete(sessionKey);
    pendingGoals.delete(sessionKey);
    const prefix = `${sessionKey}\0`;
    for (const key of earlyCompletedTurns) {
      if (key.startsWith(prefix)) {
        earlyCompletedTurns.delete(key);
      }
    }
  },

  /**
   * Synchronously inspects `command` first so ordinary non-Git and read-only
   * commands return immediately with zero I/O, then evaluates active rules and
   * unconditional hang guards (such as stdin-blocked `git commit -F -`).
   */
  checkCommand: (input: {
    readonly sessionKey: ThreadId;
    readonly command: string;
    readonly dialect?: ShellDialect;
  }): Effect.Effect<AgentGitGuardVerdict> => {
    const dialect = input.dialect ?? defaultShellDialectForPlatform();
    const unconditionalVerdict = evaluateUnconditionalAgentGitCommand(input.command, dialect);
    if (current === undefined) {
      return Effect.succeed(unconditionalVerdict);
    }
    const inspection = inspectAgentGitCommand(input.command, dialect);
    if (!hasAnyDetectedAgentGitAction(inspection)) {
      return Effect.succeed(unconditionalVerdict);
    }
    return current
      .checkInspection({
        sessionKey: input.sessionKey,
        inspection,
      })
      .pipe(
        Effect.map((policyVerdict) =>
          policyVerdict.allowed ? unconditionalVerdict : policyVerdict,
        ),
      );
  },

  resolvePolicy: (sessionKey: ThreadId): Effect.Effect<AgentGitTurnPolicy | null> =>
    current === undefined ? Effect.succeed(null) : current.resolvePolicy(sessionKey),

  isAttributionBlocked: (sessionKey: ThreadId): Effect.Effect<boolean> =>
    current === undefined
      ? Effect.succeed(false)
      : current.isAttributionBlocked !== undefined
        ? current.isAttributionBlocked(sessionKey)
        : current.resolvePolicy(sessionKey).pipe(
            Effect.map((policy) => policy?.rules.blockAiTrailers === true),
            Effect.orElseSucceed(() => false),
          ),

  hasAnyRestriction: (sessionKey: ThreadId): Effect.Effect<boolean> =>
    current === undefined
      ? Effect.succeed(false)
      : current.hasAnyRestriction !== undefined
        ? current.hasAnyRestriction(sessionKey)
        : current.resolvePolicy(sessionKey).pipe(
            Effect.map((policy) => (policy !== null ? hasAnyRestrictionForPolicy(policy) : false)),
            Effect.orElseSucceed(() => false),
          ),
};
