/**
 * `room_diff` and an independent review's captured basis: fixed, read-only
 * git views of a room's checkout.
 *
 * Nothing here takes a command from the model. The views are a fixed set of
 * git invocations, run without a shell. The model supplies at most a
 * revision, a path, a search string, or blame line bounds, and none
 * reaches git as an option: a revision is resolved to a commit id with
 * `rev-parse --verify --end-of-options` first and only the id is used after;
 * a path must be repo-relative, cannot climb out with `..`, is taken
 * literally (no pathspec magic), and always follows `--`; a search string
 * is attached directly to `-S` or `-G` in the log, or follows `-e` in the code
 * search, with control characters refused; blame line bounds are positive
 * integers. No external diff or text conversion runs
 * (`--no-ext-diff --no-textconv`), the fsmonitor hook is off, and git takes
 * no optional locks, so a reader never writes the index under the agent that
 * is working. Output is bounded.
 *
 * The uncommitted view (untracked files included) goes through the git
 * driver's temp-index helper, the same capture checkpoints use. It runs the
 * repository's own clean filters, as every checkpoint already does.
 */
import type { RoomReviewInput } from "@threadlines/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { GitVcsDriverShape } from "../vcs/GitVcsDriver.ts";

export const ROOM_DIFF_VIEWS = [
  "status",
  "diff",
  "diff_stat",
  "log",
  "show",
  "blame",
  "grep",
] as const;
export type RoomDiffView = (typeof ROOM_DIFF_VIEWS)[number];

/** What `room_diff` returns at most, in characters. */
export const ROOM_DIFF_CHAR_LIMIT = 40_000;
/** What a review is handed at most, in characters. */
export const ROOM_REVIEW_DIFF_CHAR_LIMIT = 40_000;
const LOG_ENTRIES = 20;
/** What `grep` shows of one line, so a match in a minified file stays short. */
const GREP_LINE_CHAR_LIMIT = 300;
const GIT_TIMEOUT_MS = 20_000;
const GIT_MAX_OUTPUT_BYTES = 512 * 1024;
const REVISION_MAX_LENGTH = 256;
const PATH_MAX_LENGTH = 1_024;
/** Room for a pattern of a few dozen names: agents look for many callers at once. */
const SEARCH_MAX_LENGTH = 2_000;

/**
 * Every command runs with these: no fsmonitor hook, no untracked cache writes,
 * and no index refresh from `git diff` (GIT_OPTIONAL_LOCKS does not cover it).
 */
const GIT_PROFILE = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "diff.autoRefreshIndex=false",
] as const;
/** No optional index writes; paths are literal, never pathspec magic. */
const GIT_ENV: NodeJS.ProcessEnv = { GIT_OPTIONAL_LOCKS: "0", GIT_LITERAL_PATHSPECS: "1" };
const NO_CONVERSION = ["--no-color", "--no-ext-diff", "--no-textconv"] as const;

/**
 * Why a view could not be given: `refused` when the input was not something
 * this tool runs (an option-shaped revision, a path out of the checkout),
 * `failed` when the command itself failed.
 */
export class RoomGitError extends Error {
  override readonly name = "RoomGitError";
  readonly outcome: "refused" | "failed";
  constructor(message: string, outcome: "refused" | "failed" = "failed") {
    super(message);
    this.outcome = outcome;
  }
}

const fail = (message: string) => Effect.fail(new RoomGitError(message));
const refuse = (message: string) => new RoomGitError(message, "refused");

/**
 * A path as the model gave it, if it is a plain repo-relative path: not
 * absolute, not climbing out, no pathspec magic, no control characters.
 */
export function repoRelativePath(input: string): string | RoomGitError {
  const trimmed = input.trim().replace(/^(\.\/)+/, "");
  if (trimmed.length === 0 || trimmed === ".") {
    return refuse("Give a file or folder path relative to the checkout.");
  }
  if (trimmed.length > PATH_MAX_LENGTH || /\p{Cc}/u.test(trimmed)) {
    return refuse("That path is not a usable file path.");
  }
  if (/^([/\\]|[A-Za-z]:)/.test(trimmed) || trimmed.startsWith(":")) {
    return refuse("Paths must be relative to the checkout, like src/app.ts.");
  }
  if (trimmed.split(/[/\\]+/).includes("..")) {
    return refuse("Paths cannot leave the checkout (`..`).");
  }
  return trimmed;
}

