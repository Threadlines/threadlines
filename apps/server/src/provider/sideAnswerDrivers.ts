/**
 * Which drivers can run a room's side answer here: a locked-down,
 * read-only runtime that cannot edit, ask the user, or load the user's or
 * the project's hooks, plugins and MCP servers (docs/design/rooms-slice-2.md).
 *
 * Independent reviews can also use a fresh isolated runtime or a captured
 * diff without tools. Each additional provider advertises that separately.
 */
export function driverAnswersOnTheSide(
  driver: string | undefined,
  _platform: NodeJS.Platform = process.platform,
): boolean {
  switch (driver) {
    case "codex":
    case "claudeAgent":
      return true;
    default:
      return false;
  }
}

/** The drivers that can, in words, for a refusal. */
export function sideAnswerDriversInWords(_platform: NodeJS.Platform = process.platform): string {
  return "only Codex and Claude agents can";
}
