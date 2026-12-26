// @effect-diagnostics nodeBuiltinImport:off
/**
 * The folders someone already works in with Claude and Codex, for the start
 * screen: nobody should have to look for a project they had open an hour ago.
 *
 * Only the agents' own history is read, and of that only the folder each
 * conversation was started in. The folders are checked for being there and for
 * the repository they belong to, no more. Where macOS guards a folder
 * (Documents, Desktop, iCloud, other disks) not even that: the system would ask
 * for access before the user has clicked anything.
 *
 * @module workspace/RecentAgentFolders
 */
import * as NodeOS from "node:os";

import type { RecentAgentFolder } from "@threadlines/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

/** Folders in one answer. */
const MAX_FOLDERS = 20;
/** Claude keeps one history folder per project; the newest ones are enough. */
const MAX_CLAUDE_PROJECTS = 200;
/** Codex files every conversation by day. */
const MAX_CODEX_SESSIONS = 500;
const MAX_CODEX_DAYS = 90;
/** The folder is on one of a conversation's first lines, but a pasted picture can come first. */
const CLAUDE_HEAD_BYTES = 256 * 1024;
const CODEX_HEAD_BYTES = 64 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const READ_CONCURRENCY = 8;
/** What was found by then is the answer. */
const SCAN_TIMEOUT = Duration.seconds(3);

type Agent = RecentAgentFolder["agent"];

export interface RecentAgentFoldersInput extends RecordedFoldersInput {
  /** `<Claude's folder>/projects`. */
  readonly claudeProjectsDir: string;
  /** `<Codex's folder>/sessions`. */
  readonly codexSessionsDir: string;
}

/**
 * The folder a conversation was started in. Matched rather than parsed,
 * because the head can end mid-line. A copy of these words inside a message
 * has its quotes escaped, so it never matches.
 */
export function readRecordedFolder(head: string): string | null {
  const match = /"cwd":("(?:[^"\\]|\\.)*")/u.exec(head);
  if (!match) return null;
  try {
    const folder: unknown = JSON.parse(match[1]!);
    return typeof folder === "string" && folder.trim().length > 0 ? folder : null;
  } catch {
    return null;
  }
}

function defaultTempDirs(platform: NodeJS.Platform): ReadonlyArray<string> {
  return platform === "win32"
    ? [NodeOS.tmpdir()]
    : [
        NodeOS.tmpdir(),
        "/tmp",
        "/private/tmp",
        "/var/folders",
        "/private/var/folders",
        "/var/tmp",
        "/private/var/tmp",
      ];
}

/** What macOS asks about before an app may read it, by lowercase name in the home folder. */
const GUARDED_HOME_FOLDERS = new Set([
  "desktop",
  "documents",
  "downloads",
  "movies",
  "music",
  "pictures",
  ".trash",
]);
/** More links than this on the way to a folder lead nowhere. */
const MAX_LINKS = 40;

type PathTools = Pick<Path.Path, "isAbsolute" | "relative" | "resolve" | "sep">;

interface Computer {
  readonly homeDir: string;
  readonly tempDirs: ReadonlyArray<string>;
  readonly platform: NodeJS.Platform;
  readonly path: PathTools;
}

/**
 * The way down from `parent` to `folder` in lowercase, or null when it isn't
 * inside. A Mac's disk doesn't tell upper and lower case apart.
 */
function wayDown(
  { path, platform }: Pick<Computer, "path" | "platform">,
  parent: string,
  folder: string,
): ReadonlyArray<string> | null {
  const relative =
    platform === "darwin"
      ? path.relative(parent.toLowerCase(), folder.toLowerCase())
      : path.relative(parent, folder);
  if (relative === "") return [];
  const parts = relative.toLowerCase().split(path.sep);
  return parts[0] === ".." || path.isAbsolute(relative) ? null : parts;
}

/** Whether macOS would ask the user before letting Threadlines read here. */
function asksForAccess(computer: Computer, folder: string): boolean {
  if (computer.platform !== "darwin") return false;
  // Another disk or a network share.
  if (wayDown(computer, "/Volumes", folder)) return true;
  const inHome = wayDown(computer, computer.homeDir, folder);
  return inHome !== null && (GUARDED_HOME_FOLDERS.has(inHome[0] ?? "") || inHome[0] === "library");
}