/** Whether a revision is worth handing to `rev-parse` at all. */
function plausibleRevision(input: string): string | RoomGitError {
  const trimmed = input.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > REVISION_MAX_LENGTH ||
    trimmed.startsWith("-") ||
    /[\p{Cc}\s]/u.test(trimmed)
  ) {
    return refuse(`"${trimmed.slice(0, 80)}" is not a revision. Use a branch, tag or commit id.`);
  }
  return trimmed;
}

/** `a..b` or `a...b`, as git reads them: a missing side is HEAD. No revision has `..` in it. */
function revisionRange(input: string | undefined) {
  const parts = /^(.*?)(\.{2,3})(.*)$/s.exec(input?.trim() ?? "");
  if (parts === null) return undefined;
  const [, from = "", dots = "", to = ""] = parts;
  return { from: from || "HEAD", dots, to: to || "HEAD" };
}

/** `rev:path`, a file or folder as it was at a revision. */
function fileAtRevision(input: string | undefined) {
  // A colon in braces is a time, as in `HEAD@{2026-12-20 10:00}`.
  const parts = /^((?:[^:{]|\{[^}]*\})+):(.*)$/s.exec(input?.trim() ?? "");
  return parts === null ? undefined : { revision: parts[1]!, path: parts[2]! };
}

/** Whether search text is safe to hand to `git log` or `git grep`. */
function plausibleSearch(input: string): string | RoomGitError {
  if (
    input.length === 0 ||
    input.length > SEARCH_MAX_LENGTH * 2 ||
    Array.from(input).length > SEARCH_MAX_LENGTH ||
    /\p{Cc}/u.test(input)
  ) {
    return refuse(
      `Search text must be 1 to ${SEARCH_MAX_LENGTH} characters with no control characters.`,
    );
  }
  return input;
}

/** Validated `-L` arguments for `git blame`, or a refusal. */
function blameLineRangeArgs(
  startLine: number | undefined,
  endLine: number | undefined,
): ReadonlyArray<string> | RoomGitError {
  if (startLine === undefined && endLine === undefined) {
    return [];
  }
  if (startLine !== undefined && (!Number.isSafeInteger(startLine) || startLine < 1)) {
    return refuse("`startLine` must be a positive integer.");
  }
  if (endLine !== undefined && (!Number.isSafeInteger(endLine) || endLine < 1)) {
    return refuse("`endLine` must be a positive integer.");
  }
  if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
    return refuse("`endLine` must be greater than or equal to `startLine`.");
  }
  const range =
    startLine !== undefined && endLine !== undefined
      ? `${startLine},${endLine}`
      : startLine !== undefined
        ? `${startLine},`
        : `1,${endLine}`;
  return ["-L", range];
}

const clipOutput = (text: string, limit: number) =>
  text.length > limit
    ? { text: `${text.slice(0, limit)}\n[clipped at ${limit} characters]`, truncated: true }
    : { text, truncated: false };

export interface RoomDiffInput {
  readonly cwd: string;
  readonly view: RoomDiffView;
  /**
   * `diff`, `diff_stat`, `log`: from this revision to HEAD, or a range (`a..b`, `a...b`).
   * `show`, `blame`: the revision; for `show` also `rev:path`.
   */
  readonly base?: string | undefined;
  readonly path?: string | undefined;
  /**
   * `log`: only commits whose diff changes occurrences of this string (`-S`), or regex (`-G` when `regex` is true).
   * `grep`: the text to find in the files as they are now.
   */
  readonly search?: string | undefined;
  /** With `search`: it is a regex (Perl syntax in `grep`) instead of literal text. */
  readonly regex?: boolean | undefined;
  /** `blame` only: 1-based inclusive starting line. */
  readonly startLine?: number | undefined;
  /** `blame` only: 1-based inclusive ending line. */
  readonly endLine?: number | undefined;
}

export interface RoomDiffResult {
  readonly view: RoomDiffView;
  /** The resolved revisions the view used. */
  readonly base?: string;
  readonly head?: string;
  readonly output: string;
  readonly truncated: boolean;
}

export type RoomReviewBasisRequest = "uncommitted" | { readonly base: string };

