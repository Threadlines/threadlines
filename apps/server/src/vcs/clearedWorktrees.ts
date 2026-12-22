/**
 * What a clear moved out of a worktree that stayed, saved before anything
 * moves: enough to finish or undo it after a crash, and to know when the
 * packages are back (docs/design/storage-page.md, "Steps for each worktree").
 *
 * One file per worktree in the state folder. Nothing in a checkout can
 * authorize a deletion here.
 */
// @effect-diagnostics nodeBuiltinImport:off
import { createHash, randomUUID } from "node:crypto";
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import { normalizeFilesystemPathForComparison } from "@threadlines/shared/path";
import * as Schema from "effect/Schema";

import { type FolderIdentity, removeTree, type RemoveResult } from "../storage/removeFolder.ts";
import { CLEARING_FOLDER_PREFIX } from "./WorktreeBuildFiles.ts";
import { type PackageRoot, readRealFolderIdentity } from "./clearableFolders.ts";
import { isSameFolderIdentity, readWorktreeFolderIdentity } from "./worktreeRoots.ts";

const PackageRootSchema = Schema.Struct({
  path: Schema.String,
  markers: Schema.Array(Schema.String),
});

const MovedFolder = Schema.Struct({
  /** Relative to the worktree. */
  path: Schema.String,
  kind: Schema.Literals(["packages", "build"]),
  root: Schema.NullOr(PackageRootSchema),
  identity: Schema.String,
  /** Beside the worktree, on the same volume. */
  holding: Schema.String,
});

const MissingPackages = Schema.Struct({
  path: Schema.String,
  markers: Schema.Array(Schema.String),
  sinceMs: Schema.Number,
});

const RecordSchema = Schema.Struct({
  version: Schema.Literal(1),
  path: Schema.String,
  /** The worktree folder's own identity. Another folder at the path is not this one. */
  identity: Schema.String,
  clearedAtMs: Schema.Number,
  /**
   * The worktree folder's modified time from before, which moving folders out
   * changes. Null once every move is done and `missing` says what went.
   */
  modifiedAtMs: Schema.NullOr(Schema.Number),
  setupHash: Schema.NullOr(Schema.String),
  /** Whether this checkout ran that setup script before. */
  setupRan: Schema.Boolean,
  setupStartedAtMs: Schema.NullOr(Schema.Number),
  /** Windows: where the worktree itself is for a moment, while asking if anything uses it. */
  probe: Schema.NullOr(Schema.String),
  /** Folders moved or about to be, until they are gone from the disk. */
  folders: Schema.Array(MovedFolder),
  missing: Schema.Array(MissingPackages),
});

export type ClearedWorktree = typeof RecordSchema.Type;
export type MovedFolder = typeof MovedFolder.Type;

export interface MissingWorktreePackages {
  /** The worktree's root, wherever inside it was asked about. */
  readonly path: string;
  readonly setupHash: string | null;
  readonly setupRan: boolean;
  readonly setupStartedAtMs: number | null;
  readonly roots: ReadonlyArray<PackageRoot>;
}

const decodeRecord = Schema.decodeUnknownSync(RecordSchema);
const codeOf = (cause: unknown) => (cause as NodeJS.ErrnoException | null)?.code;
/** True as well when it can't be looked at. */
const isThere = (target: string) =>
  NodeFs.lstat(target).then(
    () => true,
    (cause) => codeOf(cause) !== "ENOENT",
  );
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export type Rename = (from: string, to: string) => Promise<void>;
export type RemoveHolding = (target: string, identity: FolderIdentity) => Promise<RemoveResult>;

/** Windows refuses for a moment while a scanner looks at a folder. */
export async function renameFolder(
  from: string,
  to: string,
  rename: Rename = NodeFs.rename,
  attempts = process.platform === "win32" ? 10 : 1,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await rename(from, to);
    } catch (cause) {
      const held = ["EPERM", "EACCES", "EBUSY"].includes(codeOf(cause) ?? "");
      if (!held || attempt >= attempts) throw cause;
      await wait(100);
    }
  }
}

export function holdingPath(worktreePath: string): string {
  return NodePath.join(NodePath.dirname(worktreePath), CLEARING_FOLDER_PREFIX + randomUUID());
}

const isHoldingPathOf = (record: ClearedWorktree, target: string) =>
  NodePath.dirname(target) === NodePath.dirname(record.path) &&
  NodePath.basename(target).startsWith(CLEARING_FOLDER_PREFIX);