/**
 * Whether a recorded folder is worth offering, and how far it may be checked
 * before the user picks it:
 *
 * - `check`: it can be looked at.
 * - `trust`: macOS would ask first, so it is offered as recorded.
 * - `worktreeOnly`: an app's own folder. A worktree in there still says which
 *   repository it belongs to; anything else is not a project.
 *
 * Null for what is never a project: the home folder and everything above it,
 * temp folders, the folders everything lands in, and `~/Library`.
 */
export function placeRecordedFolder(
  computer: Computer,
  recorded: string,
): { readonly folder: string; readonly how: "check" | "trust" | "worktreeOnly" } | null {
  const { homeDir, tempDirs, platform, path } = computer;
  const plain =
    // Windows' long form of an ordinary path.
    platform === "win32" ? recorded.replace(/^\\\\\?\\(?=[a-z]:)/iu, "") : recorded;
  if (!path.isAbsolute(plain)) return null;
  let folder = path.resolve(plain);

  // A worktree Claude made inside a repository stands for the repository.
  const segments = folder.split(path.sep);
  const worktree = segments.findIndex(
    (segment, index) => segment === ".claude" && segments[index + 1] === "worktrees",
  );
  if (worktree > 0) folder = path.resolve(segments.slice(0, worktree).join(path.sep) + path.sep);

  if (wayDown(computer, folder, homeDir) !== null) return null;
  if (tempDirs.some((tempDir) => wayDown(computer, tempDir, folder) !== null)) return null;

  const [first, second, ...rest] = wayDown(computer, homeDir, folder) ?? [];
  if (first !== undefined) {
    if (second === undefined && GUARDED_HOME_FOLDERS.has(first)) return null;
    if (first === "library" && platform === "darwin") {
      const isCloud = second === "mobile documents" || second === "cloudstorage";
      return isCloud && rest.length > 1 ? { folder, how: "trust" } : null;
    }
    if (first === ".trash") return null;
    if (first.startsWith(".") || first === "appdata") return { folder, how: "worktreeOnly" };
  }
  return { folder, how: asksForAccess(computer, folder) ? "trust" : "check" };
}

/** The computer the recorded folders are on; the parts tests replace. */
export interface RecordedFoldersInput {
  readonly homeDir?: string;
  readonly tempDirs?: ReadonlyArray<string>;
  readonly platform?: NodeJS.Platform;
}

/**
 * Looks up the project folders conversations were recorded in, without
 * touching a folder macOS would ask about.
 */
