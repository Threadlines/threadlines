export function isWindowsDrivePath(value: string): boolean {
  return /^[a-zA-Z]:([/\\]|$)/.test(value);
}

export function isUncPath(value: string): boolean {
  // Match both Windows `\\server\share` and Git-for-Windows forward-slash `//server/share` UNC paths.
  return value.startsWith("\\\\") || /^\/\/[^/]+\/[^/]+/u.test(value);
}

export function isWindowsAbsolutePath(value: string): boolean {
  return isUncPath(value) || isWindowsDrivePath(value);
}

export function isExplicitRelativePath(value: string): boolean {
  return (
    value === "." ||
    value === ".." ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith(".\\") ||
    value.startsWith("..\\")
  );
}

export function normalizeFilesystemPathForComparison(value: string): string {
  const trimmed = value.trim();
  const isWindowsPath = isWindowsAbsolutePath(trimmed);
  const normalized = isWindowsPath ? trimmed.replaceAll("/", "\\").toLowerCase() : trimmed;
  const separator = isWindowsPath ? "\\" : "/";
  let end = normalized.length;
  while (end > 0 && normalized[end - 1] === separator) {
    end -= 1;
  }
  const withoutTrailingSeparators = normalized.slice(0, end);

  if (withoutTrailingSeparators.length > 0) {
    return withoutTrailingSeparators;
  }
  return normalized.startsWith("/") ? "/" : normalized;
}

export function areFilesystemPathsEqual(left: string, right: string): boolean {
  return normalizeFilesystemPathForComparison(left) === normalizeFilesystemPathForComparison(right);
}

/** `path` with its user home folder written as `~`, for display (`~/badcode`). */
export function shortenHomePath(path: string): string {
  const home = /^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)/.exec(path)?.[1];
  return home === undefined ? path : `~${path.slice(home.length)}`;
}

/** Whether `path` is `root` or sits inside it, however the separators are spelled. */
export function isFilesystemPathWithin(path: string, root: string): boolean {
  const inner = normalizeFilesystemPathForComparison(path);
  const outer = normalizeFilesystemPathForComparison(root);
  return inner === outer || inner.startsWith(`${outer}\\`) || inner.startsWith(`${outer}/`);
}

/**
 * Normalizes a workspace path for equality comparisons across separators,
 * trailing slashes, and case-insensitive filesystems.
 */
export function normalizeWorkspacePath(value: string): string {
  return value.replaceAll("\\", "/").replace(/\/+$/u, "").toLowerCase();
}