/** Installed again, as its package manager's marker shows. An older marker is a leftover. */
async function isBack(
  worktreePath: string,
  missing: ClearedWorktree["missing"][number],
): Promise<boolean> {
  const folder = NodePath.join(worktreePath, missing.path);
  const signs =
    missing.markers.length > 0
      ? missing.markers.map((name) => NodePath.join(folder, name))
      : [folder];
  for (const sign of signs) {
    try {
      if ((await NodeFs.stat(sign)).ctimeMs > missing.sinceMs) return true;
    } catch {
      // Not there yet.
    }
  }
  return false;
}

function addMissing(
  missing: ClearedWorktree["missing"],
  folders: ReadonlyArray<MovedFolder>,
  sinceMs: number,
): ClearedWorktree["missing"] {
  const roots = new Map(missing.map((entry) => [entry.path, entry]));
  for (const folder of folders) {
    if (folder.root !== null) roots.set(folder.root.path, { ...folder.root, sinceMs });
  }
  return [...roots.values()];
}

/** Lets a record's readers and writers in one at a time, across every store in this process. */
const turns = new Map<string, Promise<unknown>>();
function inTurn<T>(file: string, run: () => Promise<T>): Promise<T> {
  const next = (turns.get(file) ?? Promise.resolve()).then(run, run);
  const settled = next.catch(() => undefined);
  turns.set(file, settled);
  void settled.then(() => {
    if (turns.get(file) === settled) turns.delete(file);
  });
  return next;
}

export type ClearedWorktrees = ReturnType<typeof makeClearedWorktrees>;

