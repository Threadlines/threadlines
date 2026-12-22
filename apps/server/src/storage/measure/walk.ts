// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - runs in a plain Node child process
/**
 * Adds up what a folder takes on disk, one file at a time. Runs in
 * `storage-scan-worker`, where blocking calls are the fastest way and hold up
 * nobody. The Mac helper (apps/desktop/native/macos/storage-measure/main.mm)
 * does the same walk. Keep the two in step.
 *
 * @module storage/measure/walk
 */
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import type { MeasuredFolder } from "../StorageMeasure.ts";
import type { FolderMeasured, FolderRequest } from "./protocol.ts";

/** How long the walk keeps its process busy before it looks at its messages. */
const BREATHE_MS = 50;
const PROGRESS_MS = 250;
const CLOCK_EVERY_ENTRIES = 64;

/** Volumes where two files can share blocks, by `statfs` type. Node can't see which do. */
const LINUX_SHARING_TYPES = new Set([
  0x9123683e, // btrfs
  0x58465342, // XFS
  0x2fc12fc1, // ZFS
  0xca451a4e, // bcachefs
]);
const MAC_HFS_TYPE = 17;

/** A Linux name can be any bytes. One that isn't UTF-8 keeps its path as bytes. */
type RawPath = string | Buffer;

interface Scope {
  readonly path: string;
  bytes: number;
  files: number;
  unreadable: number;
  failed: boolean;
  /** Links seen so far of each file that has several, by file ID. */
  links: Map<number | bigint, number>;
}

interface Folder {
  readonly path: RawPath;
  readonly name: string;
  readonly depth: number;
  readonly ownBytes: number;
  readonly fileId: bigint;
  readonly child: Scope | null;
  readonly named: Scope | null;
}

const newScope = (path: string): Scope => ({
  path,
  bytes: 0,
  files: 0,
  unreadable: 0,
  failed: false,
  links: new Map(),
});

const codeOf = (cause: unknown): string | undefined => (cause as NodeJS.ErrnoException).code;
const isGone = (cause: unknown): boolean => {
  const code = codeOf(cause);
  return code === "ENOENT" || code === "ENOTDIR";
};

const allocatedBytes = (stat: NodeFs.BigIntStats): number => Number(stat.blocks) * 512;

/**
 * Windows reports the volume's serial number in 32 or 64 bits depending on
 * which call it answered with, and 0 when it had to fall back on the listing.
 */
const deviceOf = (stat: NodeFs.BigIntStats): bigint =>
  process.platform === "win32" ? BigInt.asUintN(32, stat.dev) : stat.dev;

/** A number is cheaper in a map. Windows IDs need the bigint. */
const linkKey = (ino: bigint): number | bigint =>
  ino <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(ino) : ino;

const joinRaw = (folder: RawPath, name: RawPath): RawPath =>
  typeof folder === "string" && typeof name === "string"
    ? folder.endsWith(NodePath.sep)
      ? folder + name
      : folder + NodePath.sep + name
    : Buffer.concat([Buffer.from(folder), Buffer.from(NodePath.sep), Buffer.from(name)]);

function listFolder(path: RawPath): ReadonlyArray<RawPath> {
  if (typeof path !== "string") return NodeFs.readdirSync(path, { encoding: "buffer" });
  const names = NodeFs.readdirSync(path);
  // The replacement character stands for bytes that a string can't hold.
  return process.platform === "linux" && names.some((name) => name.includes("\ufffd"))
    ? NodeFs.readdirSync(path, { encoding: "buffer" })
    : names;
}

/** Skipped folders by their ID and files by folder and name, so another spelling of the path matches. */
function readSkips(paths: ReadonlyArray<string>, device: bigint) {
  const folders = new Set<bigint>();
  const files = new Set<string>();
  for (const path of paths) {
    try {
      const resolved = NodePath.resolve(path);
      const stat = NodeFs.lstatSync(resolved, { bigint: true });
      if (deviceOf(stat) !== device) continue;
      if (stat.isDirectory()) {
        folders.add(stat.ino);
      } else {
        const parent = NodeFs.statSync(NodePath.dirname(resolved), { bigint: true });
        files.add(`${parent.ino}/${NodePath.basename(resolved)}`);
      }
    } catch {
      // Not there, so there is nothing to skip.
    }
  }
  return { folders, files };
}

function mayShareSpace(request: FolderRequest): boolean {
  if (request.mayShareSpace === true) return true;
  if (process.platform === "win32") return false;
  try {
    const { type } = NodeFs.statfsSync(request.path);
    return process.platform === "darwin" ? type !== MAC_HFS_TYPE : LINUX_SHARING_TYPES.has(type);
  } catch {
    return process.platform === "darwin";
  }
}

