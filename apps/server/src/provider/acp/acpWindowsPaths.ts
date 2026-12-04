/**
 * Some ACP agents on Windows (Antigravity) report a finished edit's path as a
 * file URL's pathname, `/C:/My%20Project/a.ts`, instead of `C:\My Project\a.ts`.
 * These read such a pathname as the native path it names.
 *
 * For showing and counting what an edit did only. Approval decisions compare
 * the paths an agent asks about as given.
 */

const DRIVE_URL_PATHNAME = /^\/[A-Za-z]:\//u;

/**
 * Each name decoded on its own: one that doesn't decode (a bare `%`), or
 * would decode into a separator (`%2F`, `%5C`), stays as written, so no
 * decoding ever adds a folder step.
 */
function decodeNames(drivePath: string): string {
  return drivePath
    .split("/")
    .map((name) => {
      try {
        const decoded = decodeURIComponent(name);
        return /[\\/]/u.test(decoded) ? name : decoded;
      } catch {
        return name;
      }
    })
    .join("\\");
}

/**
 * The native path a `/C:/...` pathname names, decoded; anything not in that
 * form comes back unchanged.
 */
export function windowsPathFromUrlPathname(value: string): string {
  return DRIVE_URL_PATHNAME.test(value) ? decodeNames(value.slice(1)) : value;
}

/**
 * Both readings of a `/C:/...` pathname, decoded first and then as written
 * (a real name can hold `%20`); anything not in that form is its only reading.
 */
export function windowsPathReadingsFromUrlPathname(value: string): ReadonlyArray<string> {
  if (!DRIVE_URL_PATHNAME.test(value)) return [value];
  const decoded = decodeNames(value.slice(1));
  const asWritten = value.slice(1).replaceAll("/", "\\");
  return decoded === asWritten ? [decoded] : [decoded, asWritten];
}