export const makeRecordedFolders = Effect.fnUntraced(function* (input: RecordedFoldersInput) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = input.platform ?? process.platform;
  const homeDir = path.resolve(input.homeDir ?? NodeOS.homedir());
  const computer: Computer = {
    homeDir,
    tempDirs: (input.tempDirs ?? defaultTempDirs(platform)).map((dir) => path.resolve(dir)),
    platform,
    path,
  };

  const stat = (target: string) =>
    fileSystem.stat(target).pipe(
      Effect.map((info) => ({
        type: info.type,
        modifiedAt: Option.getOrUndefined(info.mtime)?.getTime() ?? 0,
      })),
      Effect.catch(() => Effect.succeed(null)),
    );
  const links = new Map<string, string | null>();
  /** Where a link points, asked of each path once. Null for anything else. */
  const linkTarget = Effect.fnUntraced(function* (target: string) {
    const known = links.get(target);
    if (known !== undefined) return known;
    const link = yield* fileSystem.readLink(target).pipe(Effect.catch(() => Effect.succeed(null)));
    links.set(target, link);
    return link;
  });

  /**
   * Whether a link on the way to `folder` leads where macOS asks. Followed one
   * step at a time, because looking at the folder itself would already ask.
   */
  const linksToGuarded = Effect.fnUntraced(function* (folder: string) {
    if (platform !== "darwin") return false;
    let reached = path.parse(folder).root;
    const ahead = folder.slice(reached.length).split(path.sep);
    for (let followed = 0; ahead.length > 0;) {
      const next = path.resolve(reached, ahead.shift()!);
      if (asksForAccess(computer, next)) return true;
      const link = yield* linkTarget(next);
      if (link === null) {
        reached = next;
        continue;
      }
      followed += 1;
      if (followed > MAX_LINKS) return true;
      const target = path.resolve(reached, link);
      reached = path.parse(target).root;
      ahead.unshift(...target.slice(reached.length).split(path.sep));
    }
    return false;
  });

  /** {@link placeRecordedFolder}, with the links on the way to it taken into account. */
  const place = Effect.fnUntraced(function* (recorded: string) {
    const placed = placeRecordedFolder(computer, recorded);
    if (placed === null || placed.how === "trust" || !(yield* linksToGuarded(placed.folder))) {
      return placed;
    }
    return placed.how === "check" ? { folder: placed.folder, how: "trust" as const } : null;
  });

  /**
   * The repository a linked worktree was cut from, by the pointer in its
   * `.git` file, or in the `.jj/repo` file of an extra Jujutsu workspace.
   */
  const mainCheckout = (worktree: string, kind: "git" | "jj") =>
    fileSystem
      .readFileString(
        kind === "git" ? path.join(worktree, ".git") : path.join(worktree, ".jj", "repo"),
      )
      .pipe(
        Effect.map((pointer) => {
          if (kind === "jj") {
            const repo = path.resolve(worktree, ".jj", pointer.trim());
            return /^(.+)[\\/]\.jj[\\/]repo$/u.exec(repo)?.[1] ?? null;
          }
          const gitDir = /^gitdir:\s*(.+?)\s*$/mu.exec(pointer)?.[1];
          if (gitDir === undefined) return null;
          return (
            /^(.+)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/u.exec(
              path.resolve(worktree, gitDir),
            )?.[1] ?? null
          );
        }),
        Effect.catch(() => Effect.succeed(null)),
      );

  /**
   * The project a recorded folder belongs to: the repository it is in (for a
   * worktree, the one it was cut from), else the folder itself. Null when there
   * is nothing to offer. `checked` is false for a folder macOS guards, which the
   * caller must not look into either. `inside` is the way from the worktree's own
   * root to the recorded folder, so a monorepo's app can be found again in the
   * repository.
   */
  const projectFolder = Effect.fnUntraced(function* (recorded: string) {
    const placed = yield* place(recorded);
    if (placed === null) return null;
    const { folder, how } = placed;
    if (how === "trust") return { folder, checked: false, inside: "" };
    const isOffered = how === "check";
    if ((yield* stat(folder))?.type !== "Directory") return null;
    for (let current = folder; ;) {
      const inside = path.relative(current, folder);
      const isJjWorkspace = (yield* stat(path.join(current, ".jj", "repo")))?.type === "File";
      const dotGit = yield* stat(path.join(current, ".git"));
      if (isJjWorkspace || dotGit?.type === "File") {
        const main = yield* mainCheckout(current, isJjWorkspace ? "jj" : "git");
        if (main !== null) {
          const mainPlaced = yield* place(main);
          if (mainPlaced === null || mainPlaced.how === "worktreeOnly") return null;
          if (mainPlaced.how === "trust") {
            return { folder: mainPlaced.folder, checked: false, inside };
          }
          return (yield* stat(mainPlaced.folder))?.type === "Directory"
            ? { folder: mainPlaced.folder, checked: true, inside }
            : null;
        }
      }
      if (dotGit !== null || (yield* stat(path.join(current, ".jj"))) !== null) {
        return isOffered ? { folder: current, checked: true, inside } : null;
      }
      const parent = path.dirname(current);
      // A home folder kept in git is not everyone's project.
      if (parent === current || wayDown(computer, parent, homeDir)?.length === 0) {
        return isOffered ? { folder, checked: true, inside: "" } : null;
      }
      current = parent;
    }
  });

  return { stat, linksToGuarded, projectFolder } as const;
});