/** Reads one folder. `onFiles` gets the files seen so far, a few times a second. */
export async function measureFolder(
  request: FolderRequest,
  onFiles: (files: number) => void,
): Promise<FolderMeasured> {
  const freed = request.count === "freed";
  const root = newScope(request.path);
  const children: Scope[] = [];
  const folders: Scope[] = [];
  const names = new Set(request.folderNames ?? []);
  const exact = !(freed && mayShareSpace(request));

  const describe = (scope: Scope): MeasuredFolder => ({
    path: scope.path,
    bytes: scope.failed ? null : scope.bytes,
    files: scope.failed ? 0 : scope.files,
    unreadable: scope.unreadable,
    exact,
  });
  const answer = (missing: boolean): FolderMeasured => ({
    ...describe(root),
    missing,
    children: missing ? [] : children.map(describe),
    folders: missing ? [] : folders.map(describe),
  });

  let rootStat: NodeFs.BigIntStats;
  try {
    rootStat = NodeFs.lstatSync(request.path, { bigint: true });
  } catch (cause) {
    if (isGone(cause)) return answer(true);
    root.failed = true;
    return answer(false);
  }
  const device = deviceOf(rootStat);
  const skip = readSkips(request.skip ?? [], device);
  if (skip.folders.has(rootStat.ino)) return answer(false);
  if (rootStat.isSymbolicLink()) {
    root.failed = true;
    return answer(false);
  }

  let seen = 0;
  const addFile = (scope: Scope, stat: NodeFs.BigIntStats, isLink: boolean) => {
    if (!isLink) scope.files += 1;
    if (stat.nlink <= 1n) {
      scope.bytes += allocatedBytes(stat);
      return;
    }
    const key = linkKey(stat.ino);
    const links = (scope.links.get(key) ?? 0) + 1;
    if (freed && links === Number(stat.nlink)) {
      scope.links.delete(key);
      scope.bytes += allocatedBytes(stat);
      return;
    }
    scope.links.set(key, links);
    if (!freed && links === 1) scope.bytes += allocatedBytes(stat);
  };

  if (!rootStat.isDirectory()) {
    addFile(root, rootStat, false);
    return answer(false);
  }

  /** The scopes a folder counts for, once it starts the ones of its own. */
  const enter = (folder: Folder) => {
    const path = folder.path.toString();
    const startsChild = request.children === true && folder.depth === 1;
    const startsNamed = folder.named === null && folder.depth > 0 && names.has(folder.name);
    const child = startsChild ? newScope(path) : folder.child;
    const named = startsNamed ? newScope(path) : folder.named;
    if (startsChild && child !== null) {
      children.push(child);
      stack.push(child);
    }
    if (startsNamed && named !== null) {
      folders.push(named);
      stack.push(named);
    }
    /** The folder itself could not be read: nothing for its own scopes, one more unread for those above. */
    const markFailed = () => {
      if (folder.depth === 0) {
        root.failed = true;
        return;
      }
      root.unreadable += 1;
      if (child !== null) {
        if (startsChild) child.failed = true;
        else child.unreadable += 1;
      }
      if (named !== null) {
        if (startsNamed) named.failed = true;
        else named.unreadable += 1;
      }
    };
    return { child, named, markFailed };
  };

  let breathedAt = performance.now();
  let reportedAt = breathedAt;
  const breathe = async () => {
    const now = performance.now();
    if (now - breathedAt < BREATHE_MS) return;
    if (now - reportedAt >= PROGRESS_MS) {
      reportedAt = now;
      onFiles(seen);
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    breathedAt = performance.now();
  };

  // Depth first, so a scope is done, and its link counts can go, when the
  // marker under its folders comes up.
  const stack: Array<Folder | Scope> = [
    {
      path: request.path,
      name: "",
      depth: 0,
      ownBytes: allocatedBytes(rootStat),
      fileId: rootStat.ino,
      child: null,
      named: null,
    },
  ];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    if ("links" in next) {
      next.links = new Map();
      continue;
    }
    const folder = next;
    let entries: ReadonlyArray<RawPath>;
    try {
      entries = listFolder(folder.path);
    } catch (cause) {
      if (isGone(cause)) {
        if (folder.depth === 0) return answer(true);
        continue;
      }
      enter(folder).markFailed();
      continue;
    }
    const { child, named, markFailed } = enter(folder);
    root.bytes += folder.ownBytes;
    if (child !== null) child.bytes += folder.ownBytes;
    if (named !== null) named.bytes += folder.ownBytes;

    let read = 0;
    let failed = 0;
    let sinceClock = 0;
    for (const entry of entries) {
      sinceClock += 1;
      if (sinceClock === CLOCK_EVERY_ENTRIES) {
        sinceClock = 0;
        await breathe();
      }
      const path = joinRaw(folder.path, entry);
      let stat: NodeFs.BigIntStats;
      try {
        stat = NodeFs.lstatSync(path, { bigint: true });
      } catch (cause) {
        if (!isGone(cause)) failed += 1;
        continue;
      }
      read += 1;
      const entryDevice = deviceOf(stat);
      if (entryDevice !== device && entryDevice !== 0n) continue;
      if (stat.isDirectory()) {
        if (skip.folders.has(stat.ino)) continue;
        stack.push({
          path,
          name: entry.toString(),
          depth: folder.depth + 1,
          ownBytes: allocatedBytes(stat),
          fileId: stat.ino,
          child,
          named,
        });
        continue;
      }
      if (skip.files.size > 0 && skip.files.has(`${folder.fileId}/${entry.toString()}`)) continue;
      const isLink = stat.isSymbolicLink();
      if (!isLink) seen += 1;
      addFile(root, stat, isLink);
      if (child !== null) addFile(child, stat, isLink);
      if (named !== null) addFile(named, stat, isLink);
    }
    if (failed > 0) {
      if (read === 0) {
        markFailed();
      } else {
        root.unreadable += 1;
        if (child !== null) child.unreadable += 1;
        if (named !== null) named.unreadable += 1;
      }
    }
    await breathe();
  }
  return answer(false);
}
