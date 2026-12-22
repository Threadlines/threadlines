/**
 * Folders outside its checkout that a review's request points at. An agent
 * often asks for a review of work that sits in another chat's worktree, or
 * writes the brief to a file first, and some reviewers can open only the
 * folders they are given. Only a folder of the same project counts, and only
 * when the request names it.
 */
const escapeForRegExp = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

/** `path` as a whole path in a text: not the tail of a longer one, nor the start of another name. */
const wholePath = (path: string, below = "") =>
  new RegExp(`(?<![\\w.~-])${escapeForRegExp(path)}${below}(?![\\w-]|\\.\\w)`, "g");

/** The repository's other checkouts the request names, or names a file in. */
export function checkoutsNamedIn(
  request: string,
  cwd: string,
  checkouts: ReadonlyArray<string>,
): ReadonlyArray<string> {
  let rest = request;
  // Longest first, taking each match out: a file in a checkout that sits inside
  // another one does not open the outer one too.
  return [...new Set([cwd, ...checkouts])]
    .toSorted((a, b) => b.length - a.length)
    .filter((path) => {
      const before = rest;
      rest = rest.replace(wholePath(path), " ");
      return rest !== before && path !== cwd;
    });
}

/** The threads whose page assets folder, one level below `assetsRoot`, the request names. */
export function assetsThreadsNamedIn(request: string, assetsRoot: string): ReadonlyArray<string> {
  // macOS keeps its temp folder in /private/var and also calls it /var.
  const spellings = [assetsRoot, `/private${assetsRoot}`];
  return [
    ...new Set(
      spellings.flatMap((root) =>
        Array.from(request.matchAll(wholePath(root, "/([\\w-]+)")), (match) => match[1]!),
      ),
    ),
  ];
}
