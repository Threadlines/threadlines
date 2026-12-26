/**
 * Telling a background command left running on purpose (a dev server) from one
 * whose end the agent waits for (a test run), when the agent doesn't say.
 *
 * Both look the same to a provider, and both wake the agent when they exit. How
 * long it has run is what tells them apart: of 86 unmarked commands that
 * finished on their own, the longest took 14 minutes, and nearly everything
 * older was a server.
 */
import * as Duration from "effect/Duration";

const LEFT_RUNNING_AFTER_MS = Duration.toMillis(Duration.minutes(20));

/**
 * Which commands stop counting as awaited: `left-running`, the ones old enough
 * to be servers (the user's next message to the same agent); `all`, every one
 * (the user moved on to another agent, which can't start while this one waits).
 */
export type CommandRelease = "left-running" | "all";

export function releasesCommand(
  release: CommandRelease,
  startedAtMs: number | undefined,
  nowMs: number,
): boolean {
  return (
    release === "all" || (startedAtMs !== undefined && nowMs - startedAtMs >= LEFT_RUNNING_AFTER_MS)
  );
}
