/**
 * Live device shell-redirect guard lookup for provider hooks and approval
 * callbacks (mirrors `agentGitGuardLookup` and `outsideWorkLookup`).
 *
 * When a session has Threadlines device tools attached, unambiguous shell
 * launches of a windowed Android Emulator or Simulator.app are redirected to
 * `device_open` unless live settings or outside-work limits have turned device
 * access off. Until the live lookup is bound (and in unit tests), device
 * settings default to enabled so sessions started with `deviceTools: true`
 * exercise the guard directly.
 */
import type { ThreadId } from "@threadlines/contracts";
import {
  checkAgentDeviceShellCommand,
  type AgentDeviceGuardVerdict,
  type AgentDeviceShellLaunchKind,
} from "@threadlines/shared/agentDeviceGuardrails";
import type { ShellDialect } from "@threadlines/shared/shellCommandSafety";
import * as Effect from "effect/Effect";

import { mcpSessionRegistry } from "../mcp/McpSessionRegistry.ts";
import { defaultShellDialectForPlatform } from "./agentGitGuardLookup.ts";
import { outsideWorkLookup } from "./outsideWorkLookup.ts";

export type AgentDeviceGuardProvider = "claude" | "opencode" | "pi" | "unknown";

type DeviceToolsEnabledLookup = () => Effect.Effect<boolean>;

export interface AgentDeviceGuardLookupImpl {
  readonly areDeviceToolsEnabled: DeviceToolsEnabledLookup;
  /** Counts-only telemetry hook for blocked launches (never receives command text or paths). */
  readonly onRedirect?: (event: {
    readonly kind: AgentDeviceShellLaunchKind;
    readonly provider: AgentDeviceGuardProvider;
  }) => void;
}

let current: AgentDeviceGuardLookupImpl | undefined;

export const agentDeviceGuardLookup = {
  /** Bind the live settings check for this process; releasing restores the previous one. */
  provide: (implOrLookup: DeviceToolsEnabledLookup | AgentDeviceGuardLookupImpl) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const previous = current;
        current =
          typeof implOrLookup === "function"
            ? { areDeviceToolsEnabled: implOrLookup }
            : implOrLookup;
        return previous;
      }),
      (previous) =>
        Effect.sync(() => {
          current = previous;
        }),
    ),

  /** Records one enforced shell redirect without inspecting a command. */
  recordRedirect: (event: {
    readonly kind: AgentDeviceShellLaunchKind;
    readonly provider: AgentDeviceGuardProvider;
  }): void => {
    current?.onRedirect?.(event);
  },

  /**
   * Synchronously inspects `command` first so ordinary shell commands return
   * immediately with zero I/O, then confirms device tools are live for this
   * session before blocking.
   */
  checkCommand: (input: {
    readonly sessionKey: ThreadId;
    readonly command: string;
    readonly dialect?: ShellDialect;
    readonly deviceToolsAttached: boolean;
    readonly deviceOpenToolName?: string;
    /** Closed allowlist identifying which adapter enforced the redirect, for counts-only metrics. */
    readonly provider?: AgentDeviceGuardProvider;
    /** Set false when the caller records the redirect only after an async reject delivery succeeds. */
    readonly recordRedirect?: boolean;
    /** Shared OpenCode tool directory: an outside-work mark on any sibling limits device_open for all. */
    readonly toolDirectory?: string | undefined;
  }): Effect.Effect<AgentDeviceGuardVerdict> => {
    if (!input.deviceToolsAttached) {
      return Effect.succeed({ allowed: true });
    }
    const dialect = input.dialect ?? defaultShellDialectForPlatform();
    const verdict = checkAgentDeviceShellCommand({
      command: input.command,
      dialect,
      ...(input.deviceOpenToolName !== undefined
        ? { deviceOpenToolName: input.deviceOpenToolName }
        : {}),
    });
    if (verdict.allowed) {
      return Effect.succeed(verdict);
    }
    return Effect.gen(function* () {
      const active = current;
      const enabled =
        active === undefined
          ? true
          : yield* active.areDeviceToolsEnabled().pipe(Effect.orElseSucceed(() => false));
      if (!enabled) {
        return { allowed: true } satisfies AgentDeviceGuardVerdict;
      }
      const sessionKeys: Array<ThreadId> = [input.sessionKey];
      if (input.toolDirectory !== undefined) {
        const sharing = yield* mcpSessionRegistry.sharingDirectory(input.toolDirectory);
        for (const entry of sharing) {
          if (entry.sessionKey !== input.sessionKey) {
            sessionKeys.push(entry.sessionKey);
          }
        }
      }
      for (const sessionKey of sessionKeys) {
        if (yield* outsideWorkLookup.isMarked(sessionKey)) {
          return { allowed: true } satisfies AgentDeviceGuardVerdict;
        }
      }
      if (input.recordRedirect !== false) {
        active?.onRedirect?.({
          kind: verdict.kind,
          provider: input.provider ?? "unknown",
        });
      }
      return verdict;
    });
  },
};