export function makeClearedWorktrees(stateDir: string) {
  const directory = NodePath.join(stateDir, "cleared-worktrees");
  const fileOf = (worktreePath: string) =>
    NodePath.join(
      directory,
      `${createHash("sha256")
        .update(normalizeFilesystemPathForComparison(worktreePath))
        .digest("hex")}.json`,
    );

  /** Null when there is none. Throws for one that can't be read. */
  const readFile = async (file: string): Promise<ClearedWorktree | null> => {
    let raw: string;
    try {
      raw = await NodeFs.readFile(file, "utf8");
    } catch (cause) {
      if (codeOf(cause) === "ENOENT") return null;
      throw cause;
    }
    const record = decodeRecord(JSON.parse(raw));
    if (
      fileOf(record.path) !== file ||
      !record.folders.every((folder) => isHoldingPathOf(record, folder.holding)) ||
      (record.probe !== null && !isHoldingPathOf(record, record.probe))
    ) {
      throw new Error("Invalid cleared worktree record.");
    }
    return record;
  };

  /** On disk before this returns, because what it authorizes comes next. */
  const writeFile = async (record: ClearedWorktree): Promise<void> => {
    const file = fileOf(record.path);
    if (record.folders.length === 0 && record.missing.length === 0 && record.probe === null) {
      await NodeFs.rm(file, { force: true, maxRetries: 6, retryDelay: 30 });
      return;
    }
    await NodeFs.mkdir(directory, { recursive: true, mode: 0o700 });
    const next = `${file}.${randomUUID()}.tmp`;
    try {
      await NodeFs.writeFile(next, JSON.stringify(record), {
        mode: 0o600,
        flag: "wx",
        flush: true,
      });
      await renameFolder(next, file);
    } catch (cause) {
      await NodeFs.rm(next, { force: true }).catch(() => undefined);
      throw cause;
    }
    if (process.platform !== "win32") {
      const folder = await NodeFs.open(directory, "r");
      try {
        await folder.sync();
      } finally {
        await folder.close();
      }
    }
  };

  const update = (
    worktreePath: string,
    change: (record: ClearedWorktree | null) => ClearedWorktree | null,
  ): Promise<ClearedWorktree | null> =>
    inTurn(fileOf(worktreePath), async () => {
      const before = await readFile(fileOf(worktreePath));
      const after = change(before);
      if (after !== null && after !== before) await writeFile(after);
      return after;
    });

  /**
   * Moves folders out of a worktree, packages first, and saves what happened.
   * All packages move or none do. The caller holds the worktree alone and has
   * just checked every folder.
   */
  const moveOut = async (input: {
    readonly path: string;
    readonly folders: ReadonlyArray<{
      readonly path: string;
      readonly kind: MovedFolder["kind"];
      readonly root: PackageRoot | null;
      readonly identity: string;
    }>;
    readonly setupHash: string | null;
    readonly setupRan: boolean;
    readonly nowMs: number;
    readonly rename?: Rename;
  }): Promise<{ readonly moved: ReadonlyArray<MovedFolder>; readonly failure: string | null }> => {
    const rename: Rename = (from, to) => renameFolder(from, to, input.rename);
    const identity = await readWorktreeFolderIdentity(input.path);
    if (identity === null) return { moved: [], failure: "The worktree folder is gone." };
    const before = await NodeFs.stat(input.path);
    const planned: MovedFolder[] = input.folders.map((folder) => ({
      ...folder,
      holding: holdingPath(input.path),
    }));
    await update(input.path, (record) => {
      const same = record !== null && isSameFolderIdentity(record.identity, identity);
      // Packages an earlier clear took are still missing, and this one takes none.
      const earlier =
        same && record.missing.length > 0 && !planned.some((folder) => folder.kind === "packages")
          ? record
          : null;
      return {
        version: 1,
        path: input.path,
        identity,
        clearedAtMs: input.nowMs,
        modifiedAtMs: before.mtimeMs,
        setupHash: earlier ? earlier.setupHash : input.setupHash,
        setupRan: earlier ? earlier.setupRan : input.setupRan,
        setupStartedAtMs: earlier ? earlier.setupStartedAtMs : null,
        probe: null,
        folders: [...(record?.folders ?? []), ...planned],
        missing: same ? record.missing : [],
      };
    });

    const moved: MovedFolder[] = [];
    let failure: string | null = null;
    const putBack = async (folders: ReadonlyArray<MovedFolder>) => {
      for (const folder of folders.toReversed()) {
        try {
          await rename(folder.holding, NodePath.join(input.path, folder.path));
          moved.splice(moved.indexOf(folder), 1);
        } catch {
          // It stays moved, so its packages count as missing.
        }
      }
    };
    for (const folder of planned) {
      const from = NodePath.join(input.path, folder.path);
      try {
        await rename(from, folder.holding);
      } catch {
        if (folder.kind === "build") continue;
        failure = "Its packages are in use by another program.";
        await putBack(moved);
        break;
      }
      if (!isSameFolderIdentity(folder.identity, await readRealFolderIdentity(folder.holding))) {
        // A link took the place of a folder on the way, and this is someone
        // else's. Never listed as moved, so nothing here can delete it.
        failure = "A folder changed while it was being cleared.";
        await rename(folder.holding, from).catch(() => undefined);
        await putBack([...moved]);
        break;
      }
      moved.push(folder);
    }
    if (failure === null && moved.length === 0) {
      failure = "Its build files are in use by another program.";
    }

    await NodeFs.utimes(input.path, before.atimeMs / 1000, before.mtimeMs / 1000).catch(
      () => undefined,
    );
    const stranded: MovedFolder[] = [];
    for (const folder of planned) {
      if (moved.includes(folder)) continue;
      if (await isThere(folder.holding)) stranded.push(folder);
    }
    await update(input.path, (record) =>
      record === null
        ? null
        : {
            ...record,
            modifiedAtMs: null,
            folders: record.folders.filter(
              (folder) =>
                !planned.some((entry) => entry.holding === folder.holding) ||
                moved.some((entry) => entry.holding === folder.holding) ||
                stranded.some((entry) => entry.holding === folder.holding),
            ),
            missing: addMissing(record.missing, moved, input.nowMs),
          },
    );
    return { moved, failure };
  };

  /**
   * Finishes what a record started: puts the worktree itself back, deletes
   * folders that really moved and forgets those that never did. Anything it
   * doesn't recognise stays, and comes back in `unknown`.
   */
  const finish = async (
    worktreePath: string,
    readMounts: () => Promise<ReadonlyArray<string>>,
    remove: RemoveHolding = removeTree,
  ): Promise<{ readonly left: ReadonlyArray<string>; readonly unknown: ReadonlyArray<string> }> => {
    let record = await inTurn(fileOf(worktreePath), () => readFile(fileOf(worktreePath)));
    if (record === null) return { left: [], unknown: [] };
    // Its drive is not attached, so nothing can be said about any of it.
    if (!(await isThere(NodePath.dirname(worktreePath)))) {
      return { left: record.folders.map((folder) => folder.holding), unknown: [] };
    }
    if (record.probe !== null) {
      const { probe, identity } = record;
      if (await isThere(probe)) {
        if (
          (await isThere(worktreePath)) ||
          !isSameFolderIdentity(identity, await readRealFolderIdentity(probe))
        ) {
          return { left: [], unknown: [probe] };
        }
        await renameFolder(probe, worktreePath, undefined, 100);
      }
      record = await update(worktreePath, (now) => (now === null ? null : { ...now, probe: null }));
      if (record === null) return { left: [], unknown: [] };
    }

    const here = isSameFolderIdentity(
      record.identity,
      await readWorktreeFolderIdentity(worktreePath),
    );
    if (here && record.folders.length === 0) return { left: [], unknown: [] };
    const gone: MovedFolder[] = [];
    const waiting: MovedFolder[] = [];
    const unknown: MovedFolder[] = [];
    for (const folder of record.folders) {
      const held = await readRealFolderIdentity(folder.holding);
      const inPlace = isSameFolderIdentity(
        folder.identity,
        await readRealFolderIdentity(NodePath.join(worktreePath, folder.path)),
      );
      if (inPlace) continue;
      if (!(await isThere(folder.holding))) gone.push(folder);
      else if (isSameFolderIdentity(folder.identity, held)) waiting.push(folder);
      else unknown.push(folder);
    }
    const settled = record;
    // A clear that was cut short never got to put the modified time back.
    // Later work in the folder is not ours to hide.
    if (here && settled.modifiedAtMs !== null && gone.length + waiting.length > 0) {
      const now = await NodeFs.stat(worktreePath);
      if (now.mtimeMs > settled.modifiedAtMs && now.mtimeMs < settled.clearedAtMs + 60_000) {
        await NodeFs.utimes(
          worktreePath,
          settled.modifiedAtMs / 1000,
          settled.modifiedAtMs / 1000,
        ).catch(() => undefined);
      }
    }
    const unlisted = (settled.modifiedAtMs === null ? [] : [...gone, ...waiting]).filter(
      (folder) => !settled.missing.some((entry) => entry.path === folder.root?.path),
    );
    const missing = here ? addMissing(settled.missing, unlisted, settled.clearedAtMs) : [];
    await update(worktreePath, (now) =>
      now === null
        ? null
        : { ...now, modifiedAtMs: null, folders: [...waiting, ...unknown], missing },
    );

    const left: MovedFolder[] = [];
    if (waiting.length > 0) {
      const mounts = await readMounts().catch(() => null);
      for (const folder of waiting) {
        const crossesVolume =
          mounts === null ||
          mounts.some(
            (mount) => mount === folder.holding || mount.startsWith(folder.holding + NodePath.sep),
          );
        if (crossesVolume) {
          left.push(folder);
          continue;
        }
        const held = await readRealFolderIdentity(folder.holding);
        // Another volume number since the record, but the same folder.
        if (!isSameFolderIdentity(folder.identity, held)) {
          left.push(folder);
          continue;
        }
        const [dev = "", ino = ""] = held!.split(":");
        const result = await remove(folder.holding, { dev, ino }).catch(() => ({ left: 1 }));
        if (result.left > 0) left.push(folder);
      }
      await update(worktreePath, (now) =>
        now === null ? null : { ...now, folders: [...left, ...unknown] },
      );
    }
    return {
      left: left.map((folder) => folder.holding),
      unknown: unknown.map((folder) => folder.holding),
    };
  };

  /** Every worktree with a record. Skips files that can't be read. */
  const list = async (): Promise<ReadonlyArray<ClearedWorktree>> => {
    const names = await NodeFs.readdir(directory).catch(() => []);
    const records: ClearedWorktree[] = [];
    for (const name of names) {
      if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue;
      const record = await readFile(NodePath.join(directory, name)).catch(() => null);
      if (record !== null) records.push(record);
    }
    return records;
  };

  const recordAround = async (folder: string): Promise<ClearedWorktree | null> => {
    let current = await NodeFs.realpath(folder).catch(() => NodePath.resolve(folder));
    for (;;) {
      const record = await readFile(fileOf(current));
      if (record !== null) return record;
      const parent = NodePath.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  };

  /** The packages cleared from the worktree around `folder` that aren't back yet. */
  const missingPackages = async (folder: string): Promise<MissingWorktreePackages | null> => {
    const record = await recordAround(folder);
    if (record === null) return null;
    if (!isSameFolderIdentity(record.identity, await readWorktreeFolderIdentity(record.path))) {
      return null;
    }
    // Also right after a crash, before the record was gone through.
    const moved: MovedFolder[] = [];
    for (const entry of record.folders) {
      if (entry.root === null || record.modifiedAtMs === null) continue;
      const now = await readRealFolderIdentity(NodePath.join(record.path, entry.path));
      if (!isSameFolderIdentity(entry.identity, now)) moved.push(entry);
    }
    const unlisted = moved.filter(
      (entry) => !record.missing.some((known) => known.path === entry.root?.path),
    );
    const missing: Array<ClearedWorktree["missing"][number]> = [];
    for (const entry of addMissing(record.missing, unlisted, record.clearedAtMs)) {
      if (!(await isBack(record.path, entry))) missing.push(entry);
    }
    if (missing.length === 0) {
      if (record.missing.length > 0) await forgetMissing(record.path);
      return null;
    }
    return {
      path: record.path,
      setupHash: record.setupHash,
      setupRan: record.setupRan,
      setupStartedAtMs: record.setupStartedAtMs,
      roots: missing.map(({ path, markers }) => ({ path, markers })),
    };
  };

  const forgetMissing = async (worktreePath: string): Promise<void> => {
    await update(worktreePath, (record) => (record === null ? null : { ...record, missing: [] }));
  };

  return {
    moveOut,
    finish,
    list,
    missingPackages,
    /** Setup finished in the worktree around `folder`, so its packages are back. */
    packagesBack: async (folder: string): Promise<void> => {
      const record = await recordAround(folder);
      if (record !== null && record.missing.length > 0) await forgetMissing(record.path);
    },
    /** Setup gets one try per clear. False when it had it. */
    claimSetup: async (worktreePath: string, nowMs: number): Promise<boolean> => {
      let claimed = false;
      await update(worktreePath, (record) => {
        if (record === null || record.setupStartedAtMs !== null) return record;
        claimed = true;
        return { ...record, setupStartedAtMs: nowMs };
      });
      return claimed;
    },
    /** It never started after all. */
    releaseSetup: async (worktreePath: string): Promise<void> => {
      await update(worktreePath, (record) =>
        record === null ? null : { ...record, setupStartedAtMs: null },
      );
    },
    /** A worktree is at `path` without packages it had, such as one just restored. */
    markMissing: async (input: {
      readonly path: string;
      readonly roots: ReadonlyArray<PackageRoot>;
      readonly setupHash: string | null;
      readonly sinceMs: number;
    }): Promise<void> => {
      const identity = await readWorktreeFolderIdentity(input.path);
      if (identity === null || input.roots.length === 0) return;
      await update(input.path, (record) => ({
        version: 1,
        path: input.path,
        identity,
        clearedAtMs: input.sinceMs,
        modifiedAtMs: null,
        setupHash: input.setupHash,
        setupRan: input.setupHash !== null,
        setupStartedAtMs: null,
        probe: null,
        folders: record?.folders ?? [],
        missing: input.roots.map((root) => ({ ...root, sinceMs: input.sinceMs })),
      }));
    },
    /**
     * Windows says no to renaming a folder while a program stands in it or has
     * something open inside. Moves the worktree aside and straight back.
     * Recorded first, so a crash in between is undone at the next start.
     */
    isFolderFree: async (input: {
      readonly path: string;
      readonly nowMs: number;
      readonly rename?: Rename;
    }): Promise<boolean> => {
      const identity = await readRealFolderIdentity(input.path);
      if (identity === null) return false;
      const aside = holdingPath(input.path);
      await update(input.path, (record) => ({
        version: 1,
        path: input.path,
        identity,
        clearedAtMs: record?.clearedAtMs ?? input.nowMs,
        modifiedAtMs: record?.modifiedAtMs ?? null,
        setupHash: record?.setupHash ?? null,
        setupRan: record?.setupRan ?? false,
        setupStartedAtMs: record?.setupStartedAtMs ?? null,
        probe: aside,
        folders: record?.folders ?? [],
        missing: record?.missing ?? [],
      }));
      let free = false;
      try {
        await renameFolder(input.path, aside, input.rename, 1);
        free = true;
      } catch {
        // In use.
      }
      // For as long as it takes a scanner that got in between to let go.
      if (free) await renameFolder(aside, input.path, input.rename, 300);
      await update(input.path, (record) => (record === null ? null : { ...record, probe: null }));
      return free;
    },
  };
}