export function makeRoomGit(git: Pick<GitVcsDriverShape, "execute" | "workingTreeDiff">) {
  /** `emptyExitCode`: the exit code that means "nothing found" rather than a failure. */
  const capture = (
    cwd: string,
    operation: string,
    args: ReadonlyArray<string>,
    emptyExitCode?: number,
  ) =>
    git
      .execute({
        operation: `RoomGit.${operation}`,
        cwd,
        args: [...GIT_PROFILE, ...args],
        env: GIT_ENV,
        allowNonZeroExit: true,
        timeoutMs: GIT_TIMEOUT_MS,
        maxOutputBytes: GIT_MAX_OUTPUT_BYTES,
        appendTruncationMarker: true,
      })
      .pipe(
        Effect.mapError((error) => new RoomGitError(error.detail)),
        Effect.flatMap((result) =>
          result.exitCode === 0 || result.exitCode === emptyExitCode
            ? Effect.succeed({ text: result.stdout, truncated: result.stdoutTruncated })
            : fail(
                result.stderr.trim().slice(0, 500) ||
                  `git ${operation} failed with exit code ${result.exitCode}.`,
              ),
        ),
      );

  const run = (cwd: string, operation: string, args: ReadonlyArray<string>) =>
    capture(cwd, operation, args).pipe(Effect.map(({ text }) => text));

  /** A revision's commit id, or a refusal naming what was asked. */
  const resolveCommit = (cwd: string, revision: string) =>
    Effect.gen(function* () {
      const plausible = plausibleRevision(revision);
      if (plausible instanceof RoomGitError) {
        return yield* Effect.fail(plausible);
      }
      const result = yield* git
        .execute({
          operation: "RoomGit.resolveCommit",
          cwd,
          args: [
            ...GIT_PROFILE,
            "rev-parse",
            "--verify",
            "--quiet",
            "--end-of-options",
            `${plausible}^{commit}`,
          ],
          env: GIT_ENV,
          allowNonZeroExit: true,
          timeoutMs: GIT_TIMEOUT_MS,
          maxOutputBytes: 4_096,
        })
        .pipe(Effect.mapError((error) => new RoomGitError(error.detail)));
      const commit = result.stdout.trim();
      if (result.exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(commit)) {
        return yield* Effect.fail(
          refuse(`"${plausible.slice(0, 80)}" is not a commit in this checkout.`),
        );
      }
      return commit;
    });

  /** Both ends of a range as commit ids, joined the way the agent wrote it. */
  const resolveRange = (cwd: string, range: NonNullable<ReturnType<typeof revisionRange>>) =>
    Effect.gen(function* () {
      const base = yield* resolveCommit(cwd, range.from);
      const head = yield* resolveCommit(cwd, range.to);
      return { base, head, revisions: `${base}${range.dots}${head}` };
    });

  const pathArgs = (path: string | undefined) =>
    Effect.gen(function* () {
      if (path === undefined) {
        return [] as ReadonlyArray<string>;
      }
      const relative = repoRelativePath(path);
      if (relative instanceof RoomGitError) {
        return yield* Effect.fail(relative);
      }
      return ["--", relative] as ReadonlyArray<string>;
    });

  /** The uncommitted changes, untracked files included, via the temp index. */
  const uncommittedDiff = (cwd: string, path: string | undefined) =>
    Effect.gen(function* () {
      const paths = yield* pathArgs(path);
      const { diff } = yield* git
        .workingTreeDiff({
          cwd,
          readOnlyProfile: true,
          ...(paths.length > 0 ? { filePaths: [paths[1]!] } : {}),
        })
        .pipe(Effect.mapError((error) => new RoomGitError(error.detail)));
      return diff;
    });

  const view = (input: RoomDiffInput) =>
    Effect.gen(function* () {
      if (
        input.view !== "log" &&
        input.view !== "grep" &&
        (input.search !== undefined || input.regex !== undefined)
      ) {
        return yield* Effect.fail(
          refuse('`search` and `regex` are only supported with `view: "grep"` or `"log"`.'),
        );
      }
      if (
        input.view !== "blame" &&
        (input.startLine !== undefined || input.endLine !== undefined)
      ) {
        return yield* Effect.fail(
          refuse('`startLine` and `endLine` are only supported with `view: "blame"`.'),
        );
      }
      if (input.regex === true && input.search === undefined) {
        return yield* Effect.fail(refuse("`regex: true` requires `search`."));
      }
      const paths = yield* pathArgs(input.path);
      const clipped = (text: string, extra?: { base?: string; head?: string }) => {
        const bounded = clipOutput(text, ROOM_DIFF_CHAR_LIMIT);
        return {
          view: input.view,
          ...extra,
          output: bounded.text.length > 0 ? bounded.text : "(nothing)",
          truncated: bounded.truncated,
        } satisfies RoomDiffResult;
      };
      switch (input.view) {
        case "status":
          return clipped(
            yield* run(input.cwd, "status", [
              "status",
              "--short",
              "--branch",
              "--untracked-files=all",
              ...paths,
            ]),
          );
        case "show": {
          const file = fileAtRevision(input.base);
          if (file !== undefined) {
            const commit = yield* resolveCommit(input.cwd, file.revision);
            const relative = /^\.?\/?$/.test(file.path) ? "" : repoRelativePath(file.path);
            if (relative instanceof RoomGitError) {
              return yield* Effect.fail(relative);
            }
            return clipped(
              // `./`: relative to the checkout's folder, as every other path here is.
              yield* run(input.cwd, "show", ["show", ...NO_CONVERSION, `${commit}:./${relative}`]),
              { head: commit },
            );
          }
          const commit = yield* resolveCommit(input.cwd, input.base ?? "HEAD");
          return clipped(
            yield* run(input.cwd, "show", [
              "show",
              ...NO_CONVERSION,
              "--format=fuller",
              "--stat",
              "--patch",
              commit,
              ...paths,
            ]),
            { head: commit },
          );
        }
        case "blame": {
          if (paths.length === 0) {
            return yield* Effect.fail(refuse("`blame` requires a repo-relative file `path`."));
          }
          const lineRange = blameLineRangeArgs(input.startLine, input.endLine);
          if (lineRange instanceof RoomGitError) {
            return yield* Effect.fail(lineRange);
          }
          const commit = yield* resolveCommit(input.cwd, input.base ?? "HEAD");
          return clipped(
            yield* run(input.cwd, "blame", [
              "-c",
              "color.ui=false",
              "-c",
              "blame.coloring=none",
              "blame",
              "--no-textconv",
              "--date=short",
              ...lineRange,
              commit,
              ...paths,
            ]),
            { head: commit },
          );
        }
        case "grep": {
          if (input.search === undefined) {
            return yield* Effect.fail(refuse("`grep` requires `search`, the text to find."));
          }
          if (input.base !== undefined) {
            return yield* Effect.fail(
              refuse("`grep` searches the files as they are now, so it takes no `base`."),
            );
          }
          const search = plausibleSearch(input.search);
          if (search instanceof RoomGitError) {
            return yield* Effect.fail(search);
          }
          // New files count too. Ignored ones (a local .env) stay out.
          const found = yield* capture(
            input.cwd,
            "grep",
            [
              // Git refuses `--untracked` while this is on.
              "-c",
              "submodule.recurse=false",
              "grep",
              "--untracked",
              "--no-color",
              "--no-column",
              "--no-textconv",
              "-I",
              "--line-number",
              "--heading",
              "--break",
              // The extended syntax finds nothing for `\b` or `\w` on macOS.
              input.regex === true ? "--perl-regexp" : "--fixed-strings",
              "-e",
              search,
              ...paths,
            ],
            1,
          );
          const result = clipped(
            found.text
              .split("\n")
              .map((line) =>
                line.length > GREP_LINE_CHAR_LIMIT
                  ? `${line.slice(0, GREP_LINE_CHAR_LIMIT)} [line cut]`
                  : line,
              )
              .join("\n"),
          );
          return {
            ...result,
            // A pattern read as plain text finds nothing, which looks like unused code.
            ...(found.text.length === 0 && input.regex !== true
              ? { output: "(nothing has this exact text; for a pattern, set `regex: true`)" }
              : {}),
            // Cutting long lines can bring output git had to stop back under the limit.
            truncated: result.truncated || found.truncated,
          };
        }
        case "log": {
          const search = input.search !== undefined ? plausibleSearch(input.search) : undefined;
          if (search instanceof RoomGitError) {
            return yield* Effect.fail(search);
          }
          const searchArgs =
            search !== undefined ? [input.regex === true ? `-G${search}` : `-S${search}`] : [];
          const range =
            input.base !== undefined
              ? yield* resolveRange(
                  input.cwd,
                  revisionRange(input.base) ?? { from: input.base, dots: "..", to: "HEAD" },
                )
              : undefined;
          return clipped(
            yield* run(input.cwd, "log", [
              "log",
              ...NO_CONVERSION,
              "-n",
              String(LOG_ENTRIES),
              "--date=iso-strict",
              "--format=%H %ad %an%n    %s",
              ...searchArgs,
              ...(range !== undefined ? [range.revisions] : []),
              ...paths,
            ]),
            range !== undefined ? { base: range.base, head: range.head } : undefined,
          );
        }
        case "diff":
        case "diff_stat": {
          const stat = input.view === "diff_stat" ? ["--stat=200"] : ["--patch"];
          if (input.base !== undefined) {
            const { base, head, revisions } = yield* resolveRange(
              input.cwd,
              revisionRange(input.base) ?? { from: input.base, dots: "..", to: "HEAD" },
            );
            return clipped(
              yield* run(input.cwd, input.view, [
                "diff",
                ...NO_CONVERSION,
                ...stat,
                revisions,
                ...paths,
              ]),
              { base, head },
            );
          }
          if (input.view === "diff") {
            return clipped(yield* uncommittedDiff(input.cwd, input.path));
          }
          // Tracked changes against HEAD, then the untracked files by name.
          const head = yield* resolveCommit(input.cwd, "HEAD").pipe(
            Effect.catch(() => Effect.succeed(undefined)),
          );
          const tracked =
            head !== undefined
              ? yield* run(input.cwd, "diff_stat", [
                  "diff",
                  ...NO_CONVERSION,
                  ...stat,
                  head,
                  ...paths,
                ])
              : "The checkout has no commits yet.\n";
          const untracked = (yield* run(input.cwd, "untracked", [
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
            ...paths,
          ]))
            .split("\0")
            .filter((entry) => entry.length > 0);
          return clipped(
            [
              tracked.trimEnd(),
              ...(untracked.length > 0
                ? [`Untracked files (${untracked.length}):`, ...untracked.map((f) => `  ${f}`)]
                : []),
            ]
              .filter((part) => part.length > 0)
              .join("\n"),
            head !== undefined ? { head } : undefined,
          );
        }
      }
    });

  /**
   * What an independent review is handed besides its request: the diff it
   * is asked to review, captured once, now, and bounded.
   */
  const captureReviewBasis = (cwd: string, request: RoomReviewBasisRequest) =>
    Effect.gen(function* () {
      const capturedAt = DateTime.formatIso(yield* DateTime.now);
      if (request === "uncommitted") {
        const head = yield* resolveCommit(cwd, "HEAD").pipe(
          Effect.catch(() => Effect.succeed(undefined)),
        );
        const diff = yield* uncommittedDiff(cwd, undefined);
        const bounded = clipOutput(diff, ROOM_REVIEW_DIFF_CHAR_LIMIT);
        return {
          basis: {
            kind: "uncommitted",
            ...(head !== undefined ? { base: head } : {}),
            files: countDiffFiles(diff),
            truncated: bounded.truncated || diff.includes("\n\n[truncated]"),
            capturedAt,
          },
          diff: bounded.text,
        } satisfies RoomReviewInput;
      }
      const base = yield* resolveCommit(cwd, request.base);
      const head = yield* resolveCommit(cwd, "HEAD");
      const diff = yield* run(cwd, "reviewDiff", ["diff", ...NO_CONVERSION, "--patch", base, head]);
      const names = yield* run(cwd, "reviewFiles", [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--name-only",
        "-z",
        base,
        head,
      ]);
      const bounded = clipOutput(diff, ROOM_REVIEW_DIFF_CHAR_LIMIT);
      return {
        basis: {
          kind: "range",
          base,
          head,
          files: names.split("\0").filter((entry) => entry.length > 0).length,
          truncated: bounded.truncated || diff.includes("\n\n[truncated]"),
          capturedAt,
        },
        diff: bounded.text,
      } satisfies RoomReviewInput;
    });

  return { view, captureReviewBasis };
}

/** Files in a unified diff, counted by their headers. */
const countDiffFiles = (diff: string) => diff.match(/^diff --git /gm)?.length ?? 0;
