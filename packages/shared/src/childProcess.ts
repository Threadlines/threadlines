import { ChildProcess } from "effect/process";

export type WindowsHiddenCommandOptions = ChildProcess.CommandOptions & {
  readonly windowsHide?: boolean | undefined;
};

export function hideWindowsConsole<Options extends ChildProcess.CommandOptions>(
  options: Options,
  platform: NodeJS.Platform = process.platform,
): Options {
  if (platform !== "win32") return options;
  return {
    ...options,
    windowsHide: true,
  } as Options;
}

/**
 * A command to start, through a shell when `options.shell` is set. Effect
 * refuses a shell together with separate arguments, so then the arguments go
 * into the command line, joined with spaces exactly as Node joins them for a
 * shell: callers still quote each word for that shell (cmd.exe on Windows).
 * Without a shell, the command and its arguments are passed as they are.
 */
export function makeCommandWithShell(
  command: string,
  args: ReadonlyArray<string>,
  options: ChildProcess.CommandOptions = {},
): ChildProcess.StandardCommand {
  return options.shell
    ? ChildProcess.make([command, ...args].join(" "), [], options)
    : ChildProcess.make(command, args, options);
}

const SIGNAL_EXIT_PATTERN = /receipt of signal:\s*'([^']+)'/i;

/**
 * Extracts the OS signal name (e.g. `SIGABRT`, `SIGKILL`) when Effect's
 * `ChildProcessHandle.exitCode` fails because the child was terminated by a
 * signal rather than exiting with a numeric code.
 */
export function parseChildProcessExitSignal(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (typeof current === "string") {
      const match = SIGNAL_EXIT_PATTERN.exec(current);
      if (match?.[1]) return match[1];
      break;
    }
    if (typeof current !== "object") break;
    if ("message" in current && typeof current.message === "string") {
      const match = SIGNAL_EXIT_PATTERN.exec(current.message);
      if (match?.[1]) return match[1];
    }
    if ("cause" in current && current.cause !== undefined) {
      current = current.cause;
      continue;
    }
    if (
      "reason" in current &&
      typeof current.reason === "object" &&
      current.reason !== null &&
      "cause" in current.reason
    ) {
      current = current.reason.cause;
      continue;
    }
    break;
  }
  return undefined;
}
