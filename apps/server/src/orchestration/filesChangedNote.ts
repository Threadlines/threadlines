/**
 * What an agent is told about files that changed after its last reply: the
 * user's own edits, another agent's, a pull. It remembers what it read, and
 * otherwise repeats a value that is no longer there.
 */
const MAX_PATHS = 10;
/** With the device note, well inside what a turn's note may hold. */
const MAX_LENGTH = 600;

export function filesChangedNote(paths: ReadonlyArray<string>): string | undefined {
  if (paths.length === 0) return undefined;
  const named: Array<string> = [];
  let length = 0;
  for (const path of paths) {
    // Quoted, so a line break in a name can't start a sentence of its own.
    const name = JSON.stringify(path);
    length += name.length + 2;
    if (named.length === MAX_PATHS || length > MAX_LENGTH) break;
    named.push(name);
  }
  const more = paths.length - named.length;
  const list =
    named.length === 0
      ? `${more} ${more === 1 ? "file" : "files"}`
      : `${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
  return `Changed in this checkout after your last reply: ${list}. What you read there before may be out of date.`;
}
