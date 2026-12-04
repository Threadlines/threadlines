/**
 * Moving a Cursor sign-in to another of its teams (Settings › Cursor ›
 * Account & Sign-in, "Workspace"), run as the `switch-workspace` provider-auth
 * flow so it gets the panel's progress, Cancel, and automatic snapshot refresh.
 *
 * Cursor stores the active team in `~/.cursor/cli-config.json` via
 * `cursor-agent team switch <id> --format json`. Every running Cursor ACP chat
 * keeps the team it started under, so the switch first stops them all and holds
 * new launches behind the launch gate until the switch finishes, after which
 * `ProviderAuthSessions` refreshes the snapshot (and team-scoped models).
 *
 * @module provider/Drivers/CursorTeamSwitch
 */
import type { CursorSettings } from "@threadlines/contracts";
import { hideWindowsConsole } from "@threadlines/shared/childProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { planCliSpawn } from "../../cliSpawn.ts";
import { buildCursorCliEndpointArgs, stripCursorAnsi } from "../acp/CursorAcpSupport.ts";
import { type LaunchGate, withLaunchGateClosed } from "../managedRuntime/LaunchGate.ts";
import type { ProviderInstanceAuthFlows } from "../ProviderDriver.ts";
import { spawnAndCollect, type CommandResult } from "../providerSnapshot.ts";

/** How long `cursor-agent team switch` may take before failing. */
const TEAM_SWITCH_TIMEOUT = Duration.seconds(30);
/** Cursor team IDs are numeric (or safe identifier tokens); reject shell/flag metacharacters. */
const CURSOR_TEAM_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

const failure = (message: string) => ({ message });

export type CursorTeamSwitchParseResult =
  | { readonly ok: true; readonly teamName?: string }
  | { readonly ok: false; readonly message: string };

function isTeamSwitchUnsupported(output: string): boolean {
  const lower = output.toLowerCase();
  return (
    lower.includes("unknown command") ||
    lower.includes("unrecognized command") ||
    lower.includes("unexpected argument") ||
    lower.includes("unknown option '--format'") ||
    lower.includes("unrecognized option '--format'") ||
    lower.includes("unknown argument '--format'")
  );
}

/** Parse the exit status and output of `cursor-agent team switch <id> --format json`. */
export function parseCursorTeamSwitchOutput(result: CommandResult): CursorTeamSwitchParseResult {
  const cleanStdout = stripCursorAnsi(result.stdout).trim();
  const cleanStderr = stripCursorAnsi(result.stderr).trim();

  if (result.code === 0) {
    if (cleanStdout.startsWith("{")) {
      try {
        const parsed = JSON.parse(cleanStdout) as {
          readonly status?: unknown;
          readonly team?: { readonly name?: unknown } | null;
        };
        const teamName =
          typeof parsed.team?.name === "string" && parsed.team.name.trim().length > 0
            ? parsed.team.name.trim()
            : undefined;
        return teamName ? { ok: true, teamName } : { ok: true };
      } catch {
        // Exit code 0 with non-JSON text still means the CLI switched teams.
      }
    }
    return { ok: true };
  }

  const combined = `${cleanStdout}\n${cleanStderr}`;
  if (isTeamSwitchUnsupported(combined)) {
    return {
      ok: false,
      message:
        "This Cursor Agent CLI doesn't support team switching. Run `cursor-agent update` and try again.",
    };
  }

  const detail = cleanStderr || cleanStdout;
  if (detail.length > 0) {
    return { ok: false, message: detail };
  }
  if (result.signal) {
    return { ok: false, message: `Cursor team switch exited with signal ${result.signal}.` };
  }
  return { ok: false, message: "Cursor couldn't switch teams." };
}

export function makeCursorTeamSwitchFlows(input: {
  readonly settings: CursorSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  /** Held by every Cursor chat and standby runtime of the instance (see AcpAdapter). */
  readonly gate: LaunchGate;
  /** Stops every Cursor chat and standby runtime of the instance; run while draining the gate. */
  readonly stopSessions: Effect.Effect<void>;
  /** Clears cached team probe memory on switch so the follow-up refresh never reuses old teams. */
  readonly clearTeamMemory?: () => void;
}): ProviderInstanceAuthFlows {
  const switchTeam = (teamId: string, emit: (line: string) => Effect.Effect<void>) =>
    Effect.gen(function* () {
      yield* emit("Switching Cursor team…");
      const args = [
        ...buildCursorCliEndpointArgs(input.settings),
        "team",
        "switch",
        teamId,
        "--format",
        "json",
      ];
      const plan = planCliSpawn(input.settings.binaryPath, args, input.environment);
      const outcome = yield* spawnAndCollect(
        input.settings.binaryPath,
        ChildProcess.make(
          plan.command,
          [...plan.args],
          hideWindowsConsole({ ...plan.options, env: input.environment, stdin: "ignore" }),
        ),
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, input.spawner),
        Effect.timeoutOption(TEAM_SWITCH_TIMEOUT),
        Effect.result,
      );

      if (Result.isFailure(outcome)) {
        const error = outcome.failure;
        return yield* Effect.fail(
          failure(
            error instanceof Error && error.message.trim().length > 0
              ? error.message.trim()
              : "Cursor couldn't switch teams.",
          ),
        );
      }

      if (Option.isNone(outcome.success)) {
        return yield* Effect.fail(failure("Cursor took too long to switch teams. Try again."));
      }

      const parsed = parseCursorTeamSwitchOutput(outcome.success.value);
      if (!parsed.ok) {
        return yield* Effect.fail(failure(parsed.message));
      }

      input.clearTeamMemory?.();
      yield* emit(parsed.teamName ? `Switched to ${parsed.teamName}.` : "Switched Cursor team.");
    });

  return {
    flows: ["switch-workspace"],
    describe: () => "Switch Cursor team",
    run: ({ flow, workspaceId, report: emit }) => {
      const trimmedId = workspaceId?.trim();
      if (flow !== "switch-workspace" || !trimmedId || !CURSOR_TEAM_ID_PATTERN.test(trimmedId)) {
        return Effect.fail(failure("Pick a workspace to switch to."));
      }
      return withLaunchGateClosed(
        input.gate,
        {
          whenAlreadyClosed: () => failure("Cursor is already switching teams."),
          whenStillHeld: () =>
            failure("Cursor chats didn't stop in time, so nothing was switched. Try again."),
          stop: input.stopSessions,
          onWaiting: emit("Stopping Cursor chats on this computer…"),
        },
        switchTeam(trimmedId, emit),
      );
    },
    completeRedirect: () =>
      Effect.fail(failure("Cursor team switching doesn't wait for a browser address.")),
  };
}
