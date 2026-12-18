/**
 * How the chat reads file references in an agent's reply: which link
 * destinations, inline code spans and bare paths name a file, where a relative
 * one resolves against the thread's folder, and which of them are pictures.
 *
 * Shared so the chat (which draws them) and the server (which lists the
 * pictures the chat showed in the Media tab) apply one rule.
 *
 * @module chatLinks
 */
import type { ProjectEntry } from "@threadlines/contracts";

/**
 * Which paths the chat treats as pictures.
 *
 * One list, shared by every surface that can show an inline preview (markdown
 * links, inline-code references, bare paths in prose, tool rows), so a
 * screenshot referenced any of those ways is recognised the same way. The
 * server keeps its own set for what it is willing to serve; these are only
 * about what the client bothers to ask for.
 */
export const IMAGE_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  "avif",
  "bmp",
  "gif",
  "jpeg",
  "jpg",
  "png",
  "svg",
  "webp",
]);

const IMAGE_FILE_EXTENSION_PATTERN = /\.([A-Za-z0-9]+)$/u;
const IMAGE_POSITION_SUFFIX_PATTERN = /:\d+(?::\d+)?$/u;

/** Whether a path (optionally carrying a `:line[:column]` suffix) names an image. */
export function isImageFilePath(value: string): boolean {
  const withoutPosition = value.trim().replace(IMAGE_POSITION_SUFFIX_PATTERN, "");
  const withoutQuery = withoutPosition.split(/[?#]/u)[0] ?? withoutPosition;
  const extension = IMAGE_FILE_EXTENSION_PATTERN.exec(withoutQuery)?.[1];
  return extension !== undefined && IMAGE_FILE_EXTENSIONS.has(extension.toLowerCase());
}

function isWindowsAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith("/") || isWindowsAbsolutePath(value);
}

function isWindowsPathStyle(value: string): boolean {
  return isWindowsAbsolutePath(value) || /[A-Za-z]:\\/.test(value);
}

/** `value` without the slashes it ends in. A loop, not `/[\\/]+$/`: that
 *  pattern retries from every slash and slows to a crawl on a long run of them. */
function trimTrailingSeparators(value: string): string {
  let end = value.length;
  while (end > 0 && (value[end - 1] === "/" || value[end - 1] === "\\")) {
    end -= 1;
  }
  return value.slice(0, end);
}

function joinPath(base: string, next: string, separator: "/" | "\\"): string {
  const cleanBase = trimTrailingSeparators(base);
  if (separator === "\\") {
    return `${cleanBase}\\${next.replaceAll("/", "\\")}`;
  }
  return `${cleanBase}/${next.replace(/^\/+/, "")}`;
}

export function inferHomeFromCwd(cwd: string): string | undefined {
  const posixUser = cwd.match(/^\/Users\/([^/]+)/);
  if (posixUser?.[1]) {
    return `/Users/${posixUser[1]}`;
  }

  const posixHome = cwd.match(/^\/home\/([^/]+)/);
  if (posixHome?.[1]) {
    return `/home/${posixHome[1]}`;
  }

  const windowsUser = cwd.match(/^([A-Za-z]:[\\/]Users[\\/][^\\/]+)/);
  if (windowsUser?.[1]) {
    return windowsUser[1].replaceAll("/", "\\");
  }

  return undefined;
}

export function splitPathAndPosition(value: string): {
  path: string;
  line: string | undefined;
  column: string | undefined;
} {
  let path = value;
  let column: string | undefined;
  let line: string | undefined;

  const columnMatch = path.match(/:(\d+)$/);
  if (!columnMatch?.[1]) {
    return { path, line: undefined, column: undefined };
  }

  column = columnMatch[1];
  path = path.slice(0, -columnMatch[0].length);

  const lineMatch = path.match(/:(\d+)$/);
  if (lineMatch?.[1]) {
    line = lineMatch[1];
    path = path.slice(0, -lineMatch[0].length);
  } else {
    line = column;
    column = undefined;
  }

  return { path, line, column };
}

export function resolvePathLinkTarget(rawPath: string, cwd: string): string {
  const { path, line, column } = splitPathAndPosition(rawPath);

  let resolvedPath = path;
  if (path.startsWith("~/") || path.startsWith("~\\")) {
    const home = inferHomeFromCwd(cwd);
    if (home) {
      const separator: "/" | "\\" = isWindowsPathStyle(home) ? "\\" : "/";
      resolvedPath = joinPath(home, path.slice(2), separator);
    }
  } else if (!isAbsolutePath(path)) {
    const separator: "/" | "\\" = isWindowsPathStyle(cwd) ? "\\" : "/";
    resolvedPath = joinPath(cwd, path, separator);
  }

  if (!line) return resolvedPath;
  return `${resolvedPath}:${line}${column ? `:${column}` : ""}`;
}

const WINDOWS_DRIVE_PATH_PATTERN = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_PATH_PATTERN = /^\\\\/;
const EXTERNAL_SCHEME_PATTERN = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/;
const RELATIVE_PATH_PREFIX_PATTERN = /^(~[\\/]|\.{1,2}[\\/])/;
const RELATIVE_FILE_PATH_PATTERN = /^[A-Za-z0-9._-]+(?:[\\/][A-Za-z0-9._-]+)+(?::\d+){0,2}$/;
const RELATIVE_FILE_NAME_PATTERN = /^[A-Za-z0-9._-]+\.[A-Za-z0-9_-]+(?::\d+){0,2}$/;
const POSITION_SUFFIX_PATTERN = /:\d+(?::\d+)?$/;
const POSITION_ONLY_PATTERN = /^\d+(?::\d+)?$/;
const POSIX_FILE_ROOT_PREFIXES = [
  "/Users/",
  "/home/",
  "/tmp/",
  "/var/",
  "/etc/",
  "/opt/",
  "/mnt/",
  "/Volumes/",
  "/private/",
  "/root/",
] as const;

/**
 * Local dev servers, written the way people actually write them.
 *
 * `localhost:5173` is not a link to any markdown parser -- it has no scheme --
 * but in a coding transcript it is always an address, and being told to copy it
 * into a browser by hand is the wrong end of the tool. The port is required:
 * "localhost" on its own is a word in a sentence far more often than it is a
 * place to go.
 */
const LOCALHOST_HOST_SOURCE = "(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0)";
const BARE_LOCALHOST_PREFIX_REGEX = new RegExp(`${LOCALHOST_HOST_SOURCE}:\\d{1,5}`, "gi");
const WHOLE_LOCALHOST_URL_REGEX = new RegExp(
  `^(https?://)?${LOCALHOST_HOST_SOURCE}(:\\d{1,5})?(?:[/?#][^\\s]*)?$`,
  "i",
);
/** Characters that make a `localhost:` run part of something longer. */
const LOCALHOST_BOUNDARY_BLOCKERS = /[A-Za-z0-9._\-/:@]/;
const HTTP_SCHEME_PREFIX_REGEX = /https?:\/\//gi;
const HTTP_LINK_PREFIX_BLOCKER = /[A-Za-z0-9]/;
const URL_STOP_CHARACTER_REGEX = /[\s<>"`\u2013\u2014\u2018\u2019\u201C\u201D\u00AB\u00BB]/;
const URL_TRAILING_PUNCTUATION = ".,;:!?'\"";
const WEB_LINK_TRAILING_PUNCTUATION = ".,;:!?'\"*_~";

export interface BareLocalhostUrlMatch {
  readonly start: number;
  readonly end: number;
  /** The run as written, so the transcript still reads the way it was sent. */
  readonly text: string;
  /** The same address made loadable. */
  readonly url: string;
}

/** A web address found in plain text, either an explicit http(s) URL or a bare localhost:port. */
export interface WebLinkSpan {
  readonly start: number;
  readonly end: number;
  /** The matched run as written, so prose and the composer keep the user's exact text. */
  readonly text: string;
  /** The loadable URL (`http://` added when the match is a bare localhost address). */
  readonly url: string;
  readonly kind: "http" | "localhost";
}

function trimUrlTrailingPunctuation(
  value: string,
  punctuation: string = URL_TRAILING_PUNCTUATION,
): string {
  // Counted once and kept in step, not recounted per character: a run of
  // closing parentheses would otherwise cost its length squared.
  let openParen = 0;
  let closeParen = 0;
  for (const char of value) {
    if (char === "(") openParen += 1;
    else if (char === ")") closeParen += 1;
  }
  let end = value.length;
  while (end > 0) {
    const char = value[end - 1]!;
    if (punctuation.includes(char)) {
      end -= 1;
      continue;
    }
    if (char === ")" && closeParen > openParen) {
      end -= 1;
      closeParen -= 1;
      continue;
    }
    break;
  }
  return value.slice(0, end);
}

/**
 * Scans forward from `start` through URL characters while enforcing bracket
 * balance for `()`, `[]`, and `{}`. An unmatched closing bracket stops the scan
 * immediately so markdown links like `[https://x.dev](https://x.dev)` and
 * parentheticals like `(https://x.dev)—then` never swallow following text.
 */
function scanBalancedWebLinkEnd(text: string, start: number): number {
  let openParen = 0;
  let openBracket = 0;
  let openBrace = 0;
  let index = start;

  while (index < text.length) {
    const char = text[index]!;
    if (URL_STOP_CHARACTER_REGEX.test(char)) {
      break;
    }
    if (char === "(") {
      openParen += 1;
    } else if (char === ")") {
      if (openParen === 0) break;
      openParen -= 1;
    } else if (char === "[") {
      openBracket += 1;
    } else if (char === "]") {
      if (openBracket === 0) break;
      openBracket -= 1;
    } else if (char === "{") {
      openBrace += 1;
    } else if (char === "}") {
      if (openBrace === 0) break;
      openBrace -= 1;
    }
    index += 1;
  }

  return index;
}

function trimWebLinkTrailingPunctuation(value: string): string {
  let end = value.length;
  while (end > 0 && WEB_LINK_TRAILING_PUNCTUATION.includes(value[end - 1]!)) {
    end -= 1;
  }
  return value.slice(0, end);
}

function isValidHttpWebLink(value: string): boolean {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    // Require at least one alphanumeric character in the host so bare `https://`
    // or `https://.` is never promoted into a link.
    return parsed.hostname.length > 0 && /[A-Za-z0-9]/.test(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Every bare `host:port` run in a stretch of plain text, in order.
 *
 * Scheme-less by design: text that already carries `http://` is turned into a
 * link by the markdown autolinker before this ever sees it.
 */
export function findBareLocalhostUrls(text: string): BareLocalhostUrlMatch[] {
  const matches: BareLocalhostUrlMatch[] = [];
  const regex = new RegExp(BARE_LOCALHOST_PREFIX_REGEX.source, "gi");

  for (;;) {
    const match = regex.exec(text);
    if (match === null) {
      break;
    }
    const start = match.index;
    const hostPortEnd = start + match[0].length;
    const previous = start === 0 ? "" : text[start - 1]!;
    const beforePrevious = start <= 1 ? "" : text[start - 2]!;
    if (
      previous !== "" &&
      LOCALHOST_BOUNDARY_BLOCKERS.test(previous) &&
      // Leading markdown italic `_localhost:5173_` starts a token, whereas
      // `my_localhost:5173` joins an identifier.
      !(previous === "_" && !/[A-Za-z0-9]/.test(beforePrevious))
    ) {
      continue;
    }

    const nextAfterPort = text[hostPortEnd] ?? "";
    const scanEnd =
      nextAfterPort === "/" || nextAfterPort === "?" || nextAfterPort === "#"
        ? scanBalancedWebLinkEnd(text, hostPortEnd)
        : hostPortEnd;
    const following = text[scanEnd] ?? "";
    const afterFollowing = text[scanEnd + 1] ?? "";
    if (
      following !== "" &&
      LOCALHOST_BOUNDARY_BLOCKERS.test(following) &&
      // Sentence punctuation (`localhost:5173.` or `localhost:5173: ok`) or
      // closing markdown emphasis (`_localhost:5173_`) ends the address, while
      // `.example`, `:8080`, or `_foo` extends the token.
      !((following === "." || following === ":") && !/[A-Za-z0-9_/-]/.test(afterFollowing)) &&
      !(following === "_" && !/[A-Za-z0-9]/.test(afterFollowing))
    ) {
      continue;
    }

    const raw = trimWebLinkTrailingPunctuation(text.slice(start, scanEnd));
    if (!WHOLE_LOCALHOST_URL_REGEX.test(raw)) {
      continue;
    }
    matches.push({ start, end: start + raw.length, text: raw, url: `http://${raw}` });
    regex.lastIndex = Math.max(regex.lastIndex, start + raw.length);
  }
  return matches;
}

/**
 * Every web address in plain text: explicit `http(s)://` URLs plus bare
 * `localhost:port` / `127.0.0.1:port` / `0.0.0.0:port` addresses, ordered and
 * non-overlapping. Shared by the composer, user messages, and plain-text link
 * renderers so what reads as a link in one place reads as a link in all of them.
 */
export function findWebLinkSpans(text: string): WebLinkSpan[] {
  const spans: WebLinkSpan[] = [];
  const regex = new RegExp(HTTP_SCHEME_PREFIX_REGEX.source, "gi");

  for (;;) {
    const match = regex.exec(text);
    if (match === null) {
      break;
    }
    const start = match.index;
    const previous = start === 0 ? "" : text[start - 1]!;
    if (previous !== "" && HTTP_LINK_PREFIX_BLOCKER.test(previous)) {
      continue;
    }
    const scanEnd = scanBalancedWebLinkEnd(text, start);
    const raw = trimWebLinkTrailingPunctuation(text.slice(start, scanEnd));
    if (!isValidHttpWebLink(raw)) {
      continue;
    }
    spans.push({
      start,
      end: start + raw.length,
      text: raw,
      url: raw,
      kind: "http",
    });
    regex.lastIndex = Math.max(regex.lastIndex, start + raw.length);
  }

  for (const match of findBareLocalhostUrls(text)) {
    spans.push({
      start: match.start,
      end: match.end,
      text: match.text,
      url: match.url,
      kind: "localhost",
    });
  }

  if (spans.length <= 1) {
    return spans;
  }

  spans.sort((left, right) => left.start - right.start || right.end - left.end);

  const ordered: WebLinkSpan[] = [];
  let consumed = 0;
  for (const span of spans) {
    if (span.start < consumed) {
      continue;
    }
    ordered.push(span);
    consumed = span.end;
  }
  return ordered;
}

/**
 * The loadable address for a string that is entirely a localhost url, else null.
 *
 * Used for inline code spans, where the backticks already say "this is one
 * thing", so a scheme is optional and a bare host with a scheme but no port
 * (`http://localhost/health`) still counts.
 */
export function localhostUrlFromText(text: string): string | null {
  const trimmed = text.trim();
  const match = WHOLE_LOCALHOST_URL_REGEX.exec(trimmed);
  if (!match) {
    return null;
  }
  const scheme = match[1];
  const port = match[2];
  if (!scheme && !port) {
    return null;
  }
  return scheme ? trimmed : `http://${trimmed}`;
}

/**
 * A path shaped like nothing else, so it can be picked out of running prose.
 *
 * Only the four forms that cannot be mistaken for an English word: a Windows
 * drive (`C:\`, `C:/`), a POSIX absolute (`/`), a home path (`~/`), and an
 * explicit relative (`./`, `../`). A bare `screenshot.png` is deliberately not
 * here — it is as likely to be the name of a file being discussed as a file to
 * go and fetch, and guessing wrong means an unexpected picture in the middle of
 * a sentence.
 */
const BARE_IMAGE_PATH_REGEX = /(?:[A-Za-z]:[\\/]|~[\\/]|\.{1,2}[\\/]|\/)[^\s"'`<>|*?]+/g;
/** Characters that make a path run part of something longer. */
const BARE_PATH_BOUNDARY_BLOCKERS = /[A-Za-z0-9._\-/\\:@]/;

export interface BareImagePathMatch {
  readonly start: number;
  readonly end: number;
  /** The path as written, so the transcript still reads the way it was sent. */
  readonly text: string;
}

/**
 * Every bare image path in a stretch of plain text, in order.
 *
 * Scoped to plain text on purpose: paths inside links and backticks are already
 * recognised by the markdown pre-pass, and this only has to cover the case
 * where an agent simply typed where it put the screenshot.
 */
export function findBareImagePaths(text: string): BareImagePathMatch[] {
  const matches: BareImagePathMatch[] = [];
  for (const match of text.matchAll(BARE_IMAGE_PATH_REGEX)) {
    const start = match.index ?? 0;
    const previous = start === 0 ? "" : text[start - 1]!;
    if (previous !== "" && BARE_PATH_BOUNDARY_BLOCKERS.test(previous)) {
      continue;
    }
    const raw = trimUrlTrailingPunctuation(match[0]);
    if (raw.length === 0 || !isImageFilePath(raw) || !isLikelyPathCandidate(raw)) {
      continue;
    }
    matches.push({ start, end: start + raw.length, text: raw });
  }
  return matches;
}

/**
 * A Windows drive path, a home path, or a POSIX absolute path, ending in a file
 * name with a letter-led extension and an optional `:line[:column]`. Spaces are
 * allowed: this only ever sees the whole of an inline code span, whose
 * backticks already mark where the path starts and ends.
 */
const INLINE_ABSOLUTE_FILE_PATH_PATTERN =
  /^(?:[A-Za-z]:[\\/]|~?\/)[^"*<>?|#`\t]*\.[A-Za-z][A-Za-z0-9]{0,7}(?::\d+){0,2}$/;

/**
 * Whether inline code is, in its entirety, the absolute path of a file
 * (`C:\Users\me\Desktop\Threadlines X posts\home.png`). Such a path already
 * says where the file is, so it needs no workspace search to open. A POSIX path
 * must start at a root files live under, so a route like `/api/users.json`
 * stays code.
 */
export function isAbsoluteInlineFilePath(text: string): boolean {
  const trimmed = text.trim();
  if (!INLINE_ABSOLUTE_FILE_PATH_PATTERN.test(trimmed)) return false;
  return (
    !trimmed.startsWith("/") || POSIX_FILE_ROOT_PREFIXES.some((root) => trimmed.startsWith(root))
  );
}
function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function unwrapMarkdownLinkDestination(value: string): string {
  return value.startsWith("<") && value.endsWith(">") ? value.slice(1, -1) : value;
}

export function normalizeMarkdownLinkDestination(value: string): string {
  return unwrapMarkdownLinkDestination(value.trim());
}

function stripSearchAndHash(value: string): { path: string; hash: string } {
  const hashIndex = value.indexOf("#");
  const pathWithSearch = hashIndex >= 0 ? value.slice(0, hashIndex) : value;
  const rawHash = hashIndex >= 0 ? value.slice(hashIndex) : "";
  const queryIndex = pathWithSearch.indexOf("?");
  const path = queryIndex >= 0 ? pathWithSearch.slice(0, queryIndex) : pathWithSearch;
  return { path, hash: rawHash };
}

function normalizeWindowsDrivePath(path: string): string {
  return /^\/[A-Za-z]:[\\/]/.test(path) ? path.slice(1) : path;
}

function encodeFileUrlPath(path: string): string {
  return path
    .split("/")
    .map((segment, index) =>
      index === 0 && /^[A-Za-z]:$/.test(segment) ? segment : encodeURIComponent(segment),
    )
    .join("/");
}

export function toMarkdownFileUrlHref(
  filePath: string,
  position?: { readonly line?: number | undefined; readonly column?: number | undefined },
): string {
  const normalizedPath = filePath.replaceAll("\\", "/");
  const fileUrlPath = WINDOWS_DRIVE_PATH_PATTERN.test(normalizedPath)
    ? `/${encodeFileUrlPath(normalizedPath)}`
    : encodeFileUrlPath(normalizedPath);
  const line = position?.line;
  const column = position?.column;
  const hash = line ? `#L${line}${column ? `C${column}` : ""}` : "";
  return `file://${fileUrlPath}${hash}`;
}

function parseFileUrlHref(
  href: string,
  options?: { readonly decodePath?: boolean },
): { path: string; hash: string } | null {
  try {
    const parsed = new URL(href);
    if (parsed.protocol.toLowerCase() !== "file:") return null;

    const rawPath = parsed.pathname;
    if (rawPath.length === 0) return null;

    // Browser URL parser encodes "C:/foo" as "/C:/foo" for file URLs.
    const normalizedPath = normalizeWindowsDrivePath(rawPath);

    return {
      path: options?.decodePath === false ? normalizedPath : safeDecode(normalizedPath),
      hash: parsed.hash,
    };
  } catch {
    return null;
  }
}

export function rewriteMarkdownFileUriHref(href: string | undefined): string | null {
  if (!href) return null;
  const normalizedHref = normalizeMarkdownLinkDestination(href);
  const target = parseFileUrlHref(normalizedHref, { decodePath: false });
  if (!target) return null;
  return `${target.path}${target.hash}`;
}

function looksLikePosixFilesystemPath(path: string): boolean {
  if (!path.startsWith("/")) return false;
  if (POSIX_FILE_ROOT_PREFIXES.some((prefix) => path.startsWith(prefix))) return true;
  if (POSITION_SUFFIX_PATTERN.test(path)) return true;
  const basename = path.slice(path.lastIndexOf("/") + 1);
  return /\.[A-Za-z0-9_-]+$/.test(basename);
}

function appendLineColumnFromHash(path: string, hash: string): string {
  if (!hash || POSITION_SUFFIX_PATTERN.test(path)) return path;
  const match = hash.match(/^#L(\d+)(?:C(\d+))?$/i);
  if (!match?.[1]) return path;
  const line = match[1];
  const column = match[2];
  return `${path}:${line}${column ? `:${column}` : ""}`;
}

function isLikelyPathCandidate(path: string): boolean {
  if (WINDOWS_DRIVE_PATH_PATTERN.test(path) || WINDOWS_UNC_PATH_PATTERN.test(path)) return true;
  if (RELATIVE_PATH_PREFIX_PATTERN.test(path)) return true;
  if (path.startsWith("/")) return looksLikePosixFilesystemPath(path);
  return RELATIVE_FILE_PATH_PATTERN.test(path) || RELATIVE_FILE_NAME_PATTERN.test(path);
}

function isRelativePath(path: string): boolean {
  return (
    RELATIVE_PATH_PREFIX_PATTERN.test(path) ||
    (!path.startsWith("/") &&
      !WINDOWS_DRIVE_PATH_PATTERN.test(path) &&
      !WINDOWS_UNC_PATH_PATTERN.test(path))
  );
}

function hasExternalScheme(path: string): boolean {
  const match = path.match(EXTERNAL_SCHEME_PATTERN);
  if (!match) return false;
  const rest = match[2] ?? "";
  if (rest.startsWith("//")) return true;
  return !POSITION_ONLY_PATTERN.test(rest);
}

export function resolveMarkdownFileLinkTarget(
  href: string | undefined,
  cwd?: string,
): string | null {
  if (!href) return null;
  const rawHref = normalizeMarkdownLinkDestination(href);
  if (rawHref.length === 0 || rawHref.startsWith("#")) return null;
  if (localhostUrlFromText(rawHref) !== null) return null;

  const fileUrlTarget = rawHref.toLowerCase().startsWith("file:")
    ? parseFileUrlHref(rawHref)
    : null;
  const source = fileUrlTarget ?? stripSearchAndHash(rawHref);
  const decodedPath = normalizeWindowsDrivePath(
    fileUrlTarget ? source.path.trim() : safeDecode(source.path.trim()),
  );
  const decodedHash = safeDecode(source.hash.trim());

  if (decodedPath.length === 0) return null;
  if (
    !WINDOWS_DRIVE_PATH_PATTERN.test(decodedPath) &&
    !WINDOWS_UNC_PATH_PATTERN.test(decodedPath) &&
    hasExternalScheme(decodedPath)
  ) {
    return null;
  }

  if (!isLikelyPathCandidate(decodedPath)) return null;

  const pathWithPosition = appendLineColumnFromHash(decodedPath, decodedHash);
  if (!isRelativePath(pathWithPosition)) {
    return pathWithPosition;
  }

  if (!cwd) return null;
  return resolvePathLinkTarget(pathWithPosition, cwd);
}

/**
 * Inline-code text that reads as a file reference: an optionally-pathed file
 * name with a letter-led extension and an optional `:line[:column]` suffix.
 * (`v0.1.0` and package names like `effect/Schema` deliberately do not match.)
 */
const CHAT_FILE_REFERENCE_PATTERN =
  /^(?<path>[\w.@~-]+(?:[\\/][\w.@~-]+)*\.[A-Za-z][A-Za-z0-9]{0,7})(?::(?<line>\d+)(?::\d+)?)?$/;

/** Bare dotted identifiers (`telemetry.step`, `tool.started`) are common in
 * technical prose and look exactly like extensionless file names to a regex.
 * A path makes intent explicit; a bare name needs a familiar file extension
 * before the chat turns it into a file chip. */
const CHAT_BARE_FILE_EXTENSIONS = new Set([
  "astro",
  "bash",
  "bat",
  "c",
  "cc",
  "cjs",
  "cpp",
  "cs",
  "css",
  "csv",
  "cxx",
  "env",
  "fish",
  "fs",
  "fsx",
  "gif",
  "go",
  "gql",
  "graphql",
  "h",
  "hpp",
  "htm",
  "html",
  "hxx",
  "ico",
  "java",
  "jpeg",
  "jpg",
  "js",
  "json",
  "jsonc",
  "jsx",
  "kt",
  "kts",
  "less",
  "lock",
  "md",
  "mdx",
  "mjs",
  "pdf",
  "php",
  "png",
  "proto",
  "ps1",
  "psm1",
  "py",
  "pyi",
  "rb",
  "rs",
  "sass",
  "scss",
  "sh",
  "sql",
  "svelte",
  "svg",
  "swift",
  "toml",
  "ts",
  "tsv",
  "tsx",
  "txt",
  "vue",
  "webp",
  "xml",
  "yaml",
  "yml",
  "zsh",
]);

export function parseChatFileReference(
  text: string,
): { path: string; line: number | undefined } | null {
  const match = CHAT_FILE_REFERENCE_PATTERN.exec(text.trim());
  if (!match?.groups?.path) {
    return null;
  }
  const path = match.groups.path;
  const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  if (!path.includes("/") && !path.includes("\\") && !CHAT_BARE_FILE_EXTENSIONS.has(extension)) {
    return null;
  }
  const line = match.groups.line ? Number.parseInt(match.groups.line, 10) : undefined;
  return { path, line };
}

/**
 * Files asked for per lookup. A current server returns only files the
 * reference can name, so two settle whether a path names one; an older one
 * ranks fuzzy hits, and the rest of the page gives the real ones room.
 */
export const FILE_REFERENCE_SEARCH_LIMIT = 32;

/** Which workspace search hit an inline-code reference names. */
export type ReferencedFileMatch =
  | { readonly status: "found"; readonly path: string }
  | { readonly status: "ambiguous" }
  | { readonly status: "none" };

/**
 * The workspace search hit an inline-code reference names. The search is
 * fuzzy, so its best hit can be some other file entirely: a reference only
 * ever resolves to a file whose path is it or ends with it. The file at the
 * path as written wins. Otherwise a bare name (`README.txt`) is the best-ranked
 * file with exactly that name, in whatever folder. A path is the one file whose
 * path ends with it, since agents often cite a path from inside a subfolder
 * (`Model/ReturnForm.php` for `shop/app/code/Buyfire/ReturnForm/Model/ReturnForm.php`);
 * when several do, nothing says which one is meant.
 */
export function findReferencedFile(
  entries: ReadonlyArray<ProjectEntry>,
  reference: string,
): ReferencedFileMatch {
  const wanted = reference.toLowerCase();
  const ending = `/${wanted}`;
  const matches = entries.filter((entry) => {
    if (entry.kind !== "file") return false;
    const path = entry.path.toLowerCase();
    return path === wanted || path.endsWith(ending);
  });
  // Exact spelling first: on a case-sensitive disk `src/Index.ts` and
  // `src/index.ts` are two files.
  const asWritten =
    matches.find((entry) => entry.path === reference) ??
    matches.find((entry) => entry.path.toLowerCase() === wanted);
  const best = asWritten ?? (wanted.includes("/") && matches.length > 1 ? undefined : matches[0]);
  if (best) {
    return { status: "found", path: best.path };
  }
  return matches.length > 1 ? { status: "ambiguous" } : { status: "none" };
}

/**
 * What one folder's path-ending search says an inline-code reference names
 * (`ProjectSearchEntriesInput.match: "path-ending"`). The file at the path as
 * written wins; past the index's size cap, one file found ending in a path is
 * not proof it is the only one, so that reads as ambiguous.
 */
export function placeReferenceInSearch(
  result: { readonly entries: ReadonlyArray<ProjectEntry>; readonly truncated: boolean },
  reference: string,
): ReferencedFileMatch {
  const match = findReferencedFile(result.entries, reference);
  const foundAsWritten = match.status === "found" && match.path === reference;
  if (result.truncated && reference.includes("/") && !foundAsWritten) {
    return match.status === "none" ? match : { status: "ambiguous" };
  }
  return match;
}