export const listRecentAgentFolders = Effect.fn("listRecentAgentFolders")(function* (
  input: RecentAgentFoldersInput,
): Effect.fn.Return<ReadonlyArray<RecentAgentFolder>, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stat, linksToGuarded, projectFolder } = yield* makeRecordedFolders(input);
  const readHead = (file: string, maxBytes: number) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fileSystem.open(file);
        const decoder = new TextDecoder();
        let head = "";
        for (let read = 0; read < maxBytes;) {
          const chunk = yield* handle.readAlloc(READ_CHUNK_BYTES);
          if (Option.isNone(chunk) || chunk.value.length === 0) break;
          read += chunk.value.length;
          head += decoder.decode(chunk.value, { stream: true });
          const folder = readRecordedFolder(head);
          if (folder !== null) return folder;
        }
        return null;
      }),
    ).pipe(Effect.catch(() => Effect.succeed(null)));

  /** What is in a history folder. One kept where macOS asks is left alone too. */
  const list = Effect.fnUntraced(function* (directory: string) {
    if (yield* linksToGuarded(path.resolve(directory))) return [];
    return yield* fileSystem
      .readDirectory(directory)
      .pipe(Effect.catch(() => Effect.succeed<ReadonlyArray<string>>([])));
  });

  const found = new Map<string, { readonly agent: Agent; readonly lastUsedAt: number }>();
  const add = Effect.fnUntraced(function* (recorded: string, agent: Agent, lastUsedAt: number) {
    const placed = yield* projectFolder(recorded);
    if (placed === null) return;
    const { folder } = placed;
    const known = found.get(folder);
    if (!known || known.lastUsedAt < lastUsedAt) found.set(folder, { agent, lastUsedAt });
  });

  const readClaude = Effect.gen(function* () {
    const projects = yield* Effect.forEach(
      yield* list(input.claudeProjectsDir),
      (name) => {
        const directory = path.join(input.claudeProjectsDir, name);
        return linksToGuarded(path.resolve(directory)).pipe(
          Effect.flatMap((isGuarded) => (isGuarded ? Effect.succeed(null) : stat(directory))),
          Effect.map((info) => ({ directory, info })),
        );
      },
      { concurrency: READ_CONCURRENCY },
    );
    const newest = projects
      .filter(({ info }) => info?.type === "Directory")
      .toSorted((left, right) => right.info!.modifiedAt - left.info!.modifiedAt)
      .slice(0, MAX_CLAUDE_PROJECTS);
    yield* Effect.forEach(
      newest,
      ({ directory }) =>
        Effect.gen(function* () {
          const sessions = yield* Effect.forEach(
            (yield* list(directory)).filter((name) => name.endsWith(".jsonl")),
            (name) => {
              const file = path.join(directory, name);
              return stat(file).pipe(
                Effect.map((info) => ({ file, modifiedAt: info?.modifiedAt ?? 0 })),
              );
            },
          );
          sessions.sort((left, right) => right.modifiedAt - left.modifiedAt);
          // A conversation can end before its folder was written down.
          for (const { file, modifiedAt } of sessions.slice(0, 3)) {
            const folder = yield* readHead(file, CLAUDE_HEAD_BYTES);
            if (folder !== null) return yield* add(folder, "claudeAgent", modifiedAt);
          }
        }),
      { concurrency: READ_CONCURRENCY, discard: true },
    );
  });

  const readCodex = Effect.gen(function* () {
    const newestFirst = (directory: string) =>
      list(directory).pipe(Effect.map((names) => names.toSorted().toReversed()));
    const files: string[] = [];
    let days = 0;
    scan: for (const year of yield* newestFirst(input.codexSessionsDir)) {
      const yearDir = path.join(input.codexSessionsDir, year);
      for (const month of yield* newestFirst(yearDir)) {
        const monthDir = path.join(yearDir, month);
        for (const day of yield* newestFirst(monthDir)) {
          const dayDir = path.join(monthDir, day);
          for (const name of yield* newestFirst(dayDir)) {
            if (!name.startsWith("rollout-") || !name.endsWith(".jsonl")) continue;
            files.push(path.join(dayDir, name));
            if (files.length >= MAX_CODEX_SESSIONS) break scan;
          }
          days += 1;
          if (days >= MAX_CODEX_DAYS) break scan;
        }
      }
    }
    yield* Effect.forEach(
      files,
      (file) =>
        Effect.gen(function* () {
          const folder = yield* readHead(file, CODEX_HEAD_BYTES);
          if (folder === null) return;
          yield* add(folder, "codex", (yield* stat(file))?.modifiedAt ?? 0);
        }),
      { concurrency: READ_CONCURRENCY, discard: true },
    );
  });

  yield* Effect.all([readClaude, readCodex], { concurrency: 2, discard: true }).pipe(
    Effect.timeoutOption(SCAN_TIMEOUT),
  );

  return [...found]
    .toSorted(([, left], [, right]) => right.lastUsedAt - left.lastUsedAt)
    .slice(0, MAX_FOLDERS)
    .map(([folder, { agent, lastUsedAt }]) => ({
      path: folder,
      agent,
      lastUsedAt: new Date(lastUsedAt).toISOString(),
    }));
});
